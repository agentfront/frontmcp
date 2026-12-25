import type { CredentialPrincipal } from '../vault/auth-providers.types';
import { issuerSubjectKey, issuerTenantSubjectKey } from './issuer-subject-key';
import { qualifiedUser, type UserStoreOwner } from './user-store-owner';

/**
 * Who a user's `user` credentials belong to: with a tenant, the user qualified by issuer, tenant and subject; for a token
 * of another issuer than the server's own, the user qualified by that issuer and the subject. Else the bare subject, as
 * before. A qualified user's credentials are kept apart from every bare subject's.
 */
export function credentialUserOwner({ sub, issuer, tenantId, principalIssuer }: CredentialPrincipal): UserStoreOwner {
  // An issuer that gave no name (`''`) is `:<sub>`, or `..<tenant>:<sub>` with a tenant, which no other key is
  const isNameless = principalIssuer === '';
  if (tenantId !== undefined) {
    const key = issuerTenantSubjectKey(issuer ?? '', tenantId, sub);
    return qualifiedUser(sub, isNameless ? `.${key}` : key);
  }
  if (principalIssuer === undefined) return sub;
  return qualifiedUser(sub, isNameless ? `:${sub}` : issuerSubjectKey(principalIssuer, sub));
}
