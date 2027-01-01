import {
  checkTokenBinding,
  DPOP_SIGNING_ALGORITHMS,
  extractBearerToken,
  type DpopOptions,
  type TokenBindingRefusal,
} from '@frontmcp/auth';
import { parseAuthorizationCredentials } from '@frontmcp/utils';

import { getRequestBaseUrl, ServerRequestTokens, type ScopeEntry, type ServerRequest } from '../common';
import type { DpopProofClaims } from './dpop-claims';

/** `auth.dpop` of a mode that verifies tokens, or undefined. */
export function dpopOptionsOf(authOptions: unknown): DpopOptions | undefined {
  return (authOptions as { dpop?: DpopOptions } | undefined)?.dpop;
}

/** The algorithms a DPoP proof may use on this server, as SEP-1932 advertises them. */
export function dpopAlgorithmsOf(options: DpopOptions): readonly string[] {
  return options.algorithms ?? DPOP_SIGNING_ALGORITHMS;
}

/** The URL a request was sent to, as a DPoP proof's `htu` names it: this server's origin, and the path and query. */
export function dpopRequestUrl(request: ServerRequest): string {
  const { originalUrl, url, path } = request as { originalUrl?: string; url?: string; path?: string };
  const target = originalUrl ?? url ?? path ?? '/';
  const { origin } = new URL(getRequestBaseUrl(request));
  if (target.startsWith('/')) return `${origin}${target}`;
  // A request line may hold a whole URL, whose host does not say where this server is
  const { pathname, search } = new URL(target, origin);
  const address = new URL(origin);
  address.pathname = pathname;
  address.search = search;
  return address.href;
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

async function claimsOf(scope: ScopeEntry): Promise<DpopProofClaims> {
  const { dpopProofClaimsOf } = await import('./dpop-claims.js');
  return dpopProofClaimsOf(scope);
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
    claimOnce: async (key, ttlMs) => {
      const usedProofs = await claimsOf(scope);
      // The host that admitted the request and handed it on claimed the proof, in this store when they share one
      const claimed = request[ServerRequestTokens.admitted] === true ? `${key} in the session` : key;
      return usedProofs.take({ key: claimed, ttlMs, issuer: claims?.['iss'] });
    },
  });
}
