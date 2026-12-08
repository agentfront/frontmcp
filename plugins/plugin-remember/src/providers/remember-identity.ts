import {
  isAnonymousSubject,
  issuerTenantSubjectKey,
  resolveIssuer,
  STATELESS_SESSION_ID,
  tenantOf,
} from '@frontmcp/sdk';

/** The auth info fields Remember keys a caller by: the request's `authInfo`, as `this.getAuthInfo()` returns it. */
export interface RememberAuthInfo {
  clientId?: string;
  sessionId?: string;
  extra?: Record<string, unknown>;
  user?: unknown;
}

/** The caller's user id: `extra.userId`, else `extra.sub`, else the client id. */
export function userIdOf(authInfo: RememberAuthInfo | undefined): string | undefined {
  return (
    (authInfo?.extra?.['userId'] as string | undefined) ??
    (authInfo?.extra?.['sub'] as string | undefined) ??
    authInfo?.clientId ??
    undefined
  );
}

/**
 * The identity user-scoped memory is keyed by: the user id with the token's issuer, since a subject is unique only
 * within its issuer, and with the caller's tenant when the server sets `auth.tenant`.
 */
export function userIdentityOf(authInfo: RememberAuthInfo | undefined): string | undefined {
  const userId = userIdOf(authInfo);
  if (!userId) return undefined;
  return issuerTenantSubjectKey(resolveIssuer(authInfo as Record<string, unknown>), tenantOf(authInfo), userId);
}

/** The signed-in user's identity, or undefined for an anonymous caller. */
export function signedInIdentityOf(authInfo: RememberAuthInfo | undefined): string | undefined {
  const userId = userIdOf(authInfo);
  return userId && !isAnonymousSubject(userId) ? userIdentityOf(authInfo) : undefined;
}

/**
 * The session id the server verified, or undefined: `authInfo.sessionId` from the transport, else `extra.sessionId`
 * from session verification. The stateless transport's shared `__stateless__` id identifies no one.
 */
export function verifiedSessionIdOf(authInfo: RememberAuthInfo | undefined): string | undefined {
  return [authInfo?.sessionId, authInfo?.extra?.['sessionId']].find(
    (candidate): candidate is string =>
      typeof candidate === 'string' && candidate.length > 0 && candidate !== STATELESS_SESSION_ID,
  );
}
