/**
 * MCP client for protocol revision 2026-07-28.
 *
 * The upstream `@modelcontextprotocol/sdk` client speaks at most `2025-11-25`,
 * so talking to a 2026 server needs its own implementation. It is small on
 * purpose — the revision is stateless, so there is no session, no handshake and
 * no reconnect logic to manage. What it DOES own is the three behaviours a
 * conforming client must implement:
 *
 * - **Request metadata.** Per-request `_meta` plus the mirrored
 *   `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name` / `Mcp-Param-*` headers.
 * - **MRTR.** An `input_required` result is answered by gathering the requested
 *   input and re-issuing the ORIGINAL request — with a NEW JSON-RPC id and the
 *   `requestState` echoed back verbatim.
 * - **Tasks.** A `resultType: "task"` handle is polled through `tasks/get`
 *   until it reaches a terminal state, answering `input_required` along the way
 *   via `tasks/update`.
 *
 * @module transport/mcp-20260728/client
 */
import { MCP_20260728_META, PROTOCOL_2026_07_28, type Implementation } from '@frontmcp/protocol';
import { ReceivedBytes, shownAddress, withoutAddress } from '@frontmcp/utils';

import { listAllPages } from '../../../common/utils/list-all-pages.utils';
import { fetchWithinOrigin, isRedirect } from '../../../utils/same-origin-fetch.utils';
import { encodeHeaderValue } from '../header-codec';
import { NAME_FROM_PARAMS_NAME, NAME_FROM_PARAMS_URI } from '../protocol-20260728.constants';
import { TASKS_EXTENSION_ID, TERMINAL_TASK_STATUSES } from '../tasks-extension';
import { buildParamHeaders, validateHeaderParams } from './header-params';

/** Answers the client supplies when a server asks for input via MRTR. */
export interface McpStatelessInputHandlers {
  /** Handle an `elicitation/create` request. */
  onElicit?: (params: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Handle a `sampling/createMessage` request. */
  onSample?: (params: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Handle a `roots/list` request. */
  onListRoots?: () =>
    | Promise<{ roots: Array<{ uri: string; name?: string }> }>
    | { roots: Array<{ uri: string; name?: string }> };
}

export interface McpStatelessClientOptions {
  /** The MCP endpoint URL. */
  url: string;
  clientInfo?: Implementation;
  /** Capabilities declared on EVERY request (they are per-request in this revision). */
  capabilities?: Record<string, unknown>;
  /** Extra headers (e.g. `Authorization`) sent with every request. */
  headers?: Record<string, string>;
  /** Log level to opt into; omit to receive no `notifications/message`. */
  logLevel?: string;
  /** Called for every notification received on a response stream. */
  onNotification?: (notification: { method: string; params?: Record<string, unknown> }) => void;
  /** How the client answers MRTR input requests. */
  handlers?: McpStatelessInputHandlers;
  /** Maximum MRTR round trips before giving up, guarding against a server that never settles. */
  maxInputRounds?: number;
  /**
   * Per-request timeout in milliseconds.
   *
   * Without one an unreachable or hung remote leaves every call pending
   * forever — including the `server/discover` probe used to negotiate the
   * protocol, which would then never fall back.
   */
  requestTimeoutMs?: number;
  /** The longest a task handle is polled, whatever `ttlMs` it states; omit to follow its `ttlMs`. */
  maxTaskWaitMs?: number;
  /** The most bytes read for one JSON answer or one event of an event stream; default 16 MiB. */
  maxResponseBytes?: number;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
}

export class McpStatelessError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
    /** The HTTP status of a response that wasn't a success, and the wait its `Retry-After` asked for. */
    readonly http?: { status: number; retryAfterMs?: number },
  ) {
    super(message);
    this.name = 'McpStatelessError';
  }
}

/** A `Retry-After` header in milliseconds: delay seconds, or an HTTP date. */
export function retryAfterMsOf(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  const ms = Number.isNaN(seconds) ? Date.parse(header) - Date.now() : seconds * 1000;
  return Number.isNaN(ms) ? undefined : Math.max(0, ms);
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

const DEFAULT_CLIENT_INFO: Implementation = { name: 'frontmcp-20260728-client', version: '1.0.0' };

/** The shortest wait between two `tasks/get` polls, whatever `pollIntervalMs` a task handle states. */
const MIN_POLL_INTERVAL_MS = 100;

/** The longest delay that a timer keeps. */
const MAX_TIMER_MS = 2_147_483_647;

/** The default `maxResponseBytes`: 16 MiB. */
export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/** How many bytes `text` takes in UTF-8. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      index++;
    } else bytes += 3;
  }
  return bytes;
}

export class McpStatelessClient {
  private nextId = 1;
  private readonly options: Required<Pick<McpStatelessClientOptions, 'url' | 'maxInputRounds'>> &
    McpStatelessClientOptions;
  /** Cached tool input schemas, needed to derive `Mcp-Param-*` headers. */
  private toolSchemas = new Map<string, unknown>();

  constructor(options: McpStatelessClientOptions) {
    // Normalize AFTER the spread: `{ maxInputRounds: undefined }` is a legal
    // caller shape and spreading it would otherwise wipe out the default.
    this.options = {
      ...options,
      maxInputRounds: options.maxInputRounds ?? 8,
      requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
      maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    };
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  /** Ask the server which versions, capabilities and identity it offers. */
  async discover(): Promise<Record<string, unknown>> {
    return this.request('server/discover');
  }

  /**
   * List tools, dropping any whose `x-mcp-header` annotations are invalid.
   *
   * The spec requires this: one malformed tool definition must not prevent the
   * other tools from being used, so the offender is excluded and logged rather
   * than failing the call.
   *
   * Every page is fetched (`nextCursor` is followed to the end), since the
   * schemas cached here are what later `tools/call` headers are derived from.
   */
  async listTools(): Promise<Array<Record<string, unknown>>> {
    const tools = await listAllPages(
      'tools/list',
      async (cursor) => {
        const result = await this.request('tools/list', cursor ? { cursor } : {});
        return {
          items: Array.isArray(result['tools']) ? (result['tools'] as Array<Record<string, unknown>>) : [],
          nextCursor: typeof result['nextCursor'] === 'string' ? result['nextCursor'] : undefined,
        };
      },
      (message) => new McpStatelessError(-32603, message),
    );

    const usable: Array<Record<string, unknown>> = [];
    for (const tool of tools) {
      const validation = validateHeaderParams(tool['inputSchema']);
      if (!validation.valid) {
        this.warn(`Rejecting tool "${String(tool['name'])}": ${validation.reason}`);
        continue;
      }
      this.toolSchemas.set(String(tool['name']), tool['inputSchema']);
      usable.push(tool);
    }
    return usable;
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.request('tools/call', { name, arguments: args });
  }

  async readResource(uri: string): Promise<Record<string, unknown>> {
    return this.request('resources/read', { uri });
  }

  /** One page of `resources/list`; pass the previous page's `nextCursor` for the next. */
  async listResources(cursor?: string): Promise<Record<string, unknown>> {
    return this.request('resources/list', cursor ? { cursor } : {});
  }

  /** One page of `resources/templates/list`; pass the previous page's `nextCursor` for the next. */
  async listResourceTemplates(cursor?: string): Promise<Record<string, unknown>> {
    return this.request('resources/templates/list', cursor ? { cursor } : {});
  }

  /** One page of `prompts/list`; pass the previous page's `nextCursor` for the next. */
  async listPrompts(cursor?: string): Promise<Record<string, unknown>> {
    return this.request('prompts/list', cursor ? { cursor } : {});
  }

  async getPrompt(name: string, args: Record<string, string> = {}): Promise<Record<string, unknown>> {
    return this.request('prompts/get', { name, arguments: args });
  }

  /**
   * Issue a request, resolving MRTR round trips and task handles transparently.
   *
   * The caller sees a single promise for the FINAL result, which is the whole
   * point of centralising this: every entry point would otherwise need its own
   * retry loop.
   */
  async request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    let carriedState: string | undefined;
    let inputResponses: Record<string, Record<string, unknown>> | undefined;

    for (let round = 0; round <= this.options.maxInputRounds; round++) {
      const attemptParams: Record<string, unknown> = { ...params };
      if (inputResponses) attemptParams['inputResponses'] = inputResponses;
      // MUST be echoed back verbatim, and MUST be omitted when the server sent none.
      if (carriedState !== undefined) attemptParams['requestState'] = carriedState;

      const result = await this.send(method, attemptParams);

      const resultType = result['resultType'];

      if (resultType === 'task') {
        return this.awaitTask(result['task'] as Record<string, unknown>);
      }

      if (resultType !== 'input_required') return result;

      const requests =
        (result['inputRequests'] as Record<string, { method: string; params?: Record<string, unknown> }>) ?? {};
      inputResponses = await this.gatherInputs(requests);
      carriedState = typeof result['requestState'] === 'string' ? (result['requestState'] as string) : undefined;
    }

    throw new McpStatelessError(-32603, `Server kept requesting input after ${this.options.maxInputRounds} rounds`);
  }

  /** Fulfil each `inputRequests` entry using the configured handlers. */
  private async gatherInputs(
    requests: Record<string, { method: string; params?: Record<string, unknown> }>,
  ): Promise<Record<string, Record<string, unknown>>> {
    const answers: Record<string, Record<string, unknown>> = {};

    for (const [key, request] of Object.entries(requests)) {
      const handlers = this.options.handlers ?? {};
      switch (request.method) {
        case 'elicitation/create': {
          if (!handlers.onElicit)
            throw new McpStatelessError(-32603, 'Server requested elicitation but no handler is configured');
          answers[key] = await handlers.onElicit(request.params ?? {});
          break;
        }
        case 'sampling/createMessage': {
          if (!handlers.onSample)
            throw new McpStatelessError(-32603, 'Server requested sampling but no handler is configured');
          answers[key] = await handlers.onSample(request.params ?? {});
          break;
        }
        case 'roots/list': {
          if (!handlers.onListRoots)
            throw new McpStatelessError(-32603, 'Server requested roots but no handler is configured');
          answers[key] = (await handlers.onListRoots()) as unknown as Record<string, unknown>;
          break;
        }
        default:
          throw new McpStatelessError(-32603, `Unsupported input request: ${request.method}`);
      }
    }

    return answers;
  }

  /**
   * Poll a task handle to a terminal state, answering mid-flight input requests.
   *
   * Honours the server's `pollIntervalMs` hint rather than picking our own
   * cadence — the server knows how long its work takes — down to 100 ms, and
   * stops at `maxTaskWaitMs` when it is set, after one last look at the task.
   */
  private async awaitTask(task: Record<string, unknown>): Promise<Record<string, unknown>> {
    const taskId = String(task['taskId']);
    const hinted = task['pollIntervalMs'];
    const interval = Math.max(
      MIN_POLL_INTERVAL_MS,
      typeof hinted === 'number' && Number.isFinite(hinted) ? hinted : 250,
    );
    // `ttlMs: null` means "unlimited" per the tasks extension; only a numeric
    // TTL bounds the poll loop. Anything else falls back to a finite default so
    // a malformed handle cannot spin forever.
    const rawTtl = task['ttlMs'];
    const remoteTtl = rawTtl === null ? Number.POSITIVE_INFINITY : typeof rawTtl === 'number' ? rawTtl : 60_000;
    const ttl = Math.min(remoteTtl, this.options.maxTaskWaitMs ?? Number.POSITIVE_INFINITY);
    const deadline = ttl === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : Date.now() + ttl;

    let current = task;
    for (;;) {
      const status = String(current['status']);

      if (status === 'completed') return (current['result'] as Record<string, unknown>) ?? {};
      if (status === 'failed') {
        const error = current['error'] as { code?: number; message?: string } | undefined;
        throw new McpStatelessError(error?.code ?? -32603, error?.message ?? 'Task failed');
      }
      if (status === 'cancelled') throw new McpStatelessError(-32603, `Task ${taskId} was cancelled`);

      if (status === 'input_required') {
        const requests =
          (current['inputRequests'] as Record<string, { method: string; params?: Record<string, unknown> }>) ?? {};
        const answers = await this.gatherInputs(requests);
        await this.send('tasks/update', { taskId, inputResponses: answers });
      }

      const left = deadline - Date.now();
      if (left <= 0) throw new McpStatelessError(-32603, `Task ${taskId} did not settle within ${ttl}ms`);
      const pause = Math.min(interval, left, MAX_TIMER_MS);
      await new Promise((resolve) => setTimeout(resolve, pause));
      current = await this.send('tasks/get', { taskId });
    }
  }

  /** Cancel a running task. */
  async cancelTask(taskId: string): Promise<void> {
    await this.send('tasks/cancel', { taskId });
  }

  /**
   * Open a `subscriptions/listen` stream.
   *
   * Resolves once the server acknowledges the subscription, so callers know
   * which notification types were actually honoured before they start waiting
   * on them.
   */
  async listen(
    notifications: Record<string, unknown>,
    onNotification: (notification: { method: string; params?: Record<string, unknown> }) => void,
  ): Promise<{ acknowledged: Record<string, unknown>; close: () => void }> {
    const id = this.nextId++;
    const { body, headers } = this.buildRequest('subscriptions/listen', { notifications }, id);
    const controller = new AbortController();

    const response = await fetchWithinOrigin(
      this.options.url,
      { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal },
      this.fetchImpl,
    );

    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      controller.abort();
      throw new McpStatelessError(-32603, `subscriptions/listen failed with HTTP ${response.status}`);
    }

    let resolveAck: ((value: Record<string, unknown>) => void) | undefined;
    let rejectAck: ((reason: Error) => void) | undefined;
    let settled = false;
    const acknowledged = new Promise<Record<string, unknown>>((resolve, reject) => {
      resolveAck = (value) => {
        settled = true;
        resolve(value);
      };
      rejectAck = reject;
    });

    void this.pumpSse(response.body, (message) => {
      if (message['method'] === 'notifications/subscriptions/acknowledged') {
        const params = message['params'] as Record<string, unknown> | undefined;
        resolveAck?.((params?.['notifications'] as Record<string, unknown>) ?? {});
        return;
      }
      if (message['method']) onNotification(message as { method: string; params?: Record<string, unknown> });
    })
      .then(() => {
        // The stream ended without ever acknowledging. Settle rather than leave
        // `await acknowledged` pending for the life of the process.
        if (!settled) {
          rejectAck?.(new McpStatelessError(-32603, 'subscriptions/listen stream closed before acknowledgement'));
        }
      })
      .catch((error: unknown) => {
        if (settled) return; // Aborted by close() after a successful ack — expected.
        rejectAck?.(
          error instanceof McpStatelessError
            ? error
            : new McpStatelessError(
                -32603,
                `subscriptions/listen stream failed: ${withoutAddress(String(error), this.options.url)}`,
              ),
        );
      });

    return { acknowledged: await acknowledged, close: () => controller.abort() };
  }

  /** Build and issue one JSON-RPC request, returning its result. */
  private async send(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    // Each retry MUST use a NEW id — the spec treats the retry as an
    // independent request, not a continuation.
    const id = this.nextId++;
    const { body, headers } = this.buildRequest(method, params, id);

    const controller = new AbortController();
    const timeoutMs = this.options.requestTimeoutMs ?? 30_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let payload: JsonRpcResponse;
    try {
      const response = await fetchWithinOrigin(
        this.options.url,
        { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal },
        this.fetchImpl,
      );

      if (!response.ok) throw await this.httpError(response);
      payload = await this.readResponse(response);
    } finally {
      // Cleared on BOTH paths, or a rejected request would keep the timer (and
      // the event loop) alive until it fires.
      clearTimeout(timer);
    }

    if (payload.error) {
      throw new McpStatelessError(payload.error.code, payload.error.message, payload.error.data);
    }
    return payload.result ?? {};
  }

  /** Assemble the JSON-RPC body and its mirrored HTTP headers. */
  private buildRequest(
    method: string,
    params: Record<string, unknown>,
    id: number,
  ): { body: Record<string, unknown>; headers: Record<string, string> } {
    const meta: Record<string, unknown> = {
      [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
      [MCP_20260728_META.clientInfo]: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
      [MCP_20260728_META.clientCapabilities]: this.options.capabilities ?? {},
    };
    if (this.options.logLevel) meta[MCP_20260728_META.logLevel] = this.options.logLevel;

    const body = { jsonrpc: '2.0', id, method, params: { ...params, _meta: meta } };

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': PROTOCOL_2026_07_28,
      'Mcp-Method': method,
      ...(this.options.headers ?? {}),
    };

    const name = this.deriveName(method, params);
    if (name !== undefined) headers['Mcp-Name'] = encodeHeaderValue(name);

    if (method === 'tools/call' && typeof params['name'] === 'string') {
      Object.assign(
        headers,
        buildParamHeaders(this.toolSchemas.get(params['name'] as string), params['arguments'], encodeHeaderValue),
      );
    }

    return { body, headers };
  }

  private deriveName(method: string, params: Record<string, unknown>): string | undefined {
    if (NAME_FROM_PARAMS_NAME.includes(method) && typeof params['name'] === 'string') return params['name'] as string;
    if (NAME_FROM_PARAMS_URI.includes(method) && typeof params['uri'] === 'string') return params['uri'] as string;
    return undefined;
  }

  /**
   * Read either framing the server may choose.
   *
   * A JSON body is the response outright; an SSE body carries this request's
   * notifications followed by the final response, so notifications are forwarded
   * as they arrive and the terminating message is returned.
   */
  /** The error for a response that wasn't a success: its JSON-RPC error, else its body, with the HTTP status. */
  private async httpError(response: Response): Promise<McpStatelessError> {
    const text = await this.readText(response).catch(() => '');
    let rpcError: JsonRpcResponse['error'];
    try {
      const answer = JSON.parse(text) as JsonRpcResponse;
      if (answer.jsonrpc === '2.0') rpcError = answer.error;
    } catch {
      rpcError = undefined;
    }
    const http = { status: response.status, retryAfterMs: retryAfterMsOf(response.headers.get('retry-after')) };
    if (isRedirect(response)) {
      const { origin } = new URL(this.options.url);
      const location = response.headers.get('location');
      const target = location && URL.canParse(location, this.options.url) && new URL(location, this.options.url);
      const shownTarget = target && (target.origin === origin ? 'another path' : shownAddress(target.href));
      return new McpStatelessError(
        -32603,
        `HTTP ${response.status}: the server redirects${shownTarget ? ` to ${shownTarget}` : ''}, which is not followed (only a 307 or 308 within ${origin} is); set the remote's url to the address it redirects to`,
        undefined,
        http,
      );
    }
    if (rpcError) return new McpStatelessError(rpcError.code, rpcError.message, rpcError.data, http);
    const body = withoutAddress(text, this.options.url);
    return new McpStatelessError(-32603, `HTTP ${response.status}${body ? `: ${body}` : ''}`, undefined, http);
  }

  private async readResponse(response: Response): Promise<JsonRpcResponse> {
    const contentType = response.headers.get('content-type') ?? '';

    if (!contentType.includes('text/event-stream')) {
      const text = await this.readText(response);
      if (!text.trim()) return {};
      return JSON.parse(text) as JsonRpcResponse;
    }

    let final: JsonRpcResponse | undefined;
    if (response.body) {
      await this.pumpSse(response.body, (message) => {
        if (message['method']) {
          this.options.onNotification?.(message as { method: string; params?: Record<string, unknown> });
          return;
        }
        final = message as JsonRpcResponse;
      });
    }
    return final ?? {};
  }

  private get maxResponseBytes(): number {
    return this.options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  }

  private responseTooLarge(): McpStatelessError {
    return new McpStatelessError(-32603, `The server's answer is larger than ${this.maxResponseBytes} bytes`);
  }

  /** Read a whole body as text, cancelling it once it passes `maxResponseBytes`. */
  private async readText(response: Response): Promise<string> {
    if (!response.body) return '';
    const reader = response.body.getReader();
    const received = new ReceivedBytes(this.maxResponseBytes);
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > this.maxResponseBytes) {
        await reader.cancel().catch(() => undefined);
        throw this.responseTooLarge();
      }
      received.add(value);
    }
    return new TextDecoder().decode(received.take());
  }

  /**
   * Drain an SSE body, handing each decoded JSON message to `onMessage`. An unfinished frame is kept as its bytes,
   * and only a new chunk (with the three characters before it) is searched for the blank line that ends a frame.
   */
  private async pumpSse(
    body: ReadableStream<Uint8Array>,
    onMessage: (message: Record<string, unknown>) => void,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const pendingDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
    const pending = new ReceivedBytes(this.maxResponseBytes);
    let pendingBytes = 0;
    let tail = '';
    const tooLarge = async () => {
      await reader.cancel().catch(() => undefined);
      return this.responseTooLarge();
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      if (!/\r?\n\r?\n/.test(tail + text)) {
        const encoded = encoder.encode(text);
        pendingBytes += encoded.byteLength;
        if (pendingBytes > this.maxResponseBytes) throw await tooLarge();
        pending.add(encoded);
        tail = (tail + text).slice(-3);
        continue;
      }
      let buffer = pendingDecoder.decode(pending.take()) + text;

      let separator: number;
      while ((separator = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const block = buffer.slice(0, separator);
        buffer = buffer.slice(separator).replace(/^\r?\n\r?\n/, '');
        if (utf8Length(block) > this.maxResponseBytes) throw await tooLarge();

        const data = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice('data:'.length).trimStart())
          .join('\n');
        if (!data) continue;

        try {
          onMessage(JSON.parse(data) as Record<string, unknown>);
        } catch {
          // A malformed frame is skipped rather than killing the stream — SSE
          // comments and keep-alives legitimately carry no JSON.
        }
      }
      const encoded = encoder.encode(buffer);
      pendingBytes = encoded.byteLength;
      if (pendingBytes > this.maxResponseBytes) throw await tooLarge();
      pending.add(encoded);
      tail = buffer.slice(-3);
    }
  }

  private warn(message: string): void {
    console.warn(`[McpStatelessClient] ${message}`);
  }
}

/** Convenience: the capability object a client declaring the tasks extension sends. */
export const TASKS_CLIENT_CAPABILITY = { extensions: { [TASKS_EXTENSION_ID]: {} } };

/** Re-exported so callers can check task terminality without importing the extension module. */
export { TERMINAL_TASK_STATUSES };
