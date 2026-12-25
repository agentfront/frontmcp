/**
 * The caller of an in-process request (`create()`, `createDirect()`, `connect()`), which is trusted: it runs as the
 * user it names, or as the anonymous caller an HTTP request without a token is served as.
 */
import { sha256Hex } from '@frontmcp/utils';

import { idTextOf } from '../../authorities/authorities.context';
import { scopesFromClaims } from '../../utils/token-scopes.utils';
import { anonymousCallerClaims } from './auth-token.utils';
import { detectPrincipal, type AuthPrincipal } from './principal';

/** The `iss` of a caller an in-process client names without one. */
export const IN_PROCESS_ISSUER = 'direct';

/** The issuers in-process entry points name for a user whose own they are not told, the WebMCP plugin's last. */
export const FILLED_IN_ISSUERS: readonly string[] = [IN_PROCESS_ISSUER, 'webmcp'];

/** The caller an in-process client names: a token, user claims, scopes and extra auth fields, each optional. */
export interface InProcessCaller {
  token?: string;
  user?: { sub?: string; [claim: string]: unknown };
  scopes?: string[];
  extra?: Record<string, unknown>;
}

/** The auth info of an in-process request: the keys an HTTP request carries. */
export interface InProcessAuthInfo {
  token: string;
  clientId: string;
  scopes: string[];
  expiresAt: number | undefined;
  user: { sub: string; [claim: string]: unknown };
  extra: {
    user: { sub: string; [claim: string]: unknown };
    sessionId: string;
    sessionPayload: undefined;
    principalIssuer: undefined;
    principal: AuthPrincipal;
    [field: string]: unknown;
  };
}

/**
 * The scopes the server grants an anonymous caller: the auth options' `anonymousScopes` (public, transparent, local
 * and remote mode), an empty list included; `['anonymous']` without one.
 */
export function anonymousScopesOf(options: object | undefined): string[] {
  const scopes = (options as { anonymousScopes?: unknown } | undefined)?.anonymousScopes;
  return Array.isArray(scopes) ? scopes.filter((scope): scope is string => typeof scope === 'string') : ['anonymous'];
}

/**
 * The subject of a user a client names without one: `direct`, with a hash of the token for a caller with nothing else to
 * tell it by, since what is kept per user is kept by the subject.
 */
function subjectWithoutName({ token, extra }: InProcessCaller): string {
  const isNamed = [extra?.['userId'], extra?.['sub']].some((id) => idTextOf(id) !== undefined);
  return token && !isNamed ? `direct:${sha256Hex(token).slice(0, 32)}` : 'direct';
}

/**
 * The claims of the caller: the given user (issuer `direct`, a subject of `direct` when it names none), or the anonymous
 * caller of the session (`anon:<id>`) with the server's anonymous scopes.
 */
function callerClaims(
  options: object | undefined,
  caller: InProcessCaller | undefined,
  sessionId: string,
): { sub: string; [claim: string]: unknown } {
  if (caller?.user)
    return { iss: IN_PROCESS_ISSUER, ...caller.user, sub: caller.user.sub ?? subjectWithoutName(caller) };
  const anonymousId = sha256Hex(sessionId).slice(0, 32);
  return anonymousCallerClaims({ issuer: IN_PROCESS_ISSUER, scopes: anonymousScopesOf(options) }, anonymousId);
}

/**
 * The auth info an in-process request runs with, for a server with these auth `options`: the caller's token, the
 * scopes it names (else the ones of its claims), its expiry, its user and principal, and the session it runs in.
 */
export function inProcessAuthInfo(
  options: object | undefined,
  caller: InProcessCaller | undefined,
  sessionId: string,
): InProcessAuthInfo {
  const user = callerClaims(options, caller, sessionId);
  const expiry = user['exp'];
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
  };
}
