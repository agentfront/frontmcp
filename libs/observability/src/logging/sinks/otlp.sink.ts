/**
 * OtlpSink — exports structured log entries via OTLP HTTP to any
 * OTel-compatible backend (Coralogix, Datadog, Logz.io, Grafana, etc.).
 *
 * Posts to `{endpoint}/v1/logs` using the OTel Logs data model.
 * Batches entries and flushes periodically or on demand; on a Worker, each request sends its own when it ends.
 *
 * @example
 * ```typescript
 * // Coralogix
 * { type: 'otlp', endpoint: 'https://ingress.coralogix.com:443',
 *   headers: { Authorization: 'Bearer CX_API_KEY' } }
 *
 * // Datadog
 * { type: 'otlp', endpoint: 'https://http-intake.logs.datadoghq.com',
 *   headers: { 'DD-API-KEY': 'YOUR_KEY' } }
 *
 * // Logz.io
 * { type: 'otlp', endpoint: 'https://otlp-listener.logz.io:8071',
 *   headers: { Authorization: 'Bearer SHIPPING_TOKEN' } }
 *
 * // Local OTLP collector
 * { type: 'otlp', endpoint: 'http://localhost:4318' }
 * ```
 */

import { OtlpCollector, RequestExportQueue, type RequestLifetime } from '../../otlp';
import { otlpNumber, otlpText, type OtlpAttribute } from '../../otlp/otlp-attributes';
import type { LogSink } from '../log-sink.interface';
import type { StructuredLogEntry } from '../structured-log.types';

export interface OtlpSinkOptions {
  /** OTLP endpoint (e.g., 'http://localhost:4318'). Path '/v1/logs' is appended. */
  endpoint: string;

  /** Custom headers (for auth tokens, API keys) */
  headers?: Record<string, string>;

  /** Max batch size before auto-flush (default: 100) */
  batchSize?: number;

  /** Max queue capacity — oldest entries are dropped when exceeded (default: 5000) */
  maxQueueSize?: number;

  /** Flush interval in ms (default: 5000) */
  flushIntervalMs?: number;

  /** Service name for resource identification */
  serviceName?: string;
}

const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const RETRY_PAUSE_MS = 5_000;

/**
 * OtlpSink — batches structured log entries and exports via OTLP HTTP.
 */
export class OtlpSink implements LogSink {
  private batch: OtlpLogRecord[] = [];
  private readonly collector: OtlpCollector;
  /** On a Worker, in place of the batch and its timer. */
  private readonly requestQueue?: RequestExportQueue;
  private readonly batchSize: number;
  private readonly maxQueueSize: number;
  private readonly serviceName: string;
  private flushTimer?: ReturnType<typeof setInterval>;
  private readonly exporting = new Set<Promise<void>>();
  private pausedUntil = 0;

  constructor(options: OtlpSinkOptions, request?: RequestLifetime) {
    this.collector = new OtlpCollector({
      name: 'OtlpSink',
      endpoint: options.endpoint,
      path: '/v1/logs',
      headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
      setting: '`endpoint`',
      payload: 'the logs',
      bodyOf: (records) => this.payloadOf(records),
    });
    this.batchSize = options.batchSize ?? 100;
    this.maxQueueSize = options.maxQueueSize ?? 5000;
    this.serviceName =
      options.serviceName ??
      (typeof process !== 'undefined' ? process.env?.['OTEL_SERVICE_NAME'] : undefined) ??
      'frontmcp-server';

    const flushMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    if (request) {
      this.requestQueue = new RequestExportQueue({
        request,
        send: (records) => this.collector.send(records),
        maxRecords: this.maxQueueSize,
        batchSize: this.batchSize,
        maxWaitMs: flushMs || DEFAULT_FLUSH_INTERVAL_MS,
      });
    } else if (flushMs > 0) {
      this.flushTimer = setInterval(() => this.flushUnlessPaused(), flushMs);
      // Prevent timer from keeping the process alive
      if (this.flushTimer && typeof this.flushTimer === 'object' && 'unref' in this.flushTimer) {
        (this.flushTimer as { unref: () => void }).unref();
      }
    }
  }

  write(entry: StructuredLogEntry): void {
    // Written out now: an object in it can be another one by the time the batch is sent
    const record = this.entryToLogRecord(entry);
    if (this.requestQueue) return this.requestQueue.add(JSON.stringify(record));
    this.batch.push(record);
    this.enforceCapacity();
    if (this.batch.length >= this.batchSize) this.flushUnlessPaused();
  }

  async flush(): Promise<void> {
    if (this.requestQueue) return this.requestQueue.flush();
    if (this.batch.length === 0) return;
    const exported = this.exportBatch();
    this.exporting.add(exported);
    await exported;
    this.exporting.delete(exported);
  }

  private async exportBatch(): Promise<void> {
    const records = this.batch.splice(0);
    const { done, retryAfterMs } = await this.collector.send(records.map((record) => JSON.stringify(record)));
    if (retryAfterMs !== undefined) {
      this.pausedUntil = Math.max(this.pausedUntil, Date.now() + Math.max(retryAfterMs, RETRY_PAUSE_MS));
    }
    if (done < records.length) this.requeue(records.slice(done));
  }

  /** What the sink does by itself waits after the collector was not reached or asked to try again later. */
  private flushUnlessPaused(): void {
    if (Date.now() >= this.pausedUntil) void this.flush();
  }

  private requeue(records: OtlpLogRecord[]): void {
    this.batch.unshift(...records);
    this.enforceCapacity();
  }

  private enforceCapacity(): void {
    if (this.batch.length > this.maxQueueSize) {
      this.batch.splice(0, this.batch.length - this.maxQueueSize);
    }
  }

  async close(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = undefined;
    }
    // An export that has begun ends too, before the process may
    await Promise.all([...this.exporting, this.flush()]);
  }

  /**
   * Build OTLP Logs JSON payload per the OTel spec.
   *
   * @see https://opentelemetry.io/docs/specs/otlp/#otlphttp-request
   * @see https://opentelemetry.io/docs/specs/otel/logs/data-model/
   */
  private buildOtlpPayload(logRecords: OtlpLogRecord[]): OtlpLogsPayload {
    return {
      resourceLogs: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: this.serviceName } }],
          },
          scopeLogs: [
            {
              scope: { name: '@frontmcp/observability' },
              logRecords,
            },
          ],
        },
      ],
    };
  }

  /** The payload of records that are written out already. */
  private payloadOf(records: readonly string[]): string {
    const empty = JSON.stringify(this.buildOtlpPayload([]));
    return empty.replace('"logRecords":[]', () => `"logRecords":[${records.join(',')}]`);
  }

  private entryToLogRecord(entry: StructuredLogEntry): OtlpLogRecord {
    const attrs: OtlpAttribute[] = [];
    const record: OtlpLogRecord = {
      timeUnixNano: String(new Date(entry.timestamp).getTime() * 1_000_000),
      severityNumber: entry.severity_number,
      severityText: entry.level.toUpperCase(),
      body: { stringValue: otlpText(entry.message) },
      attributes: attrs,
    };

    // Trace correlation
    if (entry.trace_id) {
      record.traceId = entry.trace_id;
    }
    if (entry.span_id) {
      record.spanId = entry.span_id;
    }
    if (entry.trace_flags !== undefined) {
      record.flags = entry.trace_flags;
    }

    // Standard attributes
    if (entry.request_id) {
      attrs.push({ key: 'frontmcp.request.id', value: { stringValue: entry.request_id } });
    }
    if (entry.session_id_hash) {
      attrs.push({ key: 'mcp.session.id', value: { stringValue: entry.session_id_hash } });
    }
    if (entry.scope_id) {
      attrs.push({ key: 'frontmcp.scope.id', value: { stringValue: entry.scope_id } });
    }
    if (entry.flow_name) {
      attrs.push({ key: 'frontmcp.flow.name', value: { stringValue: entry.flow_name } });
    }
    if (entry.prefix) {
      attrs.push({ key: 'log.prefix', value: { stringValue: entry.prefix } });
    }
    if (entry.elapsed_ms !== undefined) {
      attrs.push({
        key: 'elapsed_ms',
        value: otlpNumber(entry.elapsed_ms),
      });
    }

    // Error attributes
    if (entry.error) {
      attrs.push({ key: 'error.type', value: { stringValue: entry.error.type } });
      attrs.push({ key: 'error.message', value: { stringValue: otlpText(entry.error.message) } });
      if (entry.error.code) {
        attrs.push({ key: 'error.code', value: { stringValue: entry.error.code } });
      }
      if (entry.error.error_id) {
        attrs.push({ key: 'error.id', value: { stringValue: entry.error.error_id } });
      }
      if (entry.error.stack) {
        attrs.push({ key: 'error.stack', value: { stringValue: otlpText(entry.error.stack) } });
      }
    }

    // User attributes
    if (entry.attributes) {
      for (const [name, value] of Object.entries(entry.attributes)) {
        if (value == null) continue;
        const key = otlpText(name);
        if (typeof value === 'string') {
          attrs.push({ key, value: { stringValue: otlpText(value) } });
        } else if (typeof value === 'number') {
          attrs.push({ key, value: otlpNumber(value) });
        } else if (typeof value === 'boolean') {
          attrs.push({ key, value: { boolValue: value } });
        } else {
          attrs.push({ key, value: { stringValue: otlpText(JSON.stringify(value) ?? '') } });
        }
      }
    }

    return record;
  }
}

// OTLP JSON types (minimal, per spec)
interface OtlpLogsPayload {
  resourceLogs: Array<{
    resource: { attributes: OtlpAttribute[] };
    scopeLogs: Array<{
      scope: { name: string };
      logRecords: OtlpLogRecord[];
    }>;
  }>;
}

interface OtlpLogRecord {
  timeUnixNano: string;
  severityNumber: number;
  severityText: string;
  body: { stringValue: string };
  attributes?: OtlpAttribute[];
  traceId?: string;
  spanId?: string;
  flags?: number;
}
