import { idTextOf, isAnonymousSubject, type CredentialPrincipal } from '@frontmcp/auth';

import { callerOf, namingOf } from '../common/utils/issuer-subject.utils';
import type { FrontMcpContext } from '../context/frontmcp-context';

type AuthInfo = FrontMcpContext['authInfo'];

/**
 * The signed-in user whose credentials and secrets a request uses (see `callerOf()`), with the claims a token gives of
 * them, not those of a service that acts for them. Undefined for an anonymous caller, and for a client id alone, which
 * may be the id of an application its users share.
 */
export function credentialUserOf(
  authInfo: AuthInfo | undefined,
): { sub: string; email?: string; name?: string } | undefined {
  const caller = callerOf(authInfo);
  if (!caller || caller.isClientId || isAnonymousSubject(caller.sub)) return undefined;
  const user = authInfo?.user ?? (authInfo?.extra?.['user'] as NonNullable<AuthInfo>['user']);
  return idTextOf(user?.sub) === caller.sub ? { ...user, sub: caller.sub } : { sub: caller.sub };
}

/**
 * A signed-in caller of `authInfo` as their credentials are kept: their subject, with their token's issuer and their
 * tenant. A user of the scope's own issuer is kept under `userStoreIssuer` when the scope has one (`userStoreIssuerOf`).
 */
export function principalOfAuthInfo(
  sub: string,
  authInfo: AuthInfo | undefined,
  userStoreIssuer?: string,
): CredentialPrincipal {
  const { issuer, tenant, keptIssuer = userStoreIssuer } = namingOf(authInfo);
  return {
    sub,
    ...(issuer && { issuer }),
    ...(tenant !== undefined && { tenantId: tenant }),
    ...(keptIssuer !== undefined && { principalIssuer: keptIssuer }),
  };
}
