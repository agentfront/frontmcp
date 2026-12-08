import { DPOP_SIGNING_ALGORITHMS, type DpopOptions } from '@frontmcp/auth';
import { createStorage, randomUUID, type RootStorage } from '@frontmcp/utils';

import {
  getRequestBaseUrl,
  isRedisConnectionOptions,
  redisStorageConfigOf,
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
  return new URL(target, `${getRequestBaseUrl(request)}/`).toString();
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
    let store = replayStores.get(scope);
    if (!store) {
      const redis = scope.metadata.redis as RedisConnectionOptions | undefined;
      const backend =
        redis && isRedisConnectionOptions(redis) ? redisStorageConfigOf(redis) : { type: 'memory' as const };
      store = createStorage({ ...backend, prefix: 'mcp:dpop:', fallback: 'error' });
      replayStores.set(scope, store);
    }
    const storage = await store;
    const claim = randomUUID();
    try {
      await storage.set(key, claim, { ifNotExists: true, ttlSeconds: Math.max(1, Math.ceil(ttlMs / 1000)) });
      return (await storage.get(key)) === claim;
    } catch {
      return false;
    }
  };
}
