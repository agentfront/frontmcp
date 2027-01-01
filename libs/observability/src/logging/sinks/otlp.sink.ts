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

import { runOutsideRequest } from '@frontmcp/utils';

import { mergeHeaders, OtlpCollector, RequestExportQueue, type RequestLifetime } from '../../otlp';
import { otlpJson, otlpNumber, otlpText, type OtlpAttribute } from '../../otlp/otlp-attributes';
import { MAX_KEPT_CHARACTERS, reportDropped } from '../../otlp/request-export-queue';
import type { LogSink } from '../log-sink.interface';
import type { StructuredLogEntry } from '../structured-log.types';

export interface OtlpSinkOptions {
  /** OTLP endpoint (e.g., 'http://localhost:4318'). Path '/v1/logs' is appended. */
  endpoint: string;

  /** Custom headers (for auth tokens, API keys) */
  headers?: Record<string, string>;

  /** Max batch size before auto-flush (default: 100) */
  batchSize?: number;

  /** Max queue capacity — oldest entries are dropped when exceeded (default: 5000), or 8 million characters */
  maxQueueSize?: number;

  /** Flush interval in ms (default: 5000) */
  flushIntervalMs?: number;

  /** Service name for resource identification */
  serviceName?: string;
}

const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const RETRY_PAUSE_MS = 5_000;
/** The most attributes of its own that an entry has in an export: the limit of OpenTelemetry. */
const MAX_ATTRIBUTES = 128;

const TIME = /^\d{1,19}$/;
const TRACE_ID = /^[0-9a-f]{32}$/i;
const SPAN_ID = /^[0-9a-f]{16}$/i;
/** The severity numbers of OpenTelemetry. */
const SEVERITIES = new Set(Array.from({ length: 24 }, (_, index) => index + 1));

const charactersOf = (records: readonly string[]) => records.reduce((total, { length }) => total + length, 0);

/**
 * OtlpSink — batches structured log entries and exports via OTLP HTTP.
 */
export class OtlpSink implements LogSink {
  /** Entries as the export has them. */
  private batch: string[] = [];
  /** The size of the batch and of the entries under way. */
  private keptCharacters = 0;
  private exportedCharacters = 0;
  /** Entries dropped since this was last printed. */
  private dropped = 0;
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
      headers: mergeHeaders({ 'Content-Type': 'application/json' }, options.headers ?? {}),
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
        name: 'OtlpSink',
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
    // Written out now, so that it holds neither the entry nor the text that a part was cut from
    const json = JSON.stringify(this.entryToLogRecord(entry));
    if (this.requestQueue) return this.requestQueue.add(json);
    if (json.length > MAX_KEPT_CHARACTERS - this.exportedCharacters) {
      this.dropped++;
      return;
    }
    this.batch.push(json);
    this.keptCharacters += json.length;
    this.enforceCapacity();
    if (this.batch.length >= this.batchSize) this.flushUnlessPaused();
  }

  async flush(): Promise<void> {
    if (this.requestQueue) return this.requestQueue.flush();
    await this.startExport();
  }

  /** Starts an export outside the request that wrote the last entry. */
  private startExport(): Promise<void> {
    let exported = Promise.resolve();
    if (this.batch.length === 0) {
      this.reportDropped();
      return exported;
    }
    runOutsideRequest(() => {
      exported = this.exportBatch();
      this.exporting.add(exported);
      void exported.then(() => this.exporting.delete(exported));
    });
    return exported;
  }

  private async exportBatch(): Promise<void> {
    const records = this.batch.splice(0);
    const characters = charactersOf(records);
    this.exportedCharacters += characters;
    const { done, retryAfterMs } = await this.collector.send(records);
    this.exportedCharacters -= characters;
    this.keptCharacters -= charactersOf(records.slice(0, done));
    if (retryAfterMs !== undefined) {
      this.pausedUntil = Math.max(this.pausedUntil, Date.now() + Math.max(retryAfterMs, RETRY_PAUSE_MS));
    }
    if (done < records.length) this.requeue(records.slice(done));
    this.reportDropped();
  }

  /** What the sink does by itself waits after the collector was not reached or asked to try again later. */
  private flushUnlessPaused(): void {
    if (Date.now() >= this.pausedUntil) void this.startExport();
  }

  private requeue(records: string[]): void {
    this.batch = [...records, ...this.batch];
    this.enforceCapacity();
  }

  private enforceCapacity(): void {
    let dropped = 0;
    while (
      dropped < this.batch.length &&
      (this.batch.length - dropped > this.maxQueueSize || this.keptCharacters > MAX_KEPT_CHARACTERS)
    ) {
      this.keptCharacters -= this.batch[dropped++].length;
    }
    if (dropped > 0) this.batch.splice(0, dropped);
    this.dropped += dropped;
  }

  private reportDropped(): void {
    if (this.dropped === 0) return;
    reportDropped('OtlpSink', this.maxQueueSize, this.dropped);
    this.dropped = 0;
  }

  async close(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = undefined;
    }
    // An export that has begun ends too, before the process may
    await Promise.all([...this.exporting, this.flush()]);
    this.reportDropped();
  }

  /**
   * The OTLP Logs JSON payload of records that are written out already, per the OTel spec.
   *
   * @see https://opentelemetry.io/docs/specs/otlp/#otlphttp-request
   * @see https://opentelemetry.io/docs/specs/otel/logs/data-model/
   */
  private payloadOf(records: readonly string[]): string {
    const resource = { attributes: [{ key: 'service.name', value: { stringValue: otlpText(this.serviceName) } }] };
    return (
      `{"resourceLogs":[{"resource":${JSON.stringify(resource)},"scopeLogs":[` +
      `{"scope":{"name":"@frontmcp/observability"},"logRecords":[${records.join(',')}]}]}]}`
    );
  }

  private entryToLogRecord(entry: StructuredLogEntry): OtlpLogRecord {
    const attrs: OtlpAttribute[] = [];
    const time = String(Date.parse(entry.timestamp) * 1_000_000);
    const record: OtlpLogRecord = {
      ...(TIME.test(time) ? { timeUnixNano: time } : {}),
      ...(SEVERITIES.has(entry.severity_number) ? { severityNumber: entry.severity_number } : {}),
      severityText: otlpText(entry.level.toUpperCase()),
      body: { stringValue: otlpText(entry.message) },
      attributes: attrs,
    };

    // Trace correlation, in the form OTLP gives these fields
    const { trace_id: traceId = '', span_id: spanId = '', trace_flags: flags = -1 } = entry;
    if (TRACE_ID.test(traceId)) record.traceId = traceId;
    if (SPAN_ID.test(spanId)) record.spanId = spanId;
    if (Number.isInteger(flags) && flags >= 0 && flags <= 255) record.flags = flags;

    const addText = (key: string, text: string | undefined): void => {
      if (text) attrs.push({ key, value: { stringValue: otlpText(text) } });
    };

    // Standard attributes
    addText('frontmcp.request.id', entry.request_id);
    addText('mcp.session.id', entry.session_id_hash);
    addText('frontmcp.scope.id', entry.scope_id);
    addText('frontmcp.flow.name', entry.flow_name);
    addText('log.prefix', entry.prefix);
    if (typeof entry.elapsed_ms === 'number') {
      attrs.push({ key: 'elapsed_ms', value: otlpNumber(entry.elapsed_ms) });
    }

    // Error attributes
    if (entry.error) {
      addText('error.type', entry.error.type);
      addText('error.message', entry.error.message);
      addText('error.code', entry.error.code);
      addText('error.id', entry.error.error_id);
      addText('error.stack', entry.error.stack);
    }

    // User attributes
    if (entry.attributes) {
      const attributes = Object.entries(entry.attributes).filter(([, value]) => value != null);
      if (attributes.length > MAX_ATTRIBUTES) record.droppedAttributesCount = attributes.length - MAX_ATTRIBUTES;
      for (const [name, value] of attributes.slice(0, MAX_ATTRIBUTES)) {
        const key = otlpText(name);
        if (typeof value === 'string') {
          attrs.push({ key, value: { stringValue: otlpText(value) } });
        } else if (typeof value === 'number') {
          attrs.push({ key, value: otlpNumber(value) });
        } else if (typeof value === 'boolean') {
          attrs.push({ key, value: { boolValue: value } });
        } else {
          attrs.push({ key, value: { stringValue: otlpJson(value) } });
        }
      }
    }

    return record;
  }
}

// OTLP JSON types (minimal, per spec)
interface OtlpLogRecord {
  timeUnixNano?: string;
  severityNumber?: number;
  severityText: string;
  body: { stringValue: string };
  attributes?: OtlpAttribute[];
  droppedAttributesCount?: number;
  traceId?: string;
  spanId?: string;
  flags?: number;
}
