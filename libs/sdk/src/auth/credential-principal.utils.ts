import { tenantOf, type CredentialPrincipal } from '@frontmcp/auth';

import { resolveIssuer } from '../common/utils/issuer-subject.utils';
import type { FrontMcpContext } from '../context/frontmcp-context';

/**
 * A signed-in caller of `authInfo` as their credentials are kept: their subject, with their token's issuer and their
 * tenant. A user of the scope's own issuer is kept under `userStoreIssuer` when the scope has one (`userStoreIssuerOf`).
 */
export function principalOfAuthInfo(
  sub: string,
  authInfo: FrontMcpContext['authInfo'] | undefined,
  userStoreIssuer?: string,
): CredentialPrincipal {
  const issuer = resolveIssuer(authInfo);
  const tenantId = tenantOf(authInfo);
  const tokenPrincipalIssuer = authInfo?.extra?.['principalIssuer'];
  const principalIssuer =
    typeof tokenPrincipalIssuer === 'string' && tokenPrincipalIssuer !== '' ? tokenPrincipalIssuer : userStoreIssuer;
  return {
    sub,
    ...(issuer && { issuer }),
    ...(tenantId !== undefined && { tenantId }),
    ...(principalIssuer !== undefined && { principalIssuer }),
  };
}
