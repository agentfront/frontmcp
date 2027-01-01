/**
 * FrontMcpContextStorage - AsyncLocalStorage wrapper for unified context
 *
 * Provides concurrent-safe context propagation using Node.js AsyncLocalStorage.
 * Access through DI only - never use static imports to access the storage directly.
 *
 * @example
 * ```typescript
 * // In a flow or middleware
 * const storage = this.get(FrontMcpContextStorage);
 * await storage.runFromHeaders(request.headers, {
 *   sessionId: sessionId,
 *   scopeId: scope.id,
 * }, async () => {
 *   // All code here can access the context via DI
 *   const ctx = this.get(FRONTMCP_CONTEXT);
 * });
 * ```
 */

import { type AuthInfo } from '@frontmcp/protocol';
import { createRequestStore, randomUUID, runOutsideRequest } from '@frontmcp/utils';

import { Provider } from '../common/decorators';
import { type ScopeEntry } from '../common/entries/scope.entry';
import type { ServerRequest } from '../common/interfaces';
import { ProviderScope } from '../common/metadata';
import { ServerRequestTokens } from '../common/tokens';
import { getRequestBaseUrl } from '../common/utils/path.utils';
import { RequestContextNotAvailableError } from '../errors/mcp.error';
import { peerAddressOf } from './connection-peer';
import {
  FrontMcpContext,
  type FrontMcpContextArgs,
  type FrontMcpContextConfig,
  type MrtrExchangeRef,
} from './frontmcp-context';
import { extractMetadata, type MetadataOptions } from './metadata.utils';
import { parseTraceContext } from './trace-context';

/**
 * Module-level AsyncLocalStorage instance.
 *
 * This is the ONLY place where the storage is created.
 * Access should be through DI, not through static imports.
 */
const frontmcpContextStorage = createRequestStore<FrontMcpContext>({
  sharedPart: (context) => context.forSharedWork(),
});

/**
 * The bindings object (a Cloudflare Worker's `env`) of a request: `context`'s, else that of the
 * request the calling code runs in. `undefined` when the request carries none (Node, stdio, a
 * direct call given no `workerEnv`). Code built outside a flow's providers, such as a job run by
 * `execute_job`, still runs inside the request that started it, so it reads that request's
 * bindings (#678). Work that every caller shares has those of the request that started it.
 */
export function workerEnvOf(context: FrontMcpContext | undefined): Readonly<Record<string, unknown>> | undefined {
  const env = (context ?? frontmcpContextStorage.getStore())?.platformEnv;
  return env !== null && typeof env === 'object' ? (env as Readonly<Record<string, unknown>>) : undefined;
}

interface KeepsAlive {
  waitUntil?(work: Promise<unknown>): void;
}

/** What Vercel offers the running request, read where `@vercel/functions` reads it; undefined elsewhere. */
function vercelRequestContext(): KeepsAlive | undefined {
  const holder = (globalThis as Record<PropertyKey, unknown>)[Symbol.for('@vercel/request-context')];
  return (holder as { get?(): KeepsAlive | undefined } | undefined)?.get?.();
}

/** The platform's `waitUntil` of each HTTP request, by its own context alone: no other request or shared work has it. */
const waitUntilOf = new WeakMap<FrontMcpContext, (work: Promise<unknown>) => void>();

/**
 * Lets `work` of the running request go on when the request is answered, or its client gone, before it is done: a
 * Worker stops it there otherwise, and with this about 30 seconds later. It does nothing in work that is no longer the
 * request's own (queued, shared, kept for later), nor where the platform needs no telling, as on Node. It reports no
 * failure of `work`: whoever starts it awaits or logs it as well. Answers whether the platform took it.
 * @internal
 */
export function keepRequestAlive(work: Promise<unknown>): boolean {
  const context = frontmcpContextStorage.getStore();
  const waitUntil = context && waitUntilOf.get(context);
  waitUntil?.(work.catch(() => undefined));
  return waitUntil !== undefined;
}

/** The client IP of the request the calling code runs in; undefined outside a request, or when no address is known. */
export function requestClientIp(): string | undefined {
  return frontmcpContextStorage.getStore()?.metadata.clientIp;
}

/** The incoming HTTP request of each request context, by its own context alone; one over stdio is no HTTP request. */
const httpRequestOf = new WeakMap<FrontMcpContext, ServerRequest>();

/** The HTTP request the calling code answers; undefined on stdio, in process and in work that outlives its request. */
export function runningHttpRequest(): ServerRequest | undefined {
  const context = frontmcpContextStorage.getStore();
  return context && httpRequestOf.get(context);
}

/** The exchange of the request being served, or of the task its run belongs to, under protocol 2026-07-28. */
export function runningMrtrExchange(): MrtrExchangeRef | undefined {
  return frontmcpContextStorage.getStore()?.getMrtrExchange();
}

/**
 * Runs `fn`, which starts a request of its own, outside the request it is called in: that one's surface, running tool,
 * skill session and agents do not count for the new one. Called outside a request, `fn` keeps what the caller set for
 * it, such as a webhook's surface.
 * @internal
 */
export function leaveRequest<R>(fn: () => R): R {
  const context = frontmcpContextStorage.getStore();
  return context && !context.bindingsOnly ? runOutsideRequest(fn) : fn();
}

/**
 * FrontMcpContextStorage provides unified context via AsyncLocalStorage.
 *
 * This is a GLOBAL-scoped provider because it manages the storage itself,
 * not the per-context data. The actual FrontMcpContext is accessed via
 * the FRONTMCP_CONTEXT token which is CONTEXT-scoped.
 */
@Provider({
  name: 'FrontMcpContextStorage',
  description: 'Manages unified context via AsyncLocalStorage',
  scope: ProviderScope.GLOBAL,
})
export class FrontMcpContextStorage {
  private contextConfig: FrontMcpContextConfig = {};
  private metadataOptions: Omit<MetadataOptions, 'peerAddress'> = {};

  /**
   * Apply server-wide defaults (from `@FrontMcp({ fetch })`) to every context this storage creates.
   *
   * @param contextConfig - Defaults; a context's own config still overrides them
   * @param metadataOptions - Whether to read the client address from `X-Forwarded-For` (`throttle.ipFilter`),
   * and which headers besides `x-frontmcp-*` to keep (`http.forwardHeaders`)
   * @returns This storage
   */
  configure(
    contextConfig: FrontMcpContextConfig = {},
    metadataOptions: Omit<MetadataOptions, 'peerAddress'> = {},
  ): this {
    this.contextConfig = contextConfig;
    this.metadataOptions = metadataOptions;
    return this;
  }

  /** Whether a header besides `x-frontmcp-*` is kept in `customHeaders` (`http.forwardHeaders`). */
  get forwardsHeader(): ((name: string) => boolean) | undefined {
    return this.metadataOptions.forwardsHeader;
  }

  /**
   * Run a callback with a new FrontMcpContext.
   *
   * @param args - Arguments to create the context
   * @param fn - Async function to run with the context
   * @returns Result of the callback
   */
  run<T>(args: FrontMcpContextArgs, fn: () => T | Promise<T>): T | Promise<T> {
    return frontmcpContextStorage.run(this.createContext(args), fn);
  }

  /**
   * A new FrontMcpContext with the server's defaults, for work that enters it more than once.
   * @internal
   */
  createContext(args: FrontMcpContextArgs): FrontMcpContext {
    return new FrontMcpContext(this.withServerConfig(args));
  }

  /**
   * Run with context extracted from HTTP headers.
   *
   * Automatically parses trace context from headers using W3C Trace Context
   * specification with fallback to x-frontmcp-trace-id.
   *
   * @param headers - HTTP headers
   * @param args - Additional context args (sessionId, scopeId)
   * @param fn - Async function to run
   * @returns Result of the callback
   */
  runFromHeaders<T>(
    headers: Record<string, unknown>,
    args: Omit<FrontMcpContextArgs, 'traceContext' | 'metadata'> & {
      peerAddress?: string;
      serverUrl?: string;
      /** The request body, for a `traceparent` in its `params._meta` when the headers carry none. */
      body?: unknown;
    },
    fn: () => T | Promise<T>,
  ): T | Promise<T> {
    const { peerAddress, serverUrl, body, ...contextArgs } = args;
    const traceContext = parseTraceContext(headers, body);
    // The socket peer is the only client address a caller cannot forge; forwarding headers
    // are used in its place only behind a trusted proxy (GHSA-p3qf-fcwm-35x4).
    const metadata = extractMetadata(headers, { ...this.metadataOptions, peerAddress });
    if (serverUrl !== undefined) metadata.serverUrl = serverUrl;
    const context = new FrontMcpContext(
      this.withServerConfig({
        ...contextArgs,
        traceContext,
        metadata,
      }),
    );
    return frontmcpContextStorage.run(context, fn);
  }

  /**
   * Run with the context of an incoming HTTP request: its `mcp-session-id` (a fresh anonymous
   * id when it sends none), its trace context and metadata, and the socket peer when the
   * runtime exposes one. Every adapter enters its flows through this, so they all see the
   * same context for the same request. Its caller is not authorized until `session:verify` admits it.
   *
   * @param request - The request's headers, and its socket where the runtime has one
   * @param scopeId - Scope handling the request
   * @param fn - Async function to run
   * @returns Result of the callback
   */
  runForHttpRequest<T>(
    request: {
      headers?: Record<string, unknown>;
      socket?: { remoteAddress?: string };
      protocol?: string;
      body?: unknown;
    },
    scopeId: string,
    fn: () => T | Promise<T>,
  ): T | Promise<T> {
    const headers = request.headers ?? {};
    const headerSessionId = typeof headers['mcp-session-id'] === 'string' ? headers['mcp-session-id'].trim() : '';
    const sessionId = headerSessionId.length > 0 ? headerSessionId : `anon:${randomUUID()}`;
    // The web-fetch adapter carries the Worker's bindings on the request (ServerRequestTokens.webEnv).
    const platformEnv = (request as Record<PropertyKey, unknown>)[ServerRequestTokens.webEnv];
    // A request the stdio transport hands over comes from the process that launched the server
    const fromStdio = (request as Record<PropertyKey, unknown>)[ServerRequestTokens.stdio] !== undefined;
    const serverUrl =
      typeof headers['host'] === 'string'
        ? getRequestBaseUrl(request as Parameters<typeof getRequestBaseUrl>[0])
        : undefined;
    return this.runFromHeaders(
      headers,
      {
        sessionId,
        scopeId,
        peerAddress: peerAddressOf(request),
        platformEnv,
        serverUrl,
        body: request.body,
        unverifiedRequest: fromStdio ? undefined : request,
      },
      () => {
        const webCtx = (request as Record<PropertyKey, unknown>)[ServerRequestTokens.webCtx] as KeepsAlive | undefined;
        const platform = webCtx?.waitUntil ? webCtx : vercelRequestContext();
        if (platform?.waitUntil) waitUntilOf.set(this.getStoreOrThrow(), platform.waitUntil.bind(platform));
        if (!fromStdio) httpRequestOf.set(this.getStoreOrThrow(), request as unknown as ServerRequest);
        return fn();
      },
    );
  }

  private withServerConfig(args: FrontMcpContextArgs): FrontMcpContextArgs {
    return { ...args, config: { ...this.contextConfig, ...args.config } };
  }

  /**
   * Run with an existing FrontMcpContext.
   *
   * Useful when you need to propagate an existing context to a new async scope.
   *
   * @param context - Existing FrontMcpContext
   * @param fn - Async function to run
   * @returns Result of the callback
   */
  runWithContext<T>(context: FrontMcpContext, fn: () => T | Promise<T>): T | Promise<T> {
    return frontmcpContextStorage.run(context, fn);
  }

  /**
   * Get the current FrontMcpContext.
   *
   * @returns Current context or undefined if not in a context scope
   */
  getStore(): FrontMcpContext | undefined {
    return frontmcpContextStorage.getStore();
  }

  /**
   * Get the current FrontMcpContext, throwing if not available.
   *
   * @throws Error if not in a context scope
   */
  getStoreOrThrow(): FrontMcpContext {
    const ctx = this.getStore();
    if (!ctx) {
      throw new RequestContextNotAvailableError(
        'FrontMcpContext not available. Ensure operation runs within context scope.',
      );
    }
    return ctx;
  }

  /**
   * Check if currently running within a context.
   *
   * @returns True if a FrontMcpContext is available
   */
  hasContext(): boolean {
    return frontmcpContextStorage.getStore() !== undefined;
  }

  /**
   * Update the authInfo in the current context.
   *
   * This mutates the existing context in place to preserve internal state
   * (marks, store, sessionMetadata) while updating auth info.
   *
   * @param authInfo - Auth info fields to set/update (merged with existing)
   * @param fn - Function to run after update
   * @returns Result of the callback
   */
  updateAuthInfo<T>(authInfo: Partial<AuthInfo>, fn: () => T | Promise<T>): T | Promise<T> {
    const current = this.getStoreOrThrow();
    current.updateAuthInfo(authInfo);
    return fn();
  }
}

/** The context storage of `scope`; undefined for a scope without one (a bare test scope). */
export function contextStorageOf(scope: ScopeEntry): FrontMcpContextStorage | undefined {
  try {
    return scope.providers.get(FrontMcpContextStorage);
  } catch {
    return undefined;
  }
}
