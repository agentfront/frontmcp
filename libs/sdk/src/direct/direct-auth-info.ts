import { detectPrincipal, isPublicMode, scopesFromClaims } from '@frontmcp/auth/schemas';
import { sha256Hex } from '@frontmcp/utils';

import { type AuthorizationAuthInfo } from '../common';
import { type Scope } from '../scope/scope.instance';

/** The caller an in-process client names: a token, user claims, scopes and extra auth fields, each optional. */
export interface DirectCaller {
  token?: string;
  user?: { sub?: string; [claim: string]: unknown };
  scopes?: string[];
  extra?: Record<string, unknown>;
}

/** The `AuthInfo` of an in-process request: the keys an HTTP request carries, and the session it runs in. */
export type DirectAuthInfo = AuthorizationAuthInfo & { sessionId: string };

/** The scopes the server grants an anonymous caller: public mode's `anonymousScopes`, else `['anonymous']`. */
function anonymousScopesOf(scope: Scope): string[] {
  const options = scope.auth?.options;
  return (options && isPublicMode(options) && options.anonymousScopes) || ['anonymous'];
}

/**
 * The claims of the caller: the given user (issuer `direct`, subject `direct` when it names none), or the anonymous
 * caller an HTTP request without a token is served as, one per session (`anon:<id>`).
 */
function callerClaims(scope: Scope, caller: DirectCaller | undefined, sessionId: string): Record<string, unknown> {
  if (caller?.user) return { iss: 'direct', ...caller.user, sub: caller.user.sub ?? 'direct' };
  return {
    sub: `anon:${sha256Hex(sessionId).slice(0, 32)}`,
    iss: 'direct',
    name: 'Anonymous',
    scope: anonymousScopesOf(scope).join(' '),
  };
}

/**
 * The `AuthInfo` an in-process request runs with (`create()`, `createDirect()`, `connect()`): the same keys an HTTP
 * request carries (`token`, `clientId`, `scopes`, `expiresAt`, `user`, `extra` with the principal, `sessionId`), and
 * an anonymous caller when `caller` names no user.
 */
export function directAuthInfo(scope: Scope, caller: DirectCaller | undefined, sessionId: string): DirectAuthInfo {
  const user = callerClaims(scope, caller, sessionId) as AuthorizationAuthInfo['user'];
  const expiry = (user as { exp?: unknown }).exp;
  return {
    token: caller?.token ?? '',
    clientId: user.sub,
    scopes: caller?.scopes ?? scopesFromClaims(user as { scope?: unknown; scp?: unknown }),
    expiresAt: typeof expiry === 'number' ? expiry : undefined,
    user,
    extra: {
      user,
      sessionId,
      sessionPayload: undefined,
      principalIssuer: undefined,
      principal: detectPrincipal(user),
      ...caller?.extra,
    },
    sessionId,
  };
}
