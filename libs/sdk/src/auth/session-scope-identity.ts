/**
 * Who session-scoped storage of a request belongs to.
 */

import { idTextOf, isAnonymousSubject, normalizeIssuer } from '@frontmcp/auth/schemas';

import type { Authorization } from '../common';
import {
  callerOf,
  FILLED_IN_ISSUERS,
  hostSubjectOf,
  namingOf,
  resolveIssuer,
  withPlainUser,
  type HostAuthInfo,
} from '../common/utils/issuer-subject.utils';
import { type FrontMcpContext } from '../context/frontmcp-context';

/**
 * The identity that keys session-scoped storage (secure-store secrets, auth-provider credentials)
 * for the current request: the session the server verified (`FrontMcpContext.verifiedSessionId`),
 * else `principal:<sub>` for a signed-in caller, so its storage lasts across its requests. A caller
 * whose token comes from another issuer than the server's own (`Authorization.principalIssuer`) gets
 * `issuer-principal:<encoded issuer>:<sub>`, since its subject is unique only within that issuer, and so does a
 * caller a host names in process with another issuer. A caller with a tenant (`auth.tenant`) gets either form behind `tenant-principal:<encoded tenant>:`, which no caller without one has.
 *
 * Never `FrontMcpContext.sessionId` itself: under MCP 2026-07-28 and on the stateless transports it
 * is whatever `mcp-session-id` the client sent, so a caller who sent another caller's id reached
 * that caller's storage. Neither principal form matches a session id the server mints (`iv.tag.data`,
 * no `:`).
 *
 * @returns The identity, or undefined for an anonymous caller without a verified session
 */
export function sessionScopeIdentity(ctx: FrontMcpContext): string | undefined {
  return ctx.verifiedSessionId || principalScopeIdentity(ctx.authInfo);
}

/** The signed-in caller without a verified session, named by `subject` when given; undefined for an anonymous one. */
export function principalScopeIdentity(
  authInfo: FrontMcpContext['authInfo'] | undefined,
  subject?: string,
): string | undefined {
  const info = authInfo ?? {};
  const extraUser = info.extra?.['user'] as { sub?: unknown } | undefined;
  const principal = [hostSubjectOf(info), subject, info.user?.sub, extraUser?.sub, info.clientId]
    .map(idTextOf)
    .find((candidate): candidate is string => !isAnonymousSubject(candidate));
  if (!principal) return undefined;
  const { keptIssuer, tenant } = namingOf(info);
  const identity =
    keptIssuer === undefined
      ? `principal:${principal}`
      : `issuer-principal:${encodeURIComponent(keptIssuer)}:${principal}`;
  return tenant === undefined ? identity : `tenant-principal:${encodeURIComponent(tenant)}:${identity}`;
}

/** An authorization of `scope`, with the issuer of its sign-in (`ScopeEntry.signInIssuer`) for a signed-in caller. */
export function withSignInIssuer(scope: { signInIssuer?: string }, authorization: Authorization): Authorization {
  const { signInIssuer } = scope;
  if (signInIssuer === undefined || isAnonymousSubject(authorization.user?.sub)) return authorization;
  return { ...authorization, signInIssuer };
}

/** The parts of a scope that say which issuer names its own users. */
interface HostedScope {
  signInIssuer?: string;
  auth?: { issuer?: string; ownSubjectIssuer?(): string | undefined };
}

/**
 * The auth info of a caller a host names in process, with its user in one place ({@link withPlainUser}). A user it names
 * with an `iss` that is not the scope's own is not the one the scope knows by the same subject, as a caller with
 * `extra.principalIssuer` is not: what is kept per user is kept with that issuer, as `extra.signInIssuer`. Authority
 * rules read `principalIssuer` alone, so they see the subject the host gave. An `extra.signInIssuer` the host gives
 * counts where the claims do not name the subject (`issuerOfSubject()`). A user of the scope's own has the issuer of the
 * scope's sign-in (`ScopeEntry.signInIssuer`), as over HTTP. Auth info made for a request (it has `principalIssuer`, if
 * only as undefined) keeps the issuer it has.
 *
 * Exported for the official plugins that run flows for such a caller. It is no API to build on: it may change or go in
 * any release.
 */
export function withHostIssuer<Info extends HostAuthInfo>(scope: HostedScope, given: Info): Info {
  const authInfo = withPlainUser(given);
  const { extra } = authInfo;
  const { sub, issuer = '' } = callerOf(authInfo) ?? {};
  const isDecided = extra !== undefined && 'principalIssuer' in extra;
  if (isDecided || isAnonymousSubject(sub)) return authInfo;
  if (FILLED_IN_ISSUERS.includes(issuer)) return withScopeSignIn(scope, authInfo);
  const signInIssuer = normalizeIssuer(issuer);
  const own = [scope.auth?.issuer, scope.auth?.ownSubjectIssuer?.(), scope.signInIssuer].map(normalizeIssuer);
  if (!['', ...own].includes(signInIssuer)) return { ...authInfo, extra: { ...extra, signInIssuer } };
  // An issuer the host gives beside claims that name the user, one of the scope's own, does not count
  const isNamedByClaims = hostSubjectOf(authInfo) === undefined && resolveIssuer({ user: authInfo.user }) === issuer;
  if (!extra?.['signInIssuer']) return withScopeSignIn(scope, authInfo);
  if (!isNamedByClaims) return authInfo;
  return { ...authInfo, extra: { ...extra, signInIssuer: scope.signInIssuer } };
}

/** The auth info of a user a host names without another issuer: one of the scope's own sign-in, if the server has several. */
function withScopeSignIn<Info extends HostAuthInfo>({ signInIssuer }: HostedScope, authInfo: Info): Info {
  if (signInIssuer === undefined || authInfo.extra?.['signInIssuer']) return authInfo;
  return { ...authInfo, extra: { ...authInfo.extra, signInIssuer } };
}
