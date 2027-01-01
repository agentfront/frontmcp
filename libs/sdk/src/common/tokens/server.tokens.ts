import { type Authorization, type RawMetadataShape } from '../types';
import { type AIPlatformType } from '../types/auth/session.types';
import { type HttpRequestIntent } from '../utils';
import { tokenFactory } from './base.tokens';

/** Where a request that arrived over stdio (or the dev bridge's IPC channel) came from. */
export interface StdioRequestOrigin {
  /** Names the connection: only the process that spawned the server can reach it, so it identifies the caller. */
  principal: string;
  /** Aborts when the client cancels the request with `notifications/cancelled`, or the connection closes. */
  signal: AbortSignal;
}

interface ServerRequestTokenValue {
  intent: HttpRequestIntent;
  auth: Authorization;
  sessionId: string;
  /** Set when a terminated session is being re-initialized (unmarked from terminated set). */
  reinitialize: boolean;
  /**
   * The native Web `Request` carried alongside the normalized `ServerRequest`
   * when the `http:request` flow runs on a V8-isolate (Cloudflare Worker) via
   * the web-fetch adapter. Present ONLY in web mode — its presence is also the
   * signal the `handleWebFetch` execute stage filters on. The flow's MCP
   * execute stage hands it to `WebStandardStreamableHTTPServerTransport`, which
   * consumes the request body itself (so it must be a fresh, unread Request).
   */
  webRequest: Request | undefined;
  /** The Web `Request` as the runtime handed it over: its `signal` aborts when the client closes it. Web mode only. */
  sentWebRequest: Request | undefined;
  /**
   * The Worker `ExecutionContext` (`{ waitUntil }`) for the current fetch, used
   * to keep the isolate alive past `fetch` while an SSE response body streams.
   * Web mode only.
   */
  webCtx: { waitUntil?(promise: Promise<unknown>): void } | undefined;
  /**
   * The Worker's bindings object — the second argument to `fetch`, carrying KV
   * namespaces, D1 databases, R2 buckets, Durable Object namespaces and the
   * `[vars]`/secrets. String values are also mirrored into `process.env` by the
   * generated entry, but non-string bindings are only reachable here (#536).
   * Web mode only; `undefined` on the Node/Express path.
   */
  webEnv: unknown;
  /**
   * A persistent, session-bound MCP server + transport carried by a Durable
   * Object (stateful sessions). When present, the `handleWebFetch` stage handles
   * the request on THIS transport instead of creating a fresh per-request one —
   * so the standalone GET notification stream stays open across requests and a
   * `tools/call`'s notifications reach it. The DO owns the lifecycle (no
   * per-request teardown). Absent in the stateless web path.
   */
  webTransport:
    | {
        mcpServer: unknown;
        transport: { handleRequest(request: Request, options?: { authInfo?: unknown }): Promise<Response> };
        forward?(request: Request): Promise<Response>;
      }
    | undefined;
  /**
   * Set on a request that the host it arrived at admitted and handed on, as a Worker does to the Durable Object of a
   * session. That host claimed its DPoP proof and counted it in `throttle.global`, so the proof is claimed and the
   * request counted here apart from there: both may keep these in one store.
   */
  admitted: boolean | undefined;
  /** Set on an admitted request that `throttle.global` does not count here again: the one that opens a session. */
  counted: boolean | undefined;
  /**
   * Machine ID of the instance that relayed this request to the instance owning its MCP
   * session (distributed deployments). Set only on a relayed request; such a request is
   * served where it arrived and never relayed again.
   */
  relayedFrom: string | undefined;
  /** Set on an MCP 2026-07-28 request that arrived over stdio: no header rules apply, and notifications stream. */
  stdio: StdioRequestOrigin | undefined;
  /** The platform and skills-only mode a stateless request asked for, as its flow chose them. */
  requestMode: StatelessRequestMode | undefined;
}

export interface StatelessRequestMode {
  platformType?: AIPlatformType;
  skillsOnlyMode?: true;
}

export const ServerRequestTokens = {
  type: tokenFactory.type('serverRequest'),
  intent: tokenFactory.meta('intent'),
  auth: tokenFactory.meta('auth'),
  sessionId: tokenFactory.meta('sessionId'),
  reinitialize: tokenFactory.meta('reinitialize'),
  webRequest: tokenFactory.meta('webRequest'),
  sentWebRequest: tokenFactory.meta('sentWebRequest'),
  webCtx: tokenFactory.meta('webCtx'),
  webEnv: tokenFactory.meta('webEnv'),
  webTransport: tokenFactory.meta('webTransport'),
  admitted: tokenFactory.meta('admitted'),
  counted: tokenFactory.meta('counted'),
  relayedFrom: tokenFactory.meta('relayedFrom'),
  stdio: tokenFactory.meta('stdio'),
  requestMode: tokenFactory.meta('requestMode'),
} satisfies RawMetadataShape<ServerRequestTokenValue>;
