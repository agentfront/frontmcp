/**
 * MCP-over-web-standard-transport adapter used by the `handleWebFetch` execute
 * stage of the `http:request` flow (V8 isolates / Cloudflare Workers).
 *
 * Two modes, both speaking the SAME `WebStandardStreamableHTTPServerTransport`:
 *
 * - **Stateless** ({@link runWebStandardMcp} with no `persistent`): a fresh
 *   `McpServer` + transport per request (`sessionIdGenerator: undefined`). The
 *   default serverless model.
 * - **Stateful** (a Durable Object passes `persistent`): one persistent
 *   `McpServer` + session-bound transport built once via {@link
 *   buildPersistentWebStandardMcp} and reused across the session's requests, so
 *   the standalone GET notification stream stays open and a `tools/call`'s
 *   notifications reach it. The DO owns the lifecycle — no per-request teardown.
 *
 * Auth / quota / router / audit / metrics + hooks have already run in the flow
 * around this call; this only translates the MCP request↔response.
 */
import { WebStandardStreamableHTTPServerTransport, type AuthInfo, type McpServer } from '@frontmcp/protocol';
import { randomUUID } from '@frontmcp/utils';

import { HttpMethodNotAllowedError } from '../errors';
import { sessionCallerOf } from '../notification/notification.service';
import { askingOnItsStream, endingQuestionsOnOpenStream } from '../notification/request-connection';
import { type Scope } from '../scope/scope.instance';
import { composeCallerInstructions } from '../skill/skill-instructions.helper';
import { mcpTransportBodyLimit } from './body-limit';
import { buildScopedServerOptions, type ScopedServerOptions } from './build-scoped-server-options';
import { elicitTransportOf } from './elicit-transport';
import { mcpRefusal } from './mcp-refusal';
import { createMcpServer } from './mcp-server.factory';
import { type PersistentSessionOwnerStore } from './persistent-session-owner';
import { type PersistentSession, type PersistentSessionStateStore } from './persistent-session-state';
import { streamHeartbeatMs } from './stream-keep-alive';
import { streamLimitsOf, withinStreamLimits } from './stream-limits';

const STATELESS_METHODS = ['POST', 'DELETE'];

/** A persistent MCP server + transport bound to one session (Durable Object). */
export interface WebStandardMcpPair {
  mcpServer: { close(): Promise<void> };
  transport: {
    handleRequest(request: Request, options?: { authInfo?: AuthInfo }): Promise<Response>;
    onclose?: () => void;
  };
  /** The session a persistent pair serves: the caller of its latest request is kept under it. */
  sessionId?: string;
  /** Where a persistent session keeps its owner across instances (a Durable Object's storage). */
  owner?: PersistentSessionOwnerStore;
  /** Whether a persistent pair's session still answers, and how it goes on in a new instance. */
  session?: PersistentSession;
  /**
   * Set when another host holds the session: hands it a request the flow here admitted and counted, and resolves with
   * its answer. That host checks whose session it is, and serves every protocol revision.
   */
  forward?(request: Request): Promise<Response>;
}

export interface RunWebStandardMcpOptions {
  /** Capability/server options for the `McpServer` (from `buildScopedServerOptions`). */
  serverOptions: ScopedServerOptions;
  /** Verified auth info to expose to handlers (derived from the flow's session:verify result). */
  authInfo?: Partial<AuthInfo>;
  /** Allow SSE streaming responses on POST when the client accepts `text/event-stream` (stateless mode). */
  sse: boolean;
  /** Worker `ExecutionContext` so an SSE body can keep the isolate alive past `fetch` (stateless mode). */
  ctx?: { waitUntil?(promise: Promise<unknown>): void };
  /**
   * A persistent, session-bound server+transport (Durable Object / stateful
   * sessions). When provided, the request is handled on it and no fresh server
   * is created or torn down — the DO owns its lifecycle.
   */
  persistent?: WebStandardMcpPair;
}

/** Wire scope handlers onto a fresh `McpServer` + transport and connect them. */
async function wireServer(
  scope: Scope,
  serverOptions: ScopedServerOptions,
  sessionId: string,
  sessionIdGenerator: (() => string) | undefined,
  enableJsonResponse: boolean,
): Promise<WebStandardMcpPair> {
  const { createMcpHandlers, registerMcpHandler } = await import('./mcp-handlers/index.js');

  const mcpServer = createMcpServer(scope.metadata.info, serverOptions);
  // Only a session has a client that answers a question: a server built for one request never sees the answer
  const elicitTransport = sessionIdGenerator && elicitTransportOf(scope, mcpServer, { sessionId, type: 'http' });
  const composeInstructions = (caller?: { authInfo?: unknown }, clientName?: string) =>
    composeCallerInstructions(scope, { ctx: caller, clientName, skillUriHints: true });
  for (const handler of createMcpHandlers({ scope, serverOptions, composeInstructions })) {
    const originalHandler = handler.handler;
    const wrappedHandler = async (req: unknown, ctx: Record<string, unknown>): Promise<unknown> => {
      // Per-request auth comes from the transport's `handleRequest({ authInfo })`
      // (the flow's verified authorization). Carry the session id alongside it.
      const existingAuthInfo = (ctx?.['authInfo'] as Record<string, unknown> | undefined) ?? {};
      const enrichedCtx = {
        ...ctx,
        authInfo: { ...existingAuthInfo, sessionId, ...(elicitTransport && { transport: elicitTransport }) },
      };
      return originalHandler(req as never, enrichedCtx as never);
    };
    registerMcpHandler(mcpServer, handler.requestSchema, askingOnItsStream(mcpServer, wrappedHandler));
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator,
    enableJsonResponse,
    maxRequestBodySize: mcpTransportBodyLimit(scope.metadata.http?.bodyLimit),
    keepAliveMs: streamHeartbeatMs(scope.metadata.transport),
  });
  await mcpServer.connect(endingQuestionsOnOpenStream(transport));
  return { mcpServer, transport } as unknown as WebStandardMcpPair;
}

/**
 * Build a persistent, session-bound MCP server + transport for a Durable Object.
 * Stateful (`sessionIdGenerator: () => sessionId`) and streaming-capable
 * (`enableJsonResponse: false`) so the standalone GET notification stream and
 * server-initiated notifications work. Call once per session; the DO keeps it
 * alive and passes it back via `RunWebStandardMcpOptions.persistent`. With
 * `state`, the session outlives the DO's memory; the scope then serves it alone.
 */
export async function buildPersistentWebStandardMcp(
  scope: Scope,
  options: { sessionId: string; owner?: PersistentSessionOwnerStore; state?: PersistentSessionStateStore },
): Promise<WebStandardMcpPair> {
  const { sessionId } = options;
  const serverOptions = buildScopedServerOptions(scope);
  const pair = await wireServer(scope, serverOptions, sessionId, () => sessionId, false);
  // Registered like a Node session, so broadcasts and session notifications reach its standalone GET stream.
  const mcpServer = pair.mcpServer as unknown as McpServer;
  scope.notifications.registerServer(sessionId, mcpServer);
  const previousOnClose = mcpServer.onclose;
  mcpServer.onclose = () => {
    scope.notifications.unregisterServer(sessionId, mcpServer);
    previousOnClose?.();
  };
  const { transport } = pair;
  const { keepPersistentSession } = await import('./persistent-session-state.js');
  const session = await keepPersistentSession(scope, { sessionId, mcpServer, transport, store: options.state });
  return { ...pair, sessionId, session, ...(options.owner && { owner: options.owner }) };
}

export async function runWebStandardMcp(
  scope: Scope,
  request: Request,
  options: RunWebStandardMcpOptions,
): Promise<Response> {
  // Stateful mode — handle on the Durable Object's persistent transport. No
  // build, no teardown: the DO owns the server's lifecycle.
  if (options.persistent) {
    const { sessionId, session, transport } = options.persistent;
    // As for a Node session: what the server sends on its own is checked against the caller of the latest request
    if (sessionId !== undefined) {
      scope.notifications.setCaller(sessionId, sessionCallerOf(options.authInfo ?? {}, scope.auth?.options));
    }
    const isDelete = request.method === 'DELETE';
    // The transport closed with the first DELETE, so one that is sent again only deletes the session
    const response =
      isDelete && session?.isGone()
        ? new Response(null, { status: 200 })
        : await transport.handleRequest(request, { authInfo: options.authInfo as AuthInfo | undefined });
    if (isDelete && response.ok) await session?.end();
    return isEventStream(response) ? new Response(unreadWithinLimits(scope, response.body), response) : response;
  }

  // A server built for one request can never write to a standalone GET stream, so it offers none, as the spec allows.
  if (!STATELESS_METHODS.includes(request.method)) return methodNotAllowed();

  // Stateless mode — fresh server + transport for this one request.
  const sessionId = `web:${randomUUID()}`;
  // A POST may stream SSE when allowed AND the client accepts text/event-stream. Otherwise it is buffered JSON.
  const accept = request.headers.get('accept') ?? '';
  const wantsStream = options.sse && accept.includes('text/event-stream');

  const { mcpServer, transport } = await wireServer(scope, options.serverOptions, sessionId, undefined, !wantsStream);
  const response = await transport.handleRequest(request, {
    authInfo: options.authInfo as AuthInfo | undefined,
  });

  if (!isEventStream(response)) {
    void mcpServer.close().catch(() => undefined);
    return response;
  }

  // The transport ends the stream after the last reply but never closes, so the server is released when the body ends.
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const teardown = unreadWithinLimits(scope, response.body)
    .pipeTo(writable)
    .catch(() => undefined)
    .then(() => mcpServer.close().catch(() => undefined));
  options.ctx?.waitUntil?.(teardown);
  return new Response(readable, response);
}

/** Whether `response` is a server-sent stream. */
function isEventStream(response: Response): response is Response & { body: ReadableStream<Uint8Array> } {
  return response.body !== null && !!response.headers.get('content-type')?.includes('text/event-stream');
}

/** `body`, ended once more waits for its reader than `transport.sse` lets a stream of this server keep. */
function unreadWithinLimits(scope: Scope, body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  return withinStreamLimits(body, streamLimitsOf(scope.metadata.transport));
}

function methodNotAllowed(): Response {
  const refusal = mcpRefusal(new HttpMethodNotAllowedError(), { headers: { allow: STATELESS_METHODS.join(', ') } });
  return Response.json(refusal.body, { status: refusal.status, headers: refusal.headers });
}
