/**
 * OtlpSink — exports structured log entries via OTLP HTTP to any
 * OTel-compatible backend (Coralogix, Datadog, Logz.io, Grafana, etc.).
 *
 * Posts to `{endpoint}/v1/logs` using the OTel Logs data model.
 * Batches entries and flushes periodically or on demand.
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

import { isRedirectResponse } from '@frontmcp/utils';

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

/** How long one export may take, until its answer is read. */
const EXPORT_TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 4_096;
const MAX_TEXT_CHARACTERS = 32_768;
const MAX_EXPORT_CHARACTERS = 1_000_000;
/** The most attributes of its own that an entry has in an export: the limit of OpenTelemetry. */
const MAX_ATTRIBUTES = 128;
/** The most characters the sink keeps, the entries under way included; each export under way holds its body besides. */
const MAX_KEPT_CHARACTERS = 8_000_000;
const RETRY_PAUSE_MS = 5_000;
const MAX_RETRY_AFTER_MS = 60_000;

/** The answers after which an OTLP client sends the same export again. Any other refusal is final. */
const RETRIED_STATUSES = new Set([408, 429, 502, 503, 504]);

/** A text as an export holds it: limited, and without half characters. */
function otlpText(text: string): string {
  return String(text)
    .slice(0, MAX_TEXT_CHARACTERS)
    .replace(/\p{Surrogate}/gu, '\ufffd');
}

/** A number as an integer in digits, else as a double: a text for one that JSON has no form for. */
function otlpNumber(value: number): OtlpAttribute['value'] {
  if (Number.isSafeInteger(value)) return { intValue: String(value) };
  return { doubleValue: Number.isFinite(value) ? value : String(value) };
}

/** Any other value as a text. */
function otlpJson(value: unknown): string {
  if (typeof value === 'bigint') return String(value);
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '[not JSON]';
  }
}

/** Reads the first bytes of an answer and gives up on the rest. */
async function startOf(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  for (let bytes = 0; bytes < MAX_ANSWER_BYTES; ) {
    const { done, value } = await reader.read();
    if (done) return text;
    const part = value.subarray(0, MAX_ANSWER_BYTES - bytes);
    bytes += part.byteLength;
    text += decoder.decode(part, { stream: true });
  }
  await reader.cancel().catch(() => undefined);
  return text;
}

/** The wait a `Retry-After` header names, in seconds or as a date, up to a limit. */
function retryAfterMsOf(header: string | null): number {
  if (!header) return 0;
  const seconds = Number(header);
  const wait = Number.isNaN(seconds) ? Date.parse(header) - Date.now() : seconds * 1_000;
  return Number.isNaN(wait) ? 0 : Math.min(Math.max(wait, 0), MAX_RETRY_AFTER_MS);
}

/** The configured credentials in pieces of letters and digits, which look the same in every encoding of a text. */
function credentialPiecesOf(endpoint: string, headers: Record<string, string>): string[] {
  const values = Object.entries(headers)
    .filter(([name]) => name.toLowerCase() !== 'content-type')
    .flatMap(([, value]) => [String(value), String(value).replace(/^\S+ /, '')]);
  if (URL.canParse(endpoint)) {
    const { username, password, pathname, search } = new URL(endpoint);
    values.push(username, password, search, ...pathname.split('/').filter((part) => part.length >= 8));
  } else values.push(endpoint);
  return values
    .flatMap((value) => [value, decodedText(value)])
    .filter((value) => value.length >= 4)
    .flatMap((value) => value.match(/[a-z0-9]{8}/gi) ?? [value]);
}

function decodedText(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

const TIME = /^\d{1,19}$/;
const TRACE_ID = /^[0-9a-f]{32}$/i;
const SPAN_ID = /^[0-9a-f]{16}$/i;
/** The severity numbers of OpenTelemetry. */
const SEVERITIES = new Set(Array.from({ length: 24 }, (_, index) => index + 1));

/**
 * OtlpSink — batches structured log entries and exports via OTLP HTTP.
 */
export class OtlpSink implements LogSink {
  /** Entries as the export has them. */
  private batch: string[] = [];
  /** The size of the batch and of the entries under way. */
  private keptCharacters = 0;
  private pausedUntil = 0;
  private readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly credentialPieces: string[];
  private readonly batchSize: number;
  private readonly maxQueueSize: number;
  private readonly serviceName: string;
  private flushTimer?: ReturnType<typeof setInterval>;

  constructor(options: OtlpSinkOptions) {
    let base = options.endpoint;
    while (base.endsWith('/')) {
      base = base.slice(0, -1);
    }
    this.endpoint = `${base}/v1/logs`;
    this.headers = {
      'Content-Type': 'application/json',
      ...(options.headers ?? {}),
    };
    this.credentialPieces = credentialPiecesOf(base, this.headers);
    this.batchSize = options.batchSize ?? 100;
    this.maxQueueSize = options.maxQueueSize ?? 5000;
    this.serviceName =
      options.serviceName ??
      (typeof process !== 'undefined' ? process.env?.['OTEL_SERVICE_NAME'] : undefined) ??
      'frontmcp-server';

    const flushMs = options.flushIntervalMs ?? 5000;
    if (flushMs > 0) {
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
    if (json.length > MAX_KEPT_CHARACTERS) return;
    this.batch.push(json);
    this.keptCharacters += json.length;
    this.enforceCapacity();
    if (this.batch.length >= this.batchSize) this.flushUnlessPaused();
  }

  async flush(): Promise<void> {
    const entries = this.batch.splice(0);
    for (let from = 0, to = 0; from < entries.length; from = to) {
      let characters = 0;
      while (to < entries.length && (to === from || characters + entries[to].length <= MAX_EXPORT_CHARACTERS)) {
        characters += entries[to++].length;
      }
      const retryAfterMs = await this.export(entries.slice(from, to));
      if (retryAfterMs !== undefined) {
        this.pausedUntil = Math.max(this.pausedUntil, Date.now() + Math.max(retryAfterMs, RETRY_PAUSE_MS));
        this.batch = [...entries.slice(from), ...this.batch];
        this.enforceCapacity();
        return;
      }
      this.keptCharacters -= characters;
    }
  }

  /** What the sink does by itself waits after the collector was not reached or asked to try again later. */
  private flushUnlessPaused(): void {
    if (Date.now() >= this.pausedUntil) void this.flush();
  }

  /** Sends entries once: the wait the collector names (or 0) when they are to be sent again, else undefined. */
  private async export(entries: string[]): Promise<number | undefined> {
    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: this.headers,
        body: this.payloadOf(entries),
        signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
        redirect: 'manual',
      });
      if (response.ok) return undefined;

      const { status } = response;
      const isSentAgain = RETRIED_STATUSES.has(status);
      const loss = isSentAgain ? '' : ` (${entries.length} entries dropped)`;
      const body = await startOf(response).catch(() => '');
      const reason = isRedirectResponse(response)
        ? 'a redirect is not followed, set `endpoint` to the final address'
        : this.shown(body);
      console.error(`[OtlpSink] Export failed: HTTP ${status}${loss} — ${reason}`);
      return isSentAgain ? retryAfterMsOf(response.headers.get('retry-after')) : undefined;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.debug(`[OtlpSink] Export error (${entries.length} entries): ${this.shown(reason)}`);
      return 0;
    }
  }

  /** The start of a text, unless the text repeats a configured credential. */
  private shown(text: string): string {
    const repeatsCredential = this.credentialPieces.some((piece) => text.includes(piece));
    return repeatsCredential ? '(not shown: it repeats a configured header or the address)' : text.slice(0, 200);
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
  }

  async close(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = undefined;
    }
    await this.flush();
  }

  /**
   * The OTLP Logs JSON payload of entries, per the OTel spec.
   *
   * @see https://opentelemetry.io/docs/specs/otlp/#otlphttp-request
   * @see https://opentelemetry.io/docs/specs/otel/logs/data-model/
   */
  private payloadOf(entries: string[]): string {
    const resource = { attributes: [{ key: 'service.name', value: { stringValue: otlpText(this.serviceName) } }] };
    return (
      `{"resourceLogs":[{"resource":${JSON.stringify(resource)},"scopeLogs":[` +
      `{"scope":{"name":"@frontmcp/observability"},"logRecords":[${entries.join(',')}]}]}]}`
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
      const attributes = Object.entries(entry.attributes);
      if (attributes.length > MAX_ATTRIBUTES) record.droppedAttributesCount = attributes.length - MAX_ATTRIBUTES;
      for (const [name, value] of attributes.slice(0, MAX_ATTRIBUTES)) {
        if (value == null) continue;
        const key = otlpText(name);
        if (typeof value === 'string') {
          attrs.push({ key, value: { stringValue: otlpText(value) } });
        } else if (typeof value === 'number') {
          attrs.push({ key, value: otlpNumber(value) });
        } else if (typeof value === 'boolean') {
          attrs.push({ key, value: { boolValue: value } });
        } else {
          attrs.push({ key, value: { stringValue: otlpText(otlpJson(value)) } });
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

interface OtlpAttribute {
  key: string;
  value: { stringValue?: string; intValue?: string; doubleValue?: number | string; boolValue?: boolean };
}
