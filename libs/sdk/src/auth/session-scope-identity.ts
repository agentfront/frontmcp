/**
 * Who session-scoped storage of a request belongs to.
 */

import { isAnonymousSubject, tenantOf } from '@frontmcp/auth';

import { type FrontMcpContext } from '../context/frontmcp-context';

/**
 * The identity that keys session-scoped storage (secure-store secrets, auth-provider credentials)
 * for the current request: the session the server verified (`FrontMcpContext.verifiedSessionId`),
 * else `principal:<sub>` for a signed-in caller, so its storage lasts across its requests. A caller
 * whose token comes from another issuer than the server's own (`Authorization.principalIssuer`) gets
 * `issuer-principal:<encoded issuer>:<sub>`, since its subject is unique only within that issuer. A caller with a
 * tenant (`auth.tenant`) gets either form behind `tenant-principal:<encoded tenant>:`, which no caller without one has.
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
  const principal = [subject, info.user?.sub, extraUser?.sub, info.clientId].find(
    (candidate): candidate is string => !isAnonymousSubject(candidate),
  );
  if (!principal) return undefined;
  const principalIssuer = info.extra?.['principalIssuer'];
  const identity =
    typeof principalIssuer === 'string'
      ? `issuer-principal:${encodeURIComponent(principalIssuer)}:${principal}`
      : `principal:${principal}`;
  const tenant = tenantOf(info);
  return tenant === undefined ? identity : `tenant-principal:${encodeURIComponent(tenant)}:${identity}`;
}
