/**
 * `handle:mcp-20260728` — the request pipeline for MCP protocol revision 2026-07-28.
 *
 * This revision is stateless: there is no `initialize` handshake, no
 * `Mcp-Session-Id`, and no server→client request direction. Rather than bend
 * the session-oriented transports into that shape, it gets its own flow —
 * a sibling of `handle:streamable-http` / `handle:stateless-http`, hookable at
 * every stage like all the others, reached only when the request explicitly
 * declares the 2026-07-28 revision.
 *
 * Every earlier revision continues down its original flow untouched.
 *
 * stdio runs it too (`StdioRevisionRouter`); `ServerRequestTokens.stdio` waives the HTTP-only header rules.
 *
 * @see https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
 */
import { isAnonymousSubject } from '@frontmcp/auth';
import { resolvePartitionKey } from '@frontmcp/guard';
import { safeParseInput, internalZ as z } from '@frontmcp/lazy-zod';
import {
  MCP_20260728_META,
  PROTOCOL_2026_07_28,
  StreamEventsRequestSchema,
  type AuthInfo,
  type LoggingLevel,
  type SubscriptionFilter,
} from '@frontmcp/protocol';
import { captureRequest, runEach } from '@frontmcp/utils';

import { findPersonTool } from '../../app/person-entries.utils';
import { loadRemoteAppCapabilities } from '../../app/remote-capabilities.utils';
import {
  authInfoFromAuthorization,
  buildPartitionContext,
  Flow,
  FlowBase,
  FlowHooksOf,
  httpInputSchema,
  httpOutputSchema,
  httpRespond,
  ServerRequestTokens,
  type Authorization,
  type FlowPlan,
  type FlowRunOptions,
  type StdioRequestOrigin,
} from '../../common';
import { lookupTool } from '../../common/utils/tool-lookup.utils';
import { entryPushCheck } from '../../common/utils/workload-owner.utils';
import { HttpMethodNotAllowedError, QuotaExceededError } from '../../errors';
import { errorMessageForLog } from '../../logger/request-text';
import { resolvePlatformType, supportsChannels, type ClientCapabilities, type ClientInfo } from '../../notification';
import { hasExpiredCaller, MAX_RESOURCE_SUBSCRIPTIONS, sessionCallerOf } from '../../notification/notification.service';
import { type Scope } from '../../scope';
import { composeCallerInstructions } from '../../skill/skill-instructions.helper';
import { toolCallRefusal } from '../../tool/tool-call-gate';
import {
  countListenStream,
  createSubscriptionStream,
  declaresProtocol20260728,
  dispatch20260728,
  eventStreamFrames,
  isProtocol20260728Request,
  isRequestId,
  listenerMayReceive,
  MCP_HEADERS,
  readHeader,
  RequestNotificationSink,
  resolveTaskPrincipal,
  toJsonRpcError,
  validate20260728Request,
  validateParamHeaders,
  watchRequestCancellation,
  type JsonRpcErrorPayload,
  type LateHeaderCheck,
  type RequestCancellation,
  type UnknownEntryAnswer,
} from '../mcp-20260728';
import { MAX_TASK_SUBSCRIPTIONS, ownTasks } from '../mcp-20260728/task-watch';
import {
  clientSupportsTasks,
  resolveTaskOwner,
  TASKS_EXTENSION_ID,
  tasksExtensionRequired,
} from '../mcp-20260728/tasks-extension';
import { mcpRequestSurface } from '../mcp-handlers/mcp-surface';
import { mcpRefusal } from '../mcp-refusal';
import { streamHeartbeatMs, withKeepAlive } from '../stream-keep-alive';
import { endedWhenUnread, endWhenStalled, streamLimitsOf, type StreamLimits } from '../stream-limits';

export const plan = {
  pre: ['parseInput', 'validate', 'router'],
  execute: ['handleNotification', 'handleSubscriptions', 'handleEventStream', 'handleMessage'],
  post: [],
  finalize: ['cleanup'],
} as const satisfies FlowPlan<string>;

/**
 * `subscriptions/listen` params.
 *
 * Validated rather than cast: the filter reaches `new Set(...)` inside the
 * stream generator, so a non-array `resourceSubscriptions` would throw AFTER
 * the 200 and the SSE headers are already committed — the client would see a
 * truncated stream instead of a JSON-RPC error.
 */
/** The most resource URIs one `subscriptions/listen` may ask for: each one runs the `resources:subscribe` checks. */
export { MAX_RESOURCE_SUBSCRIPTIONS };

const subscriptionParamsSchema = z.object({
  notifications: z
    .object({
      toolsListChanged: z.boolean().optional(),
      promptsListChanged: z.boolean().optional(),
      resourcesListChanged: z.boolean().optional(),
      resourceSubscriptions: z
        .array(z.string())
        .max(MAX_RESOURCE_SUBSCRIPTIONS, {
          message: `subscriptions/listen takes at most ${MAX_RESOURCE_SUBSCRIPTIONS} resourceSubscriptions`,
        })
        .optional(),
      taskIds: z
        .array(z.string())
        .max(MAX_TASK_SUBSCRIPTIONS, {
          message: `subscriptions/listen takes at most ${MAX_TASK_SUBSCRIPTIONS} taskIds`,
        })
        .optional(),
    })
    .default({}),
});

/** JSON-RPC ids are strings or numbers; the id is echoed as the subscription id. */
const requestIdSchema = z.union([z.string(), z.number()]);

export const stateSchema = z.object({
  /** Negotiated protocol version for this request. */
  version: z.string().optional(),
  requestType: z.enum(['notification', 'subscriptions', 'eventStream', 'message']).optional(),
  isAnonymous: z.boolean().default(true),
  /** Whether the client declared this revision itself (not served under it by default). */
  clientDeclaredRevision: z.boolean().optional(),
  /** Set for a caller who may not know the tool or event the request names: the answer in place of running it. */
  answerAsUnknown: (z.any() as z.ZodType<UnknownEntryAnswer>).optional(),
  lateHeaderCheck: (z.any() as z.ZodType<LateHeaderCheck>).optional(),
});

const name = 'handle:mcp-20260728' as const;
const { Stage } = FlowHooksOf(name);

type HandleMcp20260728RunOptions = FlowRunOptions<
  HandleMcp20260728Flow,
  typeof plan,
  typeof httpInputSchema,
  typeof httpOutputSchema,
  typeof stateSchema
>;

declare global {
  interface ExtendFlows {
    'handle:mcp-20260728': HandleMcp20260728RunOptions;
    /** @deprecated The name of the flow before 2.0. Its hooks run as those of `handle:mcp-20260728`. */
    'handle:mcp-202607280728': HandleMcp20260728RunOptions;
  }
}

const encoder = new TextEncoder();

/** Serialize one JSON-RPC message as an SSE `message` event. */
function frame(message: unknown): Uint8Array {
  return encoder.encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
}

/** True when the client is willing to receive an SSE response stream. */
function acceptsEventStream(headers: Record<string, unknown> | undefined): boolean {
  const accept = readHeader(headers, 'accept');
  return typeof accept === 'string' && accept.includes('text/event-stream');
}

/**
 * OpenTelemetry context carried on `_meta` (SEP-414).
 *
 * The W3C names are used verbatim and echoed back on the result, so a client can
 * stitch its span to the server's without an out-of-band correlation id.
 */
const TRACE_META_KEYS = ['traceparent', 'tracestate', 'baggage'] as const;

export function extractTraceContext(meta: Record<string, unknown>): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const key of TRACE_META_KEYS) {
    if (typeof meta[key] === 'string') out[key] = meta[key] as string;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Stream a request's notifications followed by its final response.
 *
 * The dispatch runs concurrently with the drain loop so a long tool can report
 * progress while it works; the final JSON-RPC response terminates the stream,
 * as the transport spec prescribes.
 */
async function* streamMessageResponse(
  options: Parameters<typeof dispatch20260728>[0],
  sink: RequestNotificationSink,
  requestId: unknown,
  runInContext: (fn: () => Promise<void>) => Promise<void>,
): AsyncIterable<Uint8Array> {
  let outcome: Awaited<ReturnType<typeof dispatch20260728>> | undefined;
  let failure: unknown;

  // The stream body is drained by the response renderer, which runs AFTER the
  // flow has unwound out of its AsyncLocalStorage scope. Re-entering the
  // captured context is what keeps `this.tryGetContext()` — and therefore
  // `notify()` / `progress()` / `elicit()` — working inside the entry.
  const running = runInContext(async () => {
    try {
      outcome = await dispatch20260728(options);
    } catch (error: unknown) {
      failure = error;
    }
  }).finally(() => sink.close());

  try {
    while (!sink.closed) {
      await sink.waitForActivity();
      for (let notification = sink.next(); notification; notification = sink.next()) {
        yield frame({ jsonrpc: '2.0', method: notification.method, params: notification.params });
      }
    }
  } finally {
    // A client that left takes none of what waits
    sink.discard();
  }

  await running;

  const id = requestId ?? null;
  if (failure !== undefined) {
    const mapped = toJsonRpcError(failure, String(options.body['method']), options.scope.logger);
    yield frame({ jsonrpc: '2.0', id, error: mapped.error });
    return;
  }
  if (outcome?.kind === 'error') {
    yield frame({ jsonrpc: '2.0', id, error: outcome.error });
    return;
  }
  yield frame({ jsonrpc: '2.0', id, result: outcome?.result });
}

/**
 * Whether the caller did not authenticate, which is what lets a result be `cacheScope: 'public'`
 * and keeps the caller from owning a task.
 *
 * Not "has no bearer token": a caller that presented a static key (`auth: { mode: 'static' }`)
 * authenticated, though its authorization carries no token, only the key's subject. A caller is
 * anonymous only when its subject is anonymous too, and it has no token or a public-mode session.
 */
function isAnonymousCaller(auth: Authorization | undefined): boolean {
  if (!auth) return true;
  if (!isAnonymousSubject(auth.user?.sub)) return false;
  return !auth.token || auth.session?.payload?.isPublic === true;
}

/** Build the JSON-RPC error envelope for a failed 2026-07-28 request. */
function errorResponse(status: number, error: JsonRpcErrorPayload, id: unknown) {
  return httpRespond.json(
    {
      jsonrpc: '2.0',
      // A refused request whose id is none is answered with a null id
      id: isRequestId(id) ? id : null,
      error,
    },
    { status },
  );
}

@Flow({
  name,
  plan,
  access: 'authorized',
  inputSchema: httpInputSchema,
  outputSchema: httpOutputSchema,
})
export default class HandleMcp20260728Flow extends FlowBase<typeof name> {
  name = name;

  private get log() {
    return this.scope.logger.child('HandleMcp20260728Flow');
  }

  /** A stdio request's caller (`auth.stdio`) becomes its context's caller, as `http:request` records an HTTP one. */
  @Stage('parseInput')
  async parseInput() {
    const { request } = this.rawInput;
    const auth = request[ServerRequestTokens.auth] as Authorization | undefined;
    if (auth && request[ServerRequestTokens.stdio] !== undefined) {
      this.tryGetContext()?.recordAuthorization(authInfoFromAuthorization(auth));
    }

    this.state.set(stateSchema.parse({ isAnonymous: isAnonymousCaller(auth) }));
  }

  /**
   * Enforce the transport rules of this revision BEFORE any handler runs.
   *
   * Header/body agreement is a security control, not a formality: an
   * intermediary may route on `Mcp-Method` / `Mcp-Name` while the server
   * executes on the body, so a disagreement must be refused rather than
   * resolved in favour of one side.
   */
  @Stage('validate')
  async validate() {
    const { request } = this.rawInput;
    const method = request.method.toUpperCase();

    // GET and DELETE were the session-era verbs (standalone SSE stream and
    // session termination). Both are gone; the spec prescribes 405.
    if (method === 'GET' || method === 'DELETE') {
      this.respond(
        mcpRefusal(new HttpMethodNotAllowedError(`HTTP ${method} is not supported by MCP protocol 2026-07-28`), {
          headers: { Allow: 'POST' },
        }),
      );
      return;
    }

    const body = (request.body ?? {}) as Record<string, unknown>;
    const scope = this.scope as unknown as Scope;

    const clientDeclaredRevision = declaresProtocol20260728({
      headers: request.headers as Record<string, unknown> | undefined,
      body,
    });

    // A remote app's tools and their schemas are known once it is loaded, which their first call does
    if (body['method'] === 'tools/call') await loadRemoteAppCapabilities(scope);

    // Strict only when the CLIENT declared this revision over HTTP. When the SERVER
    // defaulted to it (`transport.defaultProtocolVersion`, the Worker default),
    // the caller never agreed to mirror headers — holding it to SEP-2243 would
    // turn a previously-working call into a 400. stdio has no header layer at all.
    const personToolSchema = await this.findPersonToolSchema(scope, body);
    const strictHeaders = clientDeclaredRevision && !this.stdioOrigin;
    let isToolKnown = body['method'] !== 'tools/call';
    const result = validate20260728Request({
      headers: request.headers as Record<string, unknown> | undefined,
      body,
      lookupInputSchema: (method, name) => {
        const schema = this.findInputSchema(scope, method, name) ?? (method === 'tools/call' ? personToolSchema : null);
        isToolKnown ||= schema !== null;
        return schema;
      },
      strictHeaders,
    });

    const answerAsUnknown = !result.ok && result.tellsOfEntry ? await this.answerAsUnknown(body) : undefined;
    if (!result.ok && !answerAsUnknown) {
      this.log.info('validate: rejected', {
        code: result.error.code,
        message: errorMessageForLog(result.error.message),
      });
      this.respond(errorResponse(result.status, result.error, body['id']));
      return;
    }

    this.state.set('answerAsUnknown', answerAsUnknown);
    if (!isToolKnown) {
      const headers = request.headers as Record<string, unknown> | undefined;
      const params = (body['params'] ?? {}) as Record<string, unknown>;
      this.state.set(
        'lateHeaderCheck',
        (inputSchema) => validateParamHeaders(headers, params, inputSchema, strictHeaders)?.error,
      );
    }
    this.state.set('version', result.ok ? result.version : PROTOCOL_2026_07_28);
    this.state.set('clientDeclaredRevision', clientDeclaredRevision);
  }

  /** Set when the request arrived over stdio rather than HTTP. */
  private get stdioOrigin(): StdioRequestOrigin | undefined {
    return this.rawInput.request[ServerRequestTokens.stdio] as StdioRequestOrigin | undefined;
  }

  /**
   * Re-enter this request for work deferred past the flow.
   *
   * A streamed response is drained by the renderer after the flow has unwound,
   * so anything that runs there has lost the AsyncLocalStorage scope. Capturing
   * the request here and re-entering it keeps every context-dependent API
   * (`notify`, `progress`, `elicit`, provider resolution) behaving identically
   * whether the response was buffered or streamed.
   */
  private buildContextRunner(): (fn: () => Promise<void>) => Promise<void> {
    // Captured NOW, while the stage is still inside the request: inside the
    // generator it would be the request of whoever drains the response.
    const request = captureRequest();
    // The deferred work runs after this request's turn ended, so in a browser build without
    // AsyncContext it takes a turn of its own (a no-op on Node and Workers).
    return (fn) => request.start(fn);
  }

  /**
   * The input JSON Schema of the tool or event a request names, to validate `x-mcp-header` arguments: found as the flow
   * that answers finds it, so the validated request and the executed one mean the same entry.
   */
  private findInputSchema(scope: Scope, method: string, name: string): Record<string, unknown> | null {
    const entry = method === 'tools/call' ? lookupTool(scope, name) : scope.events?.findByName(name);
    return entry?.getInputJsonSchema() ?? null;
  }

  /**
   * What the caller of a request with a wrong `Mcp-Param-*` header is answered when no list shows it the tool or event:
   * the header error would tell that there is one, and of its argument. Undefined for a caller who may know.
   */
  private async answerAsUnknown(body: Record<string, unknown>): Promise<UnknownEntryAnswer | undefined> {
    const {
      name,
      arguments: sentArguments,
      _meta: requestMeta,
    } = body['params'] as {
      name: string;
      arguments?: Record<string, unknown> | null;
      _meta?: Record<string, unknown> | null;
    };
    const args = sentArguments ?? {};
    this.identifyClient(requestMeta);
    const ctx = { authInfo: this.callerAuthInfo(), surface: mcpRequestSurface(this.scope) };
    if (body['method'] === 'tools/call') {
      const refusal = await toolCallRefusal(this.scope as unknown as Scope, { name, args, requestMeta, ctx });
      return refusal && { refusal };
    }
    const platform = this.tryGetContext()?.platformType;
    return this.scope.events?.answerOfUnusableEvent({
      method: String(body['method']),
      name,
      arguments: args,
      ctx,
      platform,
    });
  }

  /** Record who sends the request; a client that sends no clientInfo still has the platform its capabilities declare. */
  private identifyClient(sentMeta: Record<string, unknown> | null | undefined): void {
    const meta = sentMeta ?? {};
    const clientInfo = toClientInfo(meta[MCP_20260728_META.clientInfo]);
    const clientCapabilities = (meta[MCP_20260728_META.clientCapabilities] ?? {}) as ClientCapabilities;
    const platformDetection = this.scope.metadata.transport?.platformDetection;
    this.tryGetContext()?.setClientInfo(
      clientInfo,
      resolvePlatformType(clientInfo, clientCapabilities, platformDetection),
    );
  }

  /**
   * The caller as the shared handlers get it. No session is presented: this revision has none, so the request has no
   * verified session (`extra.sessionId`), and anything kept across requests falls back to the authenticated caller. The
   * handlers still key per-request state (provider views, notifications) off an id: it names the request only (#629).
   */
  private callerAuthInfo() {
    const auth = this.rawInput.request[ServerRequestTokens.auth] as Authorization | undefined;
    const sessionId = auth?.session?.id ?? this.tryGetContext()?.sessionId;
    if (auth) return { ...authInfoFromAuthorization(auth), sessionId };
    // A stdio caller presents no credential, so the handlers get only the per-request id
    return this.stdioOrigin && { sessionId };
  }

  /**
   * The schema of the called tool when only the caller is listed it. The call itself answers a sign-in that failed, and
   * compares the headers when it finds the tool all the same.
   */
  private async findPersonToolSchema(
    scope: Scope,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> {
    const toolName = body['method'] === 'tools/call' ? (body['params'] as { name?: unknown } | undefined)?.name : null;
    if (typeof toolName !== 'string' || lookupTool(scope, toolName)) return null;
    const auth = this.rawInput.request[ServerRequestTokens.auth] as Authorization | undefined;
    const caller = auth && (authInfoFromAuthorization(auth) as Partial<AuthInfo>);
    const tool = await findPersonTool(scope, toolName, caller).catch(() => undefined);
    return tool?.getInputJsonSchema() ?? null;
  }

  @Stage('router')
  async router() {
    const body = (this.rawInput.request.body ?? {}) as Record<string, unknown>;
    const isNotification = body['id'] === undefined || body['id'] === null;

    if (isNotification) {
      this.state.set('requestType', 'notification');
      return;
    }

    if (body['method'] === 'events/stream' && this.scope.events?.performs('push')) {
      this.state.set('requestType', 'eventStream');
      return;
    }
    this.state.set('requestType', body['method'] === 'subscriptions/listen' ? 'subscriptions' : 'message');
  }

  /**
   * A JSON-RPC notification POST is acknowledged with `202 Accepted` and no
   * body. This revision defines no client→server notifications over HTTP
   * (cancellation is signalled by closing the stream), so nothing is dispatched.
   */
  @Stage('handleNotification', {
    filter: ({ state }) => state.required.requestType === 'notification',
  })
  async handleNotification() {
    this.respond({ kind: 'text', status: 202, body: '', contentType: 'text/plain; charset=utf-8' });
  }

  /**
   * `subscriptions/listen` owns its HTTP response for the life of the
   * subscription, so it is answered with an SSE stream rather than a buffered
   * result. The stream is an `AsyncIterable`, which the Node writer and the Web
   * response renderer both know how to drain — no runtime-specific branch here.
   */
  @Stage('handleSubscriptions', {
    filter: ({ state }) => state.required.requestType === 'subscriptions',
  })
  async handleSubscriptions() {
    const { request } = this.rawInput;
    const body = (request.body ?? {}) as Record<string, unknown>;

    // Validate BEFORE committing a response: once the SSE headers are out there
    // is no way to send a JSON-RPC error instead.
    const subscriptionId = requestIdSchema.safeParse(body['id']);
    if (!subscriptionId.success) {
      this.respond(
        errorResponse(400, { code: -32602, message: 'subscriptions/listen requires a string or number id' }, null),
      );
      return;
    }

    const parsedParams = safeParseInput(subscriptionParamsSchema, body['params'] ?? {});
    if (!parsedParams.success) {
      this.respond(
        errorResponse(
          400,
          {
            code: -32602,
            message: `Invalid subscriptions/listen params: ${parsedParams.error.issues[0]?.message ?? 'not an object'}`,
          },
          subscriptionId.data,
        ),
      );
      return;
    }
    const meta = (body['params'] as { _meta?: Record<string, unknown> } | undefined)?._meta;
    const declared = (meta?.[MCP_20260728_META.clientCapabilities] ?? {}) as Record<string, unknown>;
    if (parsedParams.data.notifications.taskIds && !clientSupportsTasks(declared)) {
      const error = tasksExtensionRequired(`Task notifications require the ${TASKS_EXTENSION_ID} extension`);
      this.respond(errorResponse(400, error, subscriptionId.data));
      return;
    }
    const auth = request[ServerRequestTokens.auth] as Authorization | undefined;
    const listenerAuthInfo = auth ? authInfoFromAuthorization(auth) : {};
    const listeningCaller = sessionCallerOf(listenerAuthInfo, this.scope.auth?.options);
    const listenerExpiresAt = listeningCaller.expiresAt;
    const mayRead = this.resourceReadCheck(listenerAuthInfo);
    const inThisRequest = captureRequest();
    const requested: SubscriptionFilter = {
      ...parsedParams.data.notifications,
      resourceSubscriptions: await this.readableUris(parsedParams.data.notifications.resourceSubscriptions, mayRead),
    };

    // The client ends a listen stream by disconnecting (HTTP) or by cancelling
    // the request (stdio); there is no unsubscribe RPC. Tie the registry
    // listeners' lifetime to whichever applies.
    const { signal, cancel } = this.watchClient();

    const listener = resolvePartitionKey('caller', buildPartitionContext(this.tryGetContext()));
    const refuse = () => {
      const failure = new QuotaExceededError('subscriptions/listen stream');
      this.respond(mcpRefusal(failure, { id: subscriptionId.data, logger: this.log }));
    };
    const stopCounting = countListenStream(this.scope, listener);
    if (!stopCounting) {
      refuse();
      return;
    }
    // A client that is gone holds no place while the lookups go on
    if (signal.aborted) stopCounting();
    else signal.addEventListener('abort', stopCounting, { once: true });
    const [channels, tasks] = await Promise.all([
      this.listenedChannels(meta),
      this.listenedTasks(parsedParams.data.notifications.taskIds, listenerAuthInfo),
    ]).catch((error: unknown) => {
      stopCounting();
      throw error;
    });

    const { acknowledged, stream, opened } = createSubscriptionStream({
      scope: this.scope as unknown as Scope,
      subscriptionId: subscriptionId.data,
      requested,
      channels,
      tasks,
      caller: listeningCaller,
      holder: listener,
      signal,
      // Not once its credentials expired; an update of a URI no resource names is checked as the URI it sits under
      mayReceiveUpdate: (uri, watchedUri) =>
        listenerMayReceive(
          () => hasExpiredCaller({ caller: listeningCaller }),
          () => inThisRequest.start(() => mayRead(this.scope.resources.findResourceForUri(uri) ? uri : watchedUri)),
        ),
      mayGoOn: entryPushCheck(this.scope.auth, { ...listenerAuthInfo }),
      keepAliveMs: streamHeartbeatMs(this.scope.metadata.transport),
      limits: this.streamLimits,
      endsAt: listenerExpiresAt === undefined ? undefined : listenerExpiresAt * 1000,
      onEnd: stopCounting,
    });
    if (!(await opened)) {
      cancel();
      refuse();
      return;
    }

    endWhenStalled(this.rawInput.response, this.streamLimits);
    this.log.info('handleSubscriptions: stream opened', {
      subscriptionId: body['id'],
      acknowledged: Object.keys(acknowledged),
    });

    this.respond({
      kind: 'sse',
      status: 200,
      stream,
      contentType: 'text/event-stream',
      disposition: 'inline',
      headers: {
        // Tell reverse proxies not to buffer, or a quiet subscription looks dead.
        'X-Accel-Buffering': 'no',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });
  }

  /** What a stream keeps for a client that does not read it. A stdio host reads one channel, which may rest. */
  private get streamLimits(): StreamLimits {
    const limits = streamLimitsOf(this.scope.metadata.transport);
    return this.stdioOrigin ? { ...limits, stallTimeoutMs: 0, minBytesPerSecond: 0 } : limits;
  }

  /** Tells when the client of a request that stays open goes away, or cancels it over stdio. */
  private watchClient(): RequestCancellation {
    const { request, response } = this.rawInput;
    const sentWebRequest = request[ServerRequestTokens.sentWebRequest] as Request | undefined;
    return watchRequestCancellation(response, this.stdioOrigin ?? sentWebRequest);
  }

  /** The tasks among `taskIds` that this caller may ask about with `tasks/get`. */
  private async listenedTasks(taskIds: string[] | undefined, authInfo: Record<string, unknown>) {
    const store = (this.scope as unknown as Scope).taskStore;
    if (!store || !taskIds?.length) return undefined;
    const principal = this.stdioOrigin?.principal ?? resolveTaskPrincipal(authInfo, this.state.required.isAnonymous);
    const ownership = resolveTaskOwner(principal, this.scope.metadata.info.name);
    if (!ownership.ok) return undefined;
    return { owner: ownership.owner, records: await ownTasks(store, ownership.owner, taskIds) };
  }

  /**
   * `events/stream` (MCP Events) owns its HTTP response like `subscriptions/listen`: the `events:stream` flow checks
   * the request and opens the stream, which is then sent as SSE until the client disconnects or the server ends it.
   */
  @Stage('handleEventStream', {
    filter: ({ state }) => state.required.requestType === 'eventStream',
  })
  async handleEventStream() {
    const { request } = this.rawInput;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const requestId = requestIdSchema.safeParse(body['id']);
    if (!requestId.success) {
      this.respond(errorResponse(400, { code: -32602, message: 'events/stream requires a string or number id' }, null));
      return;
    }
    const streamRequest = StreamEventsRequestSchema.safeParse({ method: 'events/stream', params: body['params'] });
    if (!streamRequest.success) {
      const problem = streamRequest.error.issues[0]?.message ?? 'not an object';
      const error = { code: -32602, message: `Invalid events/stream params: ${problem}` };
      this.respond(errorResponse(400, error, requestId.data));
      return;
    }

    this.identifyClient((body['params'] as { _meta?: Record<string, unknown> | null } | undefined)?._meta);
    const authInfo = (request[ServerRequestTokens.auth] && this.callerAuthInfo()) || {};
    const { signal } = this.watchClient();

    let opened;
    const { answerAsUnknown } = this.state;
    try {
      if (answerAsUnknown) throw answerAsUnknown.refusal;
      opened = await this.scope.runFlowForOutput('events:stream', {
        request: streamRequest.data,
        ctx: { authInfo, surface: mcpRequestSurface(this.scope) },
        requestId: requestId.data,
        signal,
      });
    } catch (failure) {
      const mapped = toJsonRpcError(failure, 'events/stream', this.scope.logger);
      this.respond(errorResponse(mapped.status, mapped.error, requestId.data));
      return;
    }

    this.log.info('handleEventStream: stream opened', { subscriptionId: requestId.data });
    endWhenStalled(this.rawInput.response, this.streamLimits);
    this.respond({
      kind: 'sse',
      status: 200,
      stream: endedWhenUnread(eventStreamFrames(opened.stream, requestId.data), this.streamLimits, {
        hasExpired: () => opened.stream.hasExpired,
      }),
      contentType: 'text/event-stream',
      disposition: 'inline',
      headers: {
        'X-Accel-Buffering': 'no',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });
  }

  /**
   * Whether the caller of this request may subscribe to `uri`: the `resources:subscribe` flow's checks (availability,
   * `enabled`, authorities), as `resources/read` would run them. Call it in this request.
   */
  private resourceReadCheck(authInfo: object): (uri: string) => Promise<boolean> {
    const ctx = { authInfo, surface: mcpRequestSurface(this.scope) };
    return (uri) => {
      const request = { method: 'resources/subscribe' as const, params: { uri } };
      return this.scope.runFlow('resources:subscribe', { request, ctx }).then(
        () => true,
        () => false,
      );
    };
  }

  /** The requested resource subscriptions the caller may read; a refused one is left out of the acknowledgement. */
  private async readableUris(
    uris: string[] | undefined,
    mayRead: (uri: string) => Promise<boolean>,
  ): Promise<string[] | undefined> {
    if (!uris) return undefined;
    const unique = new Set(uris);
    const readable = new Set<string>();
    await runEach(unique, async (uri) => {
      if (await mayRead(uri)) readable.add(uri);
    });
    return [...unique].filter((uri) => readable.has(uri));
  }

  /**
   * The channels a `subscriptions/listen` stream carries: none unless the request's client capabilities
   * include `experimental['claude/channel']`, then those the hookable `channels:list` flow returns, as a
   * session that initializes with that capability is subscribed to.
   */
  private async listenedChannels(meta: Record<string, unknown> | undefined): Promise<string[]> {
    const capabilities = meta?.[MCP_20260728_META.clientCapabilities] as ClientCapabilities | undefined;
    if (!supportsChannels(capabilities) || !this.scope.channels) return [];
    const listed = await this.scope.runFlowForOutput('channels:list', {});
    return listed.channels.map((channel) => channel.name);
  }

  @Stage('handleMessage', {
    filter: ({ state }) => state.required.requestType === 'message',
  })
  async handleMessage() {
    const { request } = this.rawInput;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const params = (body['params'] as Record<string, unknown> | undefined) ?? {};
    const meta = (params['_meta'] as Record<string, unknown> | undefined) ?? {};
    const auth = request[ServerRequestTokens.auth] as Authorization | undefined;
    const stdio = this.stdioOrigin;

    const clientCapabilities =
      (meta[MCP_20260728_META.clientCapabilities] as Record<string, unknown> | undefined) ?? {};

    // `logging/setLevel` is gone: the client opts into log messages per request,
    // and a request that omits `logLevel` MUST receive none. Progress is opted
    // into the same way, via `progressToken`.
    const logLevel =
      typeof meta[MCP_20260728_META.logLevel] === 'string'
        ? (meta[MCP_20260728_META.logLevel] as LoggingLevel)
        : undefined;
    // Only a string or number is a usable progress token. An object or array
    // from a hostile client must not activate the sink, nor be echoed back
    // inside every progress notification.
    const rawProgressToken = meta['progressToken'];
    const progressToken =
      typeof rawProgressToken === 'string' || typeof rawProgressToken === 'number' ? rawProgressToken : undefined;
    // When the client opted into request-scoped notifications AND accepts SSE
    // (always, over stdio's one shared channel), the response becomes a stream so
    // log/progress frames can arrive while the work is still running. Otherwise
    // the answer is a single JSON object — both framings are required to be
    // supported by the client.
    const streams = stdio !== undefined || acceptsEventStream(request.headers as Record<string, unknown> | undefined);
    const cancellation = this.watchClient();
    // A client that does not read its stream ends its request, as one that left does
    const endUnread = () => {
      this.log.info('handleMessage: the client does not read its stream; the request ends');
      cancellation.cancel();
      (this.rawInput.response as { destroy?: () => void } | undefined)?.destroy?.();
    };
    const sink = new RequestNotificationSink(logLevel, progressToken, {
      limits: this.streamLimits,
      onUnread: endUnread,
    });
    // An answer that is no stream carries no notification, so none is kept for it
    if (!streams) sink.close();

    this.identifyClient(meta);

    const dispatchOptions = {
      scope: this.scope as unknown as Scope,
      body,
      clientCapabilities,
      frontmcpContext: this.tryGetContext(),
      authInfo: this.callerAuthInfo(),
      isAnonymous: this.state.required.isAnonymous,
      transportPrincipal: stdio?.principal,
      viaStdio: stdio !== undefined,
      signal: cancellation.signal,
      clientDeclaredRevision: this.state.clientDeclaredRevision !== false,
      // The instructions `initialize` sends: the server's, the channel hint and the skill catalog, for this caller
      composeInstructions: (caller?: { authInfo?: unknown }, clientName?: string) =>
        composeCallerInstructions(this.scope, {
          ctx: caller,
          clientName: clientName ?? this.tryGetContext()?.clientInfo?.name,
          skillUriHints: true,
        }),
      notificationSink: sink,
      traceContext: extractTraceContext(meta),
      answerAsUnknown: this.state.answerAsUnknown,
      lateHeaderCheck: this.state.lateHeaderCheck,
    } satisfies Parameters<typeof dispatch20260728>[0];

    if (sink.active && streams) {
      const runInContext = this.buildContextRunner();
      const frames = streamMessageResponse(dispatchOptions, sink, body['id'], (dispatch) =>
        runInContext(dispatch).finally(cancellation.answered),
      );
      endWhenStalled(this.rawInput.response, this.streamLimits);
      this.respond({
        kind: 'sse',
        status: 200,
        stream: endedWhenUnread(
          cancellation.watch(withKeepAlive(frames, stdio ? 0 : streamHeartbeatMs(this.scope.metadata.transport))),
          this.streamLimits,
          { progress: (bytes) => sink.noteProgress(bytes), unread: endUnread },
        ),
        contentType: 'text/event-stream',
        disposition: 'inline',
        headers: {
          'X-Accel-Buffering': 'no',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        },
      });
      return;
    }

    const outcome = await dispatch20260728(dispatchOptions).finally(cancellation.answered);
    sink.close();

    if (outcome.kind === 'error') {
      this.respond(errorResponse(outcome.status, outcome.error, body['id']));
      return;
    }

    this.respond(
      httpRespond.json(
        {
          jsonrpc: '2.0',
          id: body['id'] ?? null,
          result: outcome.result,
        },
        { status: 200 },
      ),
    );
  }

  @Stage('cleanup')
  async cleanup() {
    // Nothing to release: this revision holds no per-request session state.
    // The stage exists so plugins have a symmetric hook point with the other
    // transport flows.
  }
}

/** Re-exported so the router stage of `http:request` can classify without importing the module. */
export { isProtocol20260728Request, MCP_HEADERS, readHeader };

function toClientInfo(value: unknown): ClientInfo | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { name, version } = value as Record<string, unknown>;
  return typeof name === 'string' && typeof version === 'string' ? { name, version } : undefined;
}
