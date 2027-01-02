/**
 * MCP client for protocol revision 2026-07-28.
 *
 * FrontMCP's own client for 2026 servers. It predates the MCP SDK's support
 * for the revision, and it speaks FrontMCP's tasks and events extensions. It is small on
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
import {
  FILES_EXTENSION_ID,
  MCP_20260728_ERROR_CODES,
  MCP_20260728_META,
  PROTOCOL_2026_07_28,
  SUBSCRIPTIONS_ACKNOWLEDGED_METHOD,
  UPLOAD_REQUIRED_RESULT_TYPE,
  type Implementation,
} from '@frontmcp/protocol';
import { escapeControlCharacters, ReceivedBytes, shownAddress, withoutPathOf, withShownAddress } from '@frontmcp/utils';

import { listAllPages, type ListLimits } from '../../../common/utils/list-all-pages.utils';
import { fetchWithinOrigin, isRedirect } from '../../../utils/same-origin-fetch.utils';
import { answerWithin, runAfter } from '../../../utils/timer.utils';
import { assertNoReservedHeaders, buildMcpRequestHeaders } from '../request-headers';
import { clientSupportsTasks, TASKS_EXTENSION_ID, TERMINAL_TASK_STATUSES } from '../tasks-extension';
import { validateHeaderParams, type HeaderParamValidation } from './header-params';
import { McpStatelessError } from './mcp-stateless.error';
import {
  readTaskHandle,
  RemoteTask,
  RemoteTaskProtocolError,
  type InputRequest,
  type RemoteTaskReference,
  type RemoteTaskWaitOptions,
  type TaskTransport,
} from './task-client';

export { McpStatelessError };

/** Answers the client supplies when a server asks for input via MRTR. */
export interface McpStatelessInputHandlers {
  /** Handle an `elicitation/create` request. */
  onElicit?: (params: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Handle a `sampling/createMessage` request. */
  onSample?: (params: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Handle a `roots/list` request. */
  onListRoots?: () =>
    Promise<{ roots: Array<{ uri: string; name?: string }> }> | { roots: Array<{ uri: string; name?: string }> };
}

export interface McpStatelessClientOptions {
  /** The MCP endpoint URL. */
  url: string;
  clientInfo?: Implementation;
  /** Capabilities declared on EVERY request (they are per-request in this revision). */
  capabilities?: Record<string, unknown>;
  /**
   * Extra headers (e.g. `Authorization`) sent with every request. The headers the client writes itself are refused:
   * `Accept`, `Content-Type`, `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`, `Mcp-Param-*` and `Mcp-Session-Id`.
   */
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
  /** The most one listing keeps, over all its pages; default 10,000 entries and 16 MiB. */
  listLimits?: ListLimits;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
}

/** A `Retry-After` header in milliseconds: delay seconds, or an HTTP date. */
export function retryAfterMsOf(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  const ms = Number.isNaN(seconds) ? Date.parse(header) - Date.now() : seconds * 1000;
  return Number.isNaN(ms) ? undefined : Math.max(0, ms);
}

/** How one call is made and waited for. */
export interface McpStatelessCallOptions extends RemoteTaskWaitOptions {
  /**
   * The longest wait for the task the call became, in milliseconds; the client's `maxTaskWaitMs` when not set. The task
   * goes on after it. Also the longest wait for the answer to each question asked before that; no limit when not set.
   */
  maxWaitMs?: number;
  /** Ends the call: nothing more is sent for it. It does not cancel a task: that is `cancel()`. */
  signal?: AbortSignal;
  /** Who answers the server's questions during this call, in place of the client's `handlers`. */
  handlers?: McpStatelessInputHandlers;
  /** The most bytes read for one answer to this call or about its task, in place of the client's `maxResponseBytes`. */
  maxResponseBytes?: number;
  /** Called with the task the server started for this call. Its `reference` is what `resumeTask()` takes. */
  onTask?: (task: RemoteTask) => void;
}

/** What `startTool()` got: the result, or the task that will have it. */
export type McpStatelessToolStart =
  { kind: 'result'; result: Record<string, unknown> } | { kind: 'task'; task: RemoteTask };

interface JsonRpcResponse {
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

const DEFAULT_CLIENT_INFO: Implementation = { name: 'frontmcp-20260728-client', version: '1.0.0' };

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

/** What has an input schema whose `x-mcp-header` arguments travel as headers. */
type AnnotatedKind = 'tools' | 'events';

/** The kind of what a request passes arguments to, when its schema can ask for headers. */
function annotatedKindOf(method: string): AnnotatedKind | undefined {
  if (method === 'tools/call') return 'tools';
  return method.startsWith('events/') && method !== 'events/list' ? 'events' : undefined;
}

export class McpStatelessClient {
  private nextId = 1;
  private readonly options: Required<Pick<McpStatelessClientOptions, 'url' | 'maxInputRounds' | 'requestTimeoutMs'>> &
    McpStatelessClientOptions;
  /** Input schemas by kind and name, needed to derive `Mcp-Param-*` headers. */
  private readonly inputSchemas = { tools: new Map<string, unknown>(), events: new Map<string, unknown>() };

  constructor(options: McpStatelessClientOptions) {
    assertNoReservedHeaders(options.headers);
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
    return this.listAnnotated('tools');
  }

  /** List event types as {@link listTools} lists tools: every page, without those whose annotations are invalid. */
  async listEvents(): Promise<Array<Record<string, unknown>>> {
    return this.listAnnotated('events');
  }

  private async listAnnotated(kind: AnnotatedKind, signal?: AbortSignal): Promise<Array<Record<string, unknown>>> {
    const method = `${kind}/list`;
    const listed = await listAllPages(
      method,
      async (cursor) => {
        const result = await this.request(method, cursor ? { cursor } : {}, { signal });
        return {
          items: Array.isArray(result[kind]) ? (result[kind] as Array<Record<string, unknown>>) : [],
          nextCursor: typeof result['nextCursor'] === 'string' ? result['nextCursor'] : undefined,
        };
      },
      (message) => new McpStatelessError(-32603, message),
      this.options.listLimits,
    );

    // The list is whole: what the server lists no more is forgotten
    this.inputSchemas[kind].clear();
    return listed.filter((definition) => {
      const name = String(definition['name']);
      const { valid, reason } = this.registerInputSchema(kind, name, definition['inputSchema']);
      if (!valid) this.warn(`Rejecting ${kind === 'tools' ? 'tool' : 'event'} "${name}": ${reason}`);
      return valid;
    });
  }

  /**
   * Remember the input schema of a tool or an event type: later requests that name it repeat its `x-mcp-header`
   * arguments as `Mcp-Param-*` headers. `listTools()` and `listEvents()` do this for all they list. A schema with an
   * invalid annotation is not remembered, and the answer names the reason: the spec wants its tool or event unused.
   */
  registerInputSchema(kind: 'tools' | 'events', name: string, inputSchema: unknown): HeaderParamValidation {
    const validation = validateHeaderParams(inputSchema);
    if (validation.valid) this.inputSchemas[kind].set(name, inputSchema);
    else this.inputSchemas[kind].delete(name);
    return validation;
  }

  /** Calls a tool and waits for its result, also when the server runs the call as a task. */
  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    options: McpStatelessCallOptions = {},
  ): Promise<Record<string, unknown>> {
    return this.request('tools/call', { name, arguments: args }, options);
  }

  /** Calls a tool without waiting for the task the server may run it as. */
  async startTool(
    name: string,
    args: Record<string, unknown> = {},
    options: Pick<McpStatelessCallOptions, 'signal' | 'handlers' | 'maxWaitMs'> = {},
  ): Promise<McpStatelessToolStart> {
    return this.start('tools/call', { name, arguments: args }, options);
  }

  /** Takes up a task from its saved reference. The tool does not run again. */
  resumeTask(reference: RemoteTaskReference, options: Pick<McpStatelessCallOptions, 'handlers'> = {}): RemoteTask {
    const transport = this.taskTransport(options.handlers);
    if (reference.v !== 1 || typeof reference.taskId !== 'string' || !reference.taskId) {
      throw new RemoteTaskProtocolError('The reference names no task');
    }
    if (reference.server !== transport.server) {
      throw new RemoteTaskProtocolError(`The task is at ${reference.server}, not at ${transport.server}`);
    }
    return new RemoteTask(transport, { taskId: reference.taskId }, this.options.maxTaskWaitMs);
  }

  async readResource(
    uri: string,
    options: Pick<McpStatelessCallOptions, 'signal' | 'handlers' | 'maxWaitMs'> = {},
  ): Promise<Record<string, unknown>> {
    return this.request('resources/read', { uri }, options);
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

  async getPrompt(
    name: string,
    args: Record<string, string> = {},
    options: Pick<McpStatelessCallOptions, 'signal' | 'handlers' | 'maxWaitMs'> = {},
  ): Promise<Record<string, unknown>> {
    return this.request('prompts/get', { name, arguments: args }, options);
  }

  /**
   * Issue a request, resolving MRTR round trips and task handles transparently.
   *
   * The caller sees a single promise for the FINAL result, which is the whole
   * point of centralising this: every entry point would otherwise need its own
   * retry loop.
   */
  async request(
    method: string,
    params: Record<string, unknown> = {},
    options: McpStatelessCallOptions = {},
  ): Promise<Record<string, unknown>> {
    const outcome = await this.start(method, params, options);
    if (outcome.kind === 'result') return outcome.result;
    options.onTask?.(outcome.task);
    return outcome.task.wait(options);
  }

  /** Issues a request, answers the questions asked before it runs, and returns its result or its task. */
  private async start(
    method: string,
    params: Record<string, unknown>,
    options: McpStatelessCallOptions,
  ): Promise<McpStatelessToolStart> {
    let carriedState: string | undefined;
    let inputResponses: Record<string, Record<string, unknown>> | undefined;

    for (let round = 0; round <= this.options.maxInputRounds; round++) {
      options.signal?.throwIfAborted();
      const attemptParams: Record<string, unknown> = { ...params };
      if (inputResponses) attemptParams['inputResponses'] = inputResponses;
      // MUST be echoed back verbatim, and MUST be omitted when the server sent none.
      if (carriedState !== undefined) attemptParams['requestState'] = carriedState;

      const result = await this.withListedSchema(
        method,
        params,
        () => this.send(method, attemptParams, options.signal, options.maxResponseBytes),
        options.signal,
      );

      const resultType = result['resultType'];
      if (resultType === 'task' && this.mayAnswerWithTask(method)) {
        const transport = this.taskTransport(options.handlers, options.maxResponseBytes);
        return { kind: 'task', task: new RemoteTask(transport, readTaskHandle(result), this.options.maxTaskWaitMs) };
      }
      if (resultType !== 'input_required') {
        if (!this.understands(resultType)) {
          throw new RemoteTaskProtocolError(
            `The server answered ${method} with a result of a kind this client did not ask for`,
          );
        }
        return { kind: 'result', result };
      }

      inputResponses = await this.gatherInputs(
        (result['inputRequests'] as Record<string, InputRequest>) ?? {},
        options,
      );
      carriedState = typeof result['requestState'] === 'string' ? (result['requestState'] as string) : undefined;
    }

    throw new McpStatelessError(-32603, `Server kept requesting input after ${this.options.maxInputRounds} rounds`);
  }

  private mayAnswerWithTask(method: string): boolean {
    return method === 'tools/call' && clientSupportsTasks(this.options.capabilities ?? {});
  }

  /** A result without a kind is a complete one; an upload request is for a caller that declared the files extension. */
  private understands(resultType: unknown): boolean {
    if (resultType === undefined || resultType === 'complete') return true;
    const extensions = (this.options.capabilities?.['extensions'] ?? {}) as Record<string, unknown>;
    return resultType === UPLOAD_REQUIRED_RESULT_TYPE && FILES_EXTENSION_ID in extensions;
  }

  /** What a task of this server needs of this client. */
  private taskTransport(handlers = this.options.handlers, maxResponseBytes?: number): TaskTransport {
    return {
      server: new URL(this.options.url).origin,
      send: (method, params, signal) => this.send(method, params, signal, maxResponseBytes),
      answer: (request) => this.answerOf(request, handlers),
      listen: async (taskId, onState, signal) => {
        const { acknowledged, closed, close } = await this.listen(
          { taskIds: [taskId] },
          ({ method, params }) => {
            if (method === 'notifications/tasks' && params) onState(params);
          },
          { signal, maxResponseBytes },
        );
        const granted = acknowledged['taskIds'];
        if (Array.isArray(granted) && granted.includes(taskId)) return { closed };
        close();
        throw new McpStatelessError(-32603, 'The server does not tell of this task');
      },
    };
  }

  /** Fulfil each `inputRequests` entry using the handlers of the call, or the configured ones, within its limits. */
  private async gatherInputs(
    requests: Record<string, InputRequest>,
    { handlers = this.options.handlers, signal, maxWaitMs = Number.POSITIVE_INFINITY }: McpStatelessCallOptions,
  ): Promise<Record<string, Record<string, unknown>>> {
    const answers: Record<string, Record<string, unknown>> = Object.create(null);
    for (const [key, request] of Object.entries(requests)) {
      const answer = this.answerOf(request, handlers);
      if (!answer) {
        throw new McpStatelessError(-32603, `Server requested ${request.method} but no handler is configured`);
      }
      answers[key] = await answerWithin(answer, maxWaitMs, signal, {
        late: () => new McpStatelessError(-32603, `Nobody answered ${request.method} within ${maxWaitMs}ms`),
        aborted: () => signal?.reason,
      });
    }
    return answers;
  }

  /** The answer to one question; `undefined` when no handler takes it. */
  private answerOf(
    request: InputRequest,
    handlers: McpStatelessInputHandlers = {},
  ): Promise<Record<string, unknown>> | undefined {
    const onElicit = handlers.onElicit?.bind(handlers);
    const onSample = handlers.onSample?.bind(handlers);
    const onListRoots = handlers.onListRoots?.bind(handlers);
    const params = request.params ?? {};
    if (request.method === 'elicitation/create' && onElicit) return (async () => onElicit(params))();
    if (request.method === 'sampling/createMessage' && onSample) return (async () => onSample(params))();
    if (request.method === 'roots/list' && onListRoots) return (async () => ({ ...(await onListRoots()) }))();
    return undefined;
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
   * on them. An acknowledgement takes no longer than a request may; the stream after it has no time limit.
   * `closed` resolves when the stream is over, whoever ended it.
   */
  async listen(
    notifications: Record<string, unknown>,
    onNotification: (notification: { method: string; params?: Record<string, unknown> }) => void,
    options: Pick<McpStatelessCallOptions, 'signal' | 'maxResponseBytes'> = {},
  ): Promise<{ acknowledged: Record<string, unknown>; close: () => void; closed: Promise<void> }> {
    const id = this.nextId++;
    const { body, headers } = this.buildRequest('subscriptions/listen', { notifications }, id);
    const controller = new AbortController();
    const close = () => controller.abort();
    if (options.signal?.aborted) close();
    options.signal?.addEventListener('abort', close, { once: true });
    const callOff = runAfter(this.options.requestTimeoutMs, close);
    const forget = () => {
      callOff();
      options.signal?.removeEventListener('abort', close);
    };

    let acknowledge: (value: Record<string, unknown>) => void = () => undefined;
    const acknowledgement = new Promise<Record<string, unknown>>((resolve) => (acknowledge = resolve));
    try {
      const response = await fetchWithinOrigin(
        this.options.url,
        { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal },
        this.fetchImpl,
      );
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new McpStatelessError(-32603, `subscriptions/listen failed with HTTP ${response.status}`);
      }

      const pumped = this.pumpSse(
        response.body,
        (message) => {
          if (message['method'] === SUBSCRIPTIONS_ACKNOWLEDGED_METHOD) {
            const params = message['params'] as Record<string, unknown> | undefined;
            acknowledge((params?.['notifications'] as Record<string, unknown>) ?? {});
            return;
          }
          if (message['method']) onNotification(message as { method: string; params?: Record<string, unknown> });
        },
        options.maxResponseBytes,
      );
      const closed = pumped.catch(() => undefined).finally(forget);
      const endedEarly = pumped.then(
        () => {
          throw new McpStatelessError(-32603, 'subscriptions/listen stream closed before acknowledgement');
        },
        (error: unknown) => {
          if (error instanceof McpStatelessError) throw error;
          throw new McpStatelessError(-32603, `subscriptions/listen stream failed: ${String(error)}`);
        },
      );
      endedEarly.catch(() => undefined);
      const acknowledged = await Promise.race([acknowledgement, endedEarly]);
      callOff();
      return { acknowledged, close, closed };
    } catch (error) {
      close();
      forget();
      throw error;
    }
  }

  /**
   * Send a request whose answer stays open, such as `events/stream`: each of its notifications goes to `onNotification`,
   * and the result comes with its last message, or empty when the server ends it without one. It has no deadline, so
   * `signal` ends one that went silent, and then rejects.
   */
  async stream(
    method: string,
    params: Record<string, unknown>,
    onNotification: (notification: { method: string; params?: Record<string, unknown> }) => void,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.withListedSchema(method, params, () => this.holdStream(method, params, onNotification, signal), signal);
  }

  private async holdStream(
    method: string,
    params: Record<string, unknown>,
    onNotification: (notification: { method: string; params?: Record<string, unknown> }) => void,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const { body, headers } = this.buildRequest(method, params, id);
    // Ends the connection once the answer is there, also when the server leaves it open
    const answered = new AbortController();
    let answer: JsonRpcResponse | undefined;
    try {
      const response = await fetchWithinOrigin(
        this.options.url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.any([signal, answered.signal]),
        },
        this.fetchImpl,
      );
      if (!response.ok) throw await this.httpError(response);
      const isStream = response.headers.get('content-type')?.includes('text/event-stream');
      if (!isStream || !response.body) {
        answer = JSON.parse((await this.readText(response)) || '{}') as JsonRpcResponse;
      } else {
        await this.pumpSse(response.body, (message) => {
          if (answer) return;
          if (typeof message['method'] === 'string') {
            onNotification(message as { method: string; params?: Record<string, unknown> });
          } else if (message['id'] === id) {
            answer = message as JsonRpcResponse;
            answered.abort();
          }
        });
      }
    } catch (error) {
      if (!answer) throw error;
    }
    signal.throwIfAborted();
    if (answer?.error) throw new McpStatelessError(answer.error.code, answer.error.message, answer.error.data);
    return answer?.result ?? {};
  }

  /**
   * Send a request, and once more when the server refuses its headers and lists another input schema by now: headers made
   * from an older schema do not match. Such a request was refused before it ran.
   */
  private async withListedSchema(
    method: string,
    params: Record<string, unknown>,
    send: () => Promise<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    // Read now: another listing can replace it before the answer comes
    const sentWith = JSON.stringify(this.inputSchemaOf(method, params));
    try {
      return await send();
    } catch (error) {
      const kind = annotatedKindOf(method);
      const refused = error instanceof McpStatelessError && error.code === MCP_20260728_ERROR_CODES.headerMismatch;
      if (!kind || !refused) throw error;

      signal?.throwIfAborted();
      await this.listAnnotated(kind, signal).catch(() => undefined);
      signal?.throwIfAborted();
      const listed = this.inputSchemaOf(method, params);
      // None is known of one the client does not use, as its annotations are invalid
      if (listed === undefined || JSON.stringify(listed) === sentWith) throw error;
      return send();
    }
  }

  private inputSchemaOf(method: string, params: Record<string, unknown>): unknown {
    const kind = annotatedKindOf(method);
    const { name } = params;
    return kind && typeof name === 'string' ? this.inputSchemas[kind].get(name) : undefined;
  }

  /** Build and issue one JSON-RPC request, returning its result. */
  private async send(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    maxResponseBytes?: number,
  ): Promise<Record<string, unknown>> {
    // Each retry MUST use a NEW id — the spec treats the retry as an
    // independent request, not a continuation.
    const id = this.nextId++;
    const { body, headers } = this.buildRequest(method, params, id);

    const controller = new AbortController();
    const abort = () => controller.abort();
    const callOff = runAfter(this.options.requestTimeoutMs, abort);
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });

    let payload: JsonRpcResponse;
    try {
      const response = await fetchWithinOrigin(
        this.options.url,
        { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal },
        this.fetchImpl,
      );

      if (!response.ok) throw await this.httpError(response, maxResponseBytes);
      payload = await this.readResponse(response, maxResponseBytes);
    } finally {
      // Cleared on BOTH paths, or a rejected request would keep the timer (and
      // the event loop) alive until it fires.
      callOff();
      signal?.removeEventListener('abort', abort);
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
    const callerMeta = params['_meta'] as Record<string, unknown> | undefined;
    const meta: Record<string, unknown> = {
      ...callerMeta,
      // After the caller's own, which cannot speak for this connection
      [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
      [MCP_20260728_META.clientInfo]: this.options.clientInfo ?? DEFAULT_CLIENT_INFO,
      [MCP_20260728_META.clientCapabilities]: this.options.capabilities ?? {},
    };
    if (this.options.logLevel) meta[MCP_20260728_META.logLevel] = this.options.logLevel;
    else delete meta[MCP_20260728_META.logLevel];

    const body = { jsonrpc: '2.0', id, method, params: { ...params, _meta: meta } };

    const headers = {
      ...this.options.headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...buildMcpRequestHeaders({ method, params }, this.inputSchemaOf(method, params)),
    };

    return { body, headers };
  }

  /** The error for a response that wasn't a success: its JSON-RPC error, else its body, with the HTTP status. */
  private async httpError(response: Response, maxBytes = this.maxResponseBytes): Promise<McpStatelessError> {
    const text = await this.readText(response, maxBytes).catch(() => '');
    let rpcError: JsonRpcResponse['error'];
    try {
      const { error } = JSON.parse(text) as { error?: Partial<NonNullable<JsonRpcResponse['error']>> | string };
      // A gateway or an OAuth layer answers an `error` of another shape, which is told as the body
      if (typeof error === 'object' && typeof error?.code === 'number') {
        rpcError = { code: error.code, message: String(error.message ?? ''), data: error.data };
      }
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
    const body = withoutPathOf(withShownAddress(text, this.options.url), this.options.url);
    return new McpStatelessError(-32603, `HTTP ${response.status}${body ? `: ${body}` : ''}`, undefined, http);
  }

  /**
   * Read either framing the server may choose.
   *
   * A JSON body is the response outright; an SSE body carries this request's
   * notifications followed by the final response, so notifications are forwarded
   * as they arrive and the terminating message is returned.
   */
  private async readResponse(response: Response, maxBytes = this.maxResponseBytes): Promise<JsonRpcResponse> {
    const contentType = response.headers.get('content-type') ?? '';

    if (!contentType.includes('text/event-stream')) {
      const text = await this.readText(response, maxBytes);
      if (!text.trim()) return {};
      return JSON.parse(text) as JsonRpcResponse;
    }

    let final: JsonRpcResponse | undefined;
    if (response.body) {
      await this.pumpSse(
        response.body,
        (message) => {
          if (message['method']) {
            this.options.onNotification?.(message as { method: string; params?: Record<string, unknown> });
            return;
          }
          final = message as JsonRpcResponse;
        },
        maxBytes,
      );
    }
    return final ?? {};
  }

  private get maxResponseBytes(): number {
    return this.options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  }

  private responseTooLarge(maxBytes: number): McpStatelessError {
    return new McpStatelessError(-32603, `The server's answer is larger than ${maxBytes} bytes`);
  }

  /** Read a whole body as text, cancelling it once it passes `maxBytes`. */
  private async readText(response: Response, maxBytes = this.maxResponseBytes): Promise<string> {
    if (!response.body) return '';
    const reader = response.body.getReader();
    const received = new ReceivedBytes(maxBytes);
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw this.responseTooLarge(maxBytes);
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
    maxBytes = this.maxResponseBytes,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const pendingDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
    const pending = new ReceivedBytes(maxBytes);
    let pendingBytes = 0;
    let tail = '';
    const tooLarge = async () => {
      await reader.cancel().catch(() => undefined);
      return this.responseTooLarge(maxBytes);
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      if (!/\r?\n\r?\n/.test(tail + text)) {
        const encoded = encoder.encode(text);
        pendingBytes += encoded.byteLength;
        if (pendingBytes > maxBytes) throw await tooLarge();
        pending.add(encoded);
        tail = (tail + text).slice(-3);
        continue;
      }
      let buffer = pendingDecoder.decode(pending.take()) + text;

      let separator: number;
      while ((separator = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const block = buffer.slice(0, separator);
        buffer = buffer.slice(separator).replace(/^\r?\n\r?\n/, '');
        if (utf8Length(block) > maxBytes) throw await tooLarge();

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
      if (pendingBytes > maxBytes) throw await tooLarge();
      pending.add(encoded);
      tail = buffer.slice(-3);
    }
  }

  private warn(message: string): void {
    console.warn(escapeControlCharacters(`[McpStatelessClient] ${message}`));
  }
}

/** Convenience: the capability object a client declaring the tasks extension sends. */
export const TASKS_CLIENT_CAPABILITY = { extensions: { [TASKS_EXTENSION_ID]: {} } };

/** Re-exported so callers can check task terminality without importing the extension module. */
export { TERMINAL_TASK_STATUSES };
