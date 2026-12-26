import { callerOf, isAnonymousSubject, issuerTenantSubjectKey, STATELESS_SESSION_ID } from '@frontmcp/sdk';

/** The auth info fields Remember keys a caller by: the request's `authInfo`, as `this.getAuthInfo()` returns it. */
export interface RememberAuthInfo {
  clientId?: string;
  sessionId?: string;
  extra?: Record<string, unknown>;
  user?: unknown;
}

/** The caller's user id, as `callerOf()` names them. */
export function userIdOf(authInfo: RememberAuthInfo | undefined): string | undefined {
  return callerOf(authInfo)?.sub;
}

/**
 * The identity user-scoped memory is keyed by: the user id with the token's issuer, since a subject is unique only
 * within its issuer, and with the caller's tenant when the server sets `auth.tenant`. Every stored key names the issuer,
 * the server's own included, so it is `issuer`, not the `keptIssuer` that approvals and credentials are kept under.
 */
export function userIdentityOf(authInfo: RememberAuthInfo | undefined): string | undefined {
  const caller = callerOf(authInfo);
  if (!caller) return undefined;
  return userIdentity(caller.sub, caller.keptIssuer === '' ? '' : caller.issuer || undefined, caller.tenant);
}

/** What stands for an issuer without a name. Not ASCII, which the `sub` of an OpenID Connect token is. */
const NAMELESS_ISSUER = '\u2205';

/**
 * The identity of a user by id, issuer and tenant. A token without an `iss` has an issuer without a name (`''`): its
 * users are `\u2205:<id>`, or `\u2205..<tenant>:<id>` with a tenant, and not those no issuer names (undefined), who
 * are `<id>`. One of those whose own id begins with that sign gets it twice.
 */
export function userIdentity(userId: string, issuer: string | undefined, tenant: string | undefined): string {
  const identity = issuerTenantSubjectKey(issuer ?? '', tenant, userId);
  if (issuer === '') return `${NAMELESS_ISSUER}${tenant === undefined ? ':' : '.'}${identity}`;
  return identity.startsWith(NAMELESS_ISSUER) ? `${NAMELESS_ISSUER}${identity}` : identity;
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
