import {
  checkTokenBinding,
  DPOP_SIGNING_ALGORITHMS,
  extractBearerToken,
  type DpopOptions,
  type TokenBindingRefusal,
} from '@frontmcp/auth';
import { createStorage, parseAuthorizationCredentials, randomUUID, type RootStorage } from '@frontmcp/utils';

import {
  getRequestBaseUrl,
  isRedisConnectionOptions,
  redisStorageConfigOf,
  ServerRequestTokens,
  type RedisConnectionOptions,
  type ScopeEntry,
  type ServerRequest,
} from '../common';

/** `auth.dpop` of a mode that verifies tokens, or undefined. */
export function dpopOptionsOf(authOptions: unknown): DpopOptions | undefined {
  return (authOptions as { dpop?: DpopOptions } | undefined)?.dpop;
}

/** The algorithms a DPoP proof may use on this server, as SEP-1932 advertises them. */
export function dpopAlgorithmsOf(options: DpopOptions): readonly string[] {
  return options.algorithms ?? DPOP_SIGNING_ALGORITHMS;
}

/** The URL a request was sent to, as a DPoP proof's `htu` names it: this server's origin and the full request target. */
export function dpopRequestUrl(request: ServerRequest): string {
  const { originalUrl, url, path } = request as { originalUrl?: string; url?: string; path?: string };
  const target = originalUrl ?? url ?? path ?? '/';
  const baseUrl = getRequestBaseUrl(request);
  // Resolved against the base, a path that starts with two slashes would name another host
  return target.startsWith('/') ? `${new URL(baseUrl).origin}${target}` : new URL(target, `${baseUrl}/`).toString();
}

/** The access token of a request, and what the request sends to use it. */
export interface PresentedToken {
  token?: string;
  /** The scheme the token came with: `DPoP` for a sender-constrained token (RFC 9449 §7.1), else `Bearer`. */
  tokenScheme?: 'bearer' | 'dpop';
  /** The request's `DPoP` header, as sent (several are joined with commas). */
  dpopHeader?: string;
}

export function presentedTokenOf(request: ServerRequest): PresentedToken {
  const authorization = request.headers?.['authorization'] as string | undefined;
  const dpopToken = parseAuthorizationCredentials(authorization, 'DPoP');
  const token = extractBearerToken(authorization) ?? dpopToken;
  const dpopHeader = request.headers?.['dpop'] as string | string[] | undefined;
  return {
    token,
    tokenScheme: dpopToken ? 'dpop' : token ? 'bearer' : undefined,
    dpopHeader: Array.isArray(dpopHeader) ? dpopHeader.join(',') : dpopHeader,
  };
}

/** Whether a request may use the verified access token it presents: undefined when it may (`checkTokenBinding`). */
export function tokenBindingRefusal(
  scope: ScopeEntry,
  request: ServerRequest,
  presented: PresentedToken,
  claims: Record<string, unknown> | undefined,
): Promise<TokenBindingRefusal | undefined> {
  return checkTokenBinding({
    ...presented,
    claims,
    dpop: dpopOptionsOf(scope.auth?.options),
    method: request.method,
    url: () => dpopRequestUrl(request),
    claimOnce: async (key, ttlMs) =>
      (await dpopClaimOnce(scope)(key, ttlMs)) || request[ServerRequestTokens.admitted] === true,
  });
}

const replayStores = new WeakMap<ScopeEntry, Promise<RootStorage>>();

/**
 * The single-use guard of DPoP proof `jti`s: the authorization server's replay guard in local and remote mode (the
 * `tokenStorage`); otherwise the server's `redis` when it names a Redis server, else memory, which holds within one
 * instance.
 */
export function dpopClaimOnce(scope: ScopeEntry): (key: string, ttlMs: number) => Promise<boolean> {
  const auth = scope.auth as { claimOnce?: (key: string, ttlMs: number) => Promise<boolean> } | undefined;
  if (typeof auth?.claimOnce === 'function') return (key, ttlMs) => auth.claimOnce!(key, ttlMs);
  return async (key, ttlMs) => {
    try {
      const storage = await replayStoreOf(scope);
      const claim = randomUUID();
      await storage.set(key, claim, { ifNotExists: true, ttlSeconds: Math.max(1, Math.ceil(ttlMs / 1000)) });
      return (await storage.get(key)) === claim;
    } catch {
      return false;
    }
  };
}

/** The scope's replay store, created on first use and disconnected with the scope; a failed connect is retried. */
function replayStoreOf(scope: ScopeEntry): Promise<RootStorage> {
  const existing = replayStores.get(scope);
  if (existing) return existing;
  const redis = scope.metadata.redis as RedisConnectionOptions | undefined;
  const backend = redis && isRedisConnectionOptions(redis) ? redisStorageConfigOf(redis) : { type: 'memory' as const };
  const created = createStorage({ ...backend, prefix: 'mcp:dpop:', fallback: 'error' });
  replayStores.set(scope, created);
  created.then(
    (storage) => scope.onDispose(() => storage.disconnect()),
    () => {
      if (replayStores.get(scope) === created) replayStores.delete(scope);
    },
  );
  return created;
}
