/**
 * Cloudflare **Durable Object** session host for stateful MCP on Workers.
 *
 * The stateless web path can't support the Streamable HTTP standalone GET
 * notification stream: each request gets a fresh isolate/transport, so a
 * `tools/call`'s notifications have no path back to the client's open GET
 * stream. A Durable Object fixes this — one instance per `Mcp-Session-Id` holds
 * a **persistent** `McpServer` + session-bound transport, so the GET stream
 * stays open across requests and notifications reach it.
 *
 * It runs the SAME `http:request` flow as the stateless path (auth, quota,
 * router, audit, metrics + hooks) — only the transport persists. The worker
 * routes a request to its session DO; the DO runs the flow with its persistent
 * transport threaded in. Cloudflare evicts an idle DO; the session goes on in the
 * next instance, from what {@link SessionStorage} kept.
 */
import {
  buildPersistentWebStandardMcp,
  createDeferredServerBuild,
  forwardToHostedSession,
  isHostedSessionId,
  openHostedSession,
  runHttpRequestFlowWeb,
  SessionMessageReader,
  startupFailureResponse,
  type WebFetchSessionRouter,
  type WebStandardMcpPair,
} from '@frontmcp/sdk';
import { randomUUID } from '@frontmcp/utils';

import { SESSION_MESSAGES_HEADER } from './session-messages';
import { SessionStorage, type DurableObjectStorageLike } from './session-storage';
import { logStartFailure } from './start-failure';

/** The FrontMCP scope type, derived to avoid widening the SDK's public surface. */
type Scope = Parameters<typeof runHttpRequestFlowWeb>[0];

/** Minimal structural view of a Cloudflare `DurableObjectNamespace`. */
export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

/** Header the worker stamps so the DO binds its transport to the routed session id. */
const SESSION_ID_HEADER = 'x-frontmcp-session-id';

/** Header the worker stamps on the request that opens a session. */
const SESSION_OPENED_HEADER = 'x-frontmcp-session-opened';

/** Header the worker stamps on every request it hands on: its own flow verified the caller and counted the request. */
const SESSION_ADMITTED_HEADER = 'x-frontmcp-session-admitted';

/** The Durable Objects of the sessions; undefined when `env` has none under this name, and no session is kept. */
export function sessionObjectsIn(env: unknown, bindingName: string): DurableObjectNamespaceLike | undefined {
  const objects = (env as Record<string, unknown> | undefined)?.[bindingName] as DurableObjectNamespaceLike | undefined;
  return typeof objects?.idFromName === 'function' && typeof objects.get === 'function' ? objects : undefined;
}

/** What a Worker says when it starts with `sessions` and no Durable Object bound for them; undefined when all is well. */
export function warningWithoutSessionObjects(env: unknown, bindingName: string | undefined): string | undefined {
  if (!bindingName || sessionObjectsIn(env, bindingName)) return undefined;
  return (
    `\`sessions\` is set, and the Worker has no Durable Object bound as "${bindingName}": it serves every request ` +
    'without a session. Bind the exported session class under this name in wrangler.toml, or name its binding in ' +
    '`sessions.binding`.'
  );
}

/**
 * Build the {@link WebFetchSessionRouter} that forwards an MCP request to its
 * per-session Durable Object — addressed by `Mcp-Session-Id`, once the Worker's own
 * `http:request` flow verified the caller and counted the request in `throttle.global`,
 * so the limit is the caller's over all its sessions. An object starts for an
 * `initialize` alone, under a fresh id. Returns `undefined` (→ stateless fallback) when the
 * DO binding isn't present or for CORS preflight (handled by the adapter).
 */
export function createEdgeSessionRouter(bindingName: string): WebFetchSessionRouter {
  return async (request, env) => {
    const ns = sessionObjectsIn(env, bindingName);
    if (!ns) return undefined;
    if (request.method.toUpperCase() === 'OPTIONS') return undefined;

    // `idFromName(sessionId)` is deterministic, so every request for a session
    // reaches the same DO instance.
    const forward = (routed: Request, sessionId: string, opensSession: boolean): Promise<Response> => {
      const headers = new Headers(routed.headers);
      headers.set(SESSION_ID_HEADER, sessionId);
      headers.set(SESSION_OPENED_HEADER, String(opensSession));
      headers.set(SESSION_ADMITTED_HEADER, 'true');
      headers.delete(SESSION_MESSAGES_HEADER);
      return ns.get(ns.idFromName(sessionId)).fetch(new Request(routed, { headers }));
    };
    const sessionId = request.headers.get('mcp-session-id');
    return sessionId && isHostedSessionId(sessionId)
      ? forwardToHostedSession((admitted) => forward(admitted, sessionId, false))
      : openHostedSession((opening, newId) => forward(opening, newId, true));
  };
}

/** `body` as it is, and `onEnd` called once when it ends or fails, or its client is gone. */
function endingWith(body: ReadableStream<Uint8Array>, onEnd: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read().catch((error: unknown) => {
        onEnd();
        throw error;
      });
      if (!done) return controller.enqueue(value);
      onEnd();
      controller.close();
    },
    cancel(reason) {
      onEnd();
      return reader.cancel(reason);
    },
  });
}

/** Have the client told on its open stream what changes in other places, for as long as the stream is open. */
async function followingChanges(scope: Scope, sessionId: string, stream: Response): Promise<Response> {
  const changes = stream.ok && stream.body ? scope.notifications.followChanges(sessionId) : undefined;
  if (!changes || !stream.body) return stream;
  await changes.connected;
  return new Response(endingWith(stream.body, changes.stop), stream);
}

/** Log a failed session build once per attempt: the request it refuses carries only a code. */
function logSessionStartFailure(error: unknown): void {
  logStartFailure(
    '[frontmcp/edge] The session Durable Object failed to start; requests are refused until a retry succeeds.',
    error,
  );
}

/**
 * Build the Durable Object class for stateful MCP sessions. `buildScope(env)`
 * builds the FrontMCP scope inside the DO's isolate; `bridgeEnv(env)` mirrors the
 * Worker `env` into `process.env` (so `session:verify` sees `MCP_SESSION_SECRET`,
 * etc.). Each instance lazily builds its scope + a persistent transport once,
 * then handles every request for its session on them. Its alarm ends a session
 * that is no longer used.
 */
export function createEdgeSessionDurableObject(
  buildScope: (env: unknown) => Promise<Scope>,
  bridgeEnv: (env: unknown) => void,
): new (state: unknown, env: unknown) => { fetch(request: Request): Promise<Response>; alarm(): Promise<void> } {
  // The declared return type keeps the `#private` fields out of the emitted declaration (TS4094).
  return class FrontMcpSessionDurableObject {
    // Built once per instance and shared by concurrent first requests. A failed build is kept and
    // refuses requests until its retry delay passes (1 s, doubling up to 60 s), then the next
    // request tries again, so one transient init error doesn't brick this instance.
    readonly #scope = createDeferredServerBuild((env: unknown) => buildScope(env), {
      onFailure: logSessionStartFailure,
    });
    readonly #pair = createDeferredServerBuild(
      (opening: { scope: Scope; sessionId: string; opensSession: boolean }) => this.#buildPair(opening),
      { onFailure: logSessionStartFailure },
    );
    readonly #doEnv: unknown;
    readonly #storage: SessionStorage | undefined;
    #servedPair: WebStandardMcpPair | undefined;
    #messageReader: SessionMessageReader | undefined;

    constructor(state: unknown, env: unknown) {
      this.#doEnv = env;
      const storage = (state as { storage?: Partial<DurableObjectStorageLike> } | undefined)?.storage;
      this.#storage =
        storage && typeof storage.get === 'function' && typeof storage.put === 'function'
          ? new SessionStorage(storage as DurableObjectStorageLike)
          : undefined;
    }

    /**
     * The session's persistent server + transport, built once (concurrent first requests share it).
     * Its owner and state are loaded from storage first. The `http:request` flow decides who the owner
     * is, and the SDK restores the state for the owner alone; the storage only remembers.
     */
    async #buildPair(opening: { scope: Scope; sessionId: string; opensSession: boolean }): Promise<WebStandardMcpPair> {
      const { scope, sessionId, opensSession } = opening;
      const kept = await this.#storage?.load(opensSession);
      this.#servedPair = await buildPersistentWebStandardMcp(scope, { sessionId, ...kept });
      return this.#servedPair;
    }

    /** The Durable Object alarm: ends the session when it is no longer used. */
    async alarm(): Promise<void> {
      const session = this.#servedPair?.session;
      if (!(await this.#storage?.isOver(session?.hasOpenStreams() === true))) return;
      // An instance that started for the alarm has no server, and so no provider with an `onSessionEnd()`
      await (session ? session.end() : this.#storage?.forget());
    }

    /** Writes a run's messages for the client on the stream it has open. Without one there is nobody to tell. */
    async #takeMessages(batch: string): Promise<Response> {
      const { session, sessionId } = this.#servedPair ?? {};
      if (sessionId !== undefined && session?.hasOpenStreams()) {
        const { notifications, logger } = await this.#scope.get(this.#doEnv);
        this.#messageReader ??= new SessionMessageReader(sessionId, logger);
        notifications.writeSessionMessages(sessionId, this.#messageReader.read(batch));
      }
      return new Response(null, { status: 204 });
    }

    async fetch(request: Request): Promise<Response> {
      bridgeEnv(this.#doEnv);
      if (request.headers.has(SESSION_MESSAGES_HEADER)) return this.#takeMessages(await request.text());
      const sessionId = request.headers.get(SESSION_ID_HEADER) ?? request.headers.get('mcp-session-id') ?? randomUUID();
      const opensSession = request.headers.get(SESSION_OPENED_HEADER) === 'true';

      // Build the scope, then the session's persistent server + transport, once; reuse them for
      // every subsequent request so the GET notification stream survives. A failed build is
      // answered, never thrown to the platform: a configuration fault as 500
      // `server_misconfigured`, anything else as 503 `server_unavailable` with `Retry-After`.
      let scope: Scope;
      let pair: WebStandardMcpPair;
      try {
        scope = await this.#scope.get(this.#doEnv);
        pair = await this.#pair.get({ scope, sessionId, opensSession });
      } catch (error) {
        return startupFailureResponse(error, Math.max(this.#scope.retryAfterSeconds(), this.#pair.retryAfterSeconds()));
      }

      // #536 — the DO's own bindings reach tools through the same request token
      // the stateless path uses.
      const response = await runHttpRequestFlowWeb(scope, request, {
        env: this.#doEnv,
        persistent: pair,
        isAdmitted: request.headers.get(SESSION_ADMITTED_HEADER) === 'true',
        isCounted: opensSession,
      });
      if (response) return request.method === 'GET' ? followingChanges(scope, sessionId, response) : response;
      return new Response(JSON.stringify({ error: 'Not Found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
  };
}
