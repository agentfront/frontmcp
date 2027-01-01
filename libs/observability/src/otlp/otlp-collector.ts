import { classifyIpAddress, redactSecrets } from '@frontmcp/utils';

/** How long the collector may take to answer one export. */
export const EXPORT_TIMEOUT_MS = 10_000;

/** How long after the first export of a `send()` another one is still started. */
const START_LIMIT_MS = 10_000;

/** The longest one `send()` takes. */
export const SEND_LIMIT_MS = START_LIMIT_MS + EXPORT_TIMEOUT_MS;

const MAX_EXPORT_CHARACTERS = 1_000_000;
const MAX_EXPORTS_PER_SEND = 10;
// Ten exports, each a quarter of the last one, come down to a single record, so that each `send()` gets on
const SPLIT = 4;
const MAX_RETRY_AFTER_MS = 60_000;
const MAX_ANSWER_BYTES = 4_096;
const SHOWN_ANSWER_CHARACTERS = 200;

/** The answers after which an OTLP client sends the same export again. Any other refusal is final. */
const RETRIED_STATUSES = new Set([408, 429, 502, 503, 504]);

export interface OtlpCollectorOptions {
  /** Names the export in what is printed. */
  name: string;
  /** The collector's address, as the operator set it. */
  endpoint: string;
  /** What the export adds to the address: `/v1/logs`. */
  path: string;
  headers: Record<string, string>;
  /** The setting that holds the address. */
  setting: string;
  /** What the collector takes: `the logs`. */
  payload: string;
  /** The body of an export of these records, each written out as JSON. */
  bodyOf(records: readonly string[]): string;
  /** At most, and by default, `EXPORT_TIMEOUT_MS`. */
  timeoutMs?: number;
}

export interface SendResult {
  /** How many records, from the first, are done with: the collector took them, or refused them for good. */
  done: number;
  /** Set when the collector was not reached or asks to try again later: the wait it names, else 0. */
  retryAfterMs?: number;
}

type Answer = { kind: 'taken' | 'refused' | 'too large' } | { kind: 'later'; retryAfterMs: number };

/** The parts of an address that let one in: all but its scheme and host, where any part can hold a key. */
function credentialsIn(address: string): string[] {
  if (!URL.canParse(address)) return [address];
  const { username, password, pathname, search, searchParams } = new URL(address);
  const pathParts = pathname.split('/').filter((part) => part.length >= 8);
  return [username, password, search, ...searchParams.values(), ...(pathname === '/' ? [] : [pathname]), ...pathParts];
}

/** The values of the headers, and what follows a scheme such as `Bearer`. */
function credentialsOf(headers: Record<string, string>): string[] {
  return Object.entries(headers)
    .filter(([name]) => name.toLowerCase() !== 'content-type')
    .flatMap(([, value]) => [value, value.slice(value.indexOf(' ') + 1)]);
}

/** The credentials in pieces of letters and digits, which look the same in every encoding of a text. */
function piecesOf(credentials: readonly string[]): string[] {
  return credentials
    .flatMap((value) => [value, decodedText(value)])
    .flatMap((value) => value.match(/[a-z0-9]{8}/gi) ?? []);
}

function decodedText(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Whether what is sent to `address` crosses a network unencrypted. */
function isSentInTheClear(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const { protocol, hostname } = new URL(address);
  const isThisMachine = hostname === 'localhost' || classifyIpAddress(hostname)?.range === 'loopback';
  return protocol === 'http:' && !isThisMachine;
}

/** The wait a `Retry-After` header names, in seconds or as a date, up to a limit. */
function retryAfterMsOf(header: string | null): number {
  if (!header) return 0;
  const seconds = Number(header);
  const wait = Number.isNaN(seconds) ? Date.parse(header) - Date.now() : seconds * 1_000;
  return Number.isNaN(wait) ? 0 : Math.min(Math.max(wait, 0), MAX_RETRY_AFTER_MS);
}

/** The address of an export: `path` follows the path the operator set, and a query such as `?token=` stays behind it. */
export function exportAddress(endpoint: string, path: string): string {
  if (!path) return endpoint;
  const url = URL.canParse(endpoint) ? new URL(endpoint) : undefined;
  let base = url?.pathname ?? endpoint;
  while (base.endsWith('/')) base = base.slice(0, -1);
  if (!url) return base + path;
  url.pathname = base + path;
  return url.href;
}

/** Posts OTLP/JSON to the one address the operator set, and prints why an export failed without its credentials. */
export class OtlpCollector {
  private readonly url: string;
  private readonly credentials: string[];
  private readonly credentialPieces: string[];

  constructor(private readonly options: OtlpCollectorOptions) {
    const { endpoint, path, headers } = options;
    this.url = exportAddress(endpoint, path);
    const credentials = [...credentialsIn(endpoint), ...credentialsOf(headers)];
    this.credentials = [this.url, ...credentials];
    this.credentialPieces = piecesOf(credentials);
    if (credentialsOf(headers).length > 0 && isSentInTheClear(this.url)) {
      console.warn(
        `[${options.name}] The headers go unencrypted to ${new URL(this.url).origin}: set ${options.setting} to an https:// address.`,
      );
    }
  }

  /**
   * Sends records, each written out as JSON, in exports of a limited size. After a `413` they go in smaller ones, so
   * that a record the collector finds too large is left out alone.
   */
  async send(records: readonly string[]): Promise<SendResult> {
    const startedAt = Date.now();
    let limit = MAX_EXPORT_CHARACTERS;
    let done = 0;
    for (let exports = 0; exports < MAX_EXPORTS_PER_SEND && done < records.length; exports++) {
      if (Date.now() - startedAt > START_LIMIT_MS) break;
      let end = done;
      let characters = 0;
      while (end < records.length && (end === done || characters + records[end].length <= limit)) {
        characters += records[end++].length;
      }
      const answer = await this.post(records.slice(done, end));
      if (answer.kind === 'later') return { done, retryAfterMs: answer.retryAfterMs };
      if (answer.kind === 'too large' && end - done > 1) limit = Math.floor(characters / SPLIT);
      else done = end;
    }
    return { done };
  }

  private async post(records: readonly string[]): Promise<Answer> {
    const { name, headers, bodyOf, timeoutMs = EXPORT_TIMEOUT_MS } = this.options;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.min(timeoutMs, EXPORT_TIMEOUT_MS));
    try {
      const response = await fetch(this.url, {
        method: 'POST',
        headers,
        body: bodyOf(records),
        signal: controller.signal,
        redirect: 'manual',
      });
      if (response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { kind: 'taken' };
      }
      return await this.refusalOf(response, records.length);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.debug(`[${name}] Export error (${records.length} entries): ${this.withoutCredentials(reason)}`);
      return { kind: 'later', retryAfterMs: 0 };
    } finally {
      clearTimeout(timeout);
    }
  }

  private async refusalOf(response: Response, entries: number): Promise<Answer> {
    const { name, setting, payload } = this.options;
    const { status } = response;
    if (status === 413 && entries > 1) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: 'too large' };
    }
    // A browser gives a redirect the status 0
    const isRedirect = response.type === 'opaqueredirect' || (status >= 300 && status < 400);
    if (isRedirect) await response.body?.cancel().catch(() => undefined);
    const reason = isRedirect
      ? `${new URL(this.url).origin} redirects: set ${setting} to the URL that takes ${payload}`
      : await this.shownAnswer(response);
    const isSentAgain = isRedirect || RETRIED_STATUSES.has(status);
    const loss = isSentAgain ? '' : ` (${entries} entries dropped)`;
    console.error(`[${name}] Export failed: HTTP ${status}${loss} — ${reason}`);
    return isSentAgain
      ? { kind: 'later', retryAfterMs: retryAfterMsOf(response.headers.get('retry-after')) }
      : { kind: 'refused' };
  }

  /** The start of a refusal's text; nothing of a text that is cut off and repeats a credential, which the cut can hide. */
  private async shownAnswer(response: Response): Promise<string> {
    const { text, isCutOff } = await startOf(response).catch(() => ({ text: '', isCutOff: false }));
    const shown = this.withoutCredentials(text);
    return isCutOff && shown !== text ? '' : shown.slice(0, SHOWN_ANSWER_CHARACTERS);
  }

  private withoutCredentials(text: string): string {
    const shown = redactSecrets(text, this.credentials) as string;
    const repeatsPart = this.credentialPieces.some((piece) => shown.includes(piece));
    return repeatsPart ? '(not shown: it repeats a part of a configured header or the address)' : shown;
  }
}

/** Reads the first bytes of an answer and gives up on the rest. */
async function startOf(response: Response): Promise<{ text: string; isCutOff: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { text: '', isCutOff: false };
  const decoder = new TextDecoder();
  let text = '';
  for (let bytes = 0; bytes < MAX_ANSWER_BYTES;) {
    const { done, value } = await reader.read();
    if (done) return { text, isCutOff: false };
    const part = value.subarray(0, MAX_ANSWER_BYTES - bytes);
    bytes += part.byteLength;
    text += decoder.decode(part, { stream: true });
  }
  await reader.cancel().catch(() => undefined);
  return { text, isCutOff: true };
}
