import type { CredentialPrincipal } from '../vault/auth-providers.types';
import { issuerSubjectKey, issuerTenantSubjectKey } from './issuer-subject-key';
import { qualifiedUser, type UserStoreOwner } from './user-store-owner';

/**
 * Who a user's `user` credentials belong to: with a tenant, the user qualified by issuer, tenant and subject; for a token
 * of another issuer than the server's own, the user qualified by that issuer and the subject. Else the bare subject, as
 * before. A qualified user's credentials are kept apart from every bare subject's.
 */
export function credentialUserOwner({ sub, issuer, tenantId, principalIssuer }: CredentialPrincipal): UserStoreOwner {
  if (tenantId !== undefined) return qualifiedUser(sub, issuerTenantSubjectKey(issuer ?? '', tenantId, sub));
  if (principalIssuer === undefined) return sub;
  // An issuer that gave no name (`''`) is `:<sub>`, which no key with a name is
  return qualifiedUser(sub, principalIssuer === '' ? `:${sub}` : issuerSubjectKey(principalIssuer, sub));
}
