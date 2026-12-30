import { credentialUserOwner, tokenTenantOf, type TokenTenantOptions, type UserStoreOwner } from '@frontmcp/auth';

import { type ServerRequest } from '../common';
import { userStoreOwnerOf } from './credentials/credentials.providers';
import { type ConsentMetadata, type LocalPrimaryAuth, type UserInfo } from './instances/instance.local-primary-auth';

/**
 * The caller's tenant (`auth.tenant`) as the access token that a sign-in mints will name it; undefined without one, and
 * for a tenant that the issuer of the user may not name (`auth.issuerTenants`).
 */
export function signedInTenantOf(
  localAuth: LocalPrimaryAuth,
  request: ServerRequest,
  user: UserInfo,
  scopes: string[],
  consentMetadata: ConsentMetadata,
): string | undefined {
  const tenantOptions = localAuth.options as TokenTenantOptions | undefined;
  if (tenantOptions?.tenant === undefined) return undefined;
  const claims = localAuth.accessTokenClaims(user, scopes, consentMetadata, () => undefined);
  const principalIssuer = localAuth.otherSubjectIssuer(user.subjectIssuer);
  return tokenTenantOf({ ...claims, iss: localAuth.issuerFor(request) }, tenantOptions, principalIssuer).tenant;
}

/**
 * Who the per-user stores keep a sign-in's things for: the owner that a caller holding the access token of this sign-in
 * has (`resolveRequestSub`). With a tenant, the qualified user of the issuer, the tenant and the subject; without one, a
 * user of another issuer with that issuer, else the subject under the scope's `userStoreIssuer`, else the subject alone.
 */
export function signedInOwnerOf(
  localAuth: LocalPrimaryAuth,
  request: ServerRequest,
  user: UserInfo,
  scopes: string[],
  consentMetadata: ConsentMetadata,
): UserStoreOwner {
  const principalIssuer = localAuth.otherSubjectIssuer(user.subjectIssuer);
  const ownerIssuer = principalIssuer ?? localAuth.userStoreIssuer;
  const tenant = signedInTenantOf(localAuth, request, user, scopes, consentMetadata);
  if (tenant === undefined) return credentialUserOwner({ sub: user.sub, principalIssuer: ownerIssuer });
  return userStoreOwnerOf(user.sub, principalIssuer ?? localAuth.issuerFor(request), tenant, ownerIssuer);
}
