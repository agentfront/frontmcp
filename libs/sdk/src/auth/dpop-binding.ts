import {
  DPOP_SIGNING_ALGORITHMS,
  DpopProofError,
  extractBearerToken,
  tokenBindingOf,
  verifyDpopProof,
  type DpopOptions,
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
  return new URL(target, `${getRequestBaseUrl(request)}/`).toString();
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

/** Why a request may not use the access token it presents: the error of its 401, and what a DPoP challenge names. */
export type TokenBindingRefusal =
  | { error: 'invalid_token'; description: string }
  | { error: 'invalid_dpop_proof'; description: string; algorithms: readonly string[] };

/**
 * Whether a request may use the verified access token it presents: undefined when it may.
 *
 * A token bound to a key (`cnf.jkt`, RFC 9449 §6) is sender-constrained: it is accepted only with the `DPoP` scheme
 * and a proof by that key for this request (RFC 9449 §4.3, §7), never as a bearer token (§7.2), and only where
 * `auth.dpop` is set. A token presented with the `DPoP` scheme must be bound, and `auth.dpop.required` refuses every
 * token that is not. A token bound to anything else, such as a client certificate, is refused: nothing here checks it.
 */
export async function tokenBindingRefusal(
  scope: ScopeEntry,
  request: ServerRequest,
  { token, tokenScheme, dpopHeader }: PresentedToken,
  claims: Record<string, unknown> | undefined,
): Promise<TokenBindingRefusal | undefined> {
  const dpop = dpopOptionsOf(scope.auth?.options);
  const binding = tokenBindingOf(claims);
  const invalidToken = (description: string): TokenBindingRefusal => ({ error: 'invalid_token', description });

  if (binding === 'unsupported') return invalidToken('The access token is bound to a key this server cannot check');
  if (binding === undefined) {
    if (tokenScheme === 'dpop') return invalidToken('The access token is not bound to a DPoP key');
    return dpop?.required ? invalidToken('This server requires a DPoP-bound access token') : undefined;
  }
  if (tokenScheme !== 'dpop') return invalidToken('A DPoP-bound access token must be sent with the DPoP scheme');
  if (!dpop) return invalidToken('This server does not accept DPoP-bound access tokens');

  try {
    if (!dpopHeader || dpopHeader.includes(',')) throw new DpopProofError('malformed');
    await verifyDpopProof({
      proof: dpopHeader,
      method: request.method,
      url: dpopRequestUrl(request),
      accessToken: token,
      expectedJkt: binding.jkt,
      algorithms: dpop.algorithms,
      maxAgeSeconds: dpop.proofMaxAgeSeconds,
      claimOnce: async (key, ttlMs) =>
        (await dpopClaimOnce(scope)(key, ttlMs)) || request[ServerRequestTokens.admitted] === true,
    });
    return undefined;
  } catch (err) {
    if (!(err instanceof DpopProofError)) throw err;
    return { error: 'invalid_dpop_proof', description: err.message, algorithms: dpopAlgorithmsOf(dpop) };
  }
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
