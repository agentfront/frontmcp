import { isAnonymousSubject, tenantOf } from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';

import { hostSubjectOf, issuerOfSubject, keptIssuerOf } from '../../common/utils/issuer-subject.utils';
import { resolvePrincipal } from '../../common/utils/principal.utils';
import { resolveElicitationOwner } from '../helpers/fallback.helper';

/**
 * The key of a signed-in caller: `principal:<iss>#<sub>`, or `principal:<sub>` when its token names no issuer, so a
 * user of another issuer never shares it, behind `tenant-principal:<tenant>:` for a caller with a tenant. Undefined
 * for an anonymous caller. A stored event subscription is found by this key, so its form stays.
 */
export function principalKeyOf(authInfo: Partial<AuthInfo> | undefined): string | undefined {
  const { sub: tokenSubject, claims } = resolvePrincipal(authInfo as Partial<Record<string, unknown>> | undefined);
  const sub = hostSubjectOf(authInfo) ?? tokenSubject;
  if (isAnonymousSubject(sub)) return undefined;
  const issuer = issuerOfSubject(authInfo, claims['iss']);
  const key = issuer ? `principal:${issuer}#${sub}` : `principal:${sub}`;
  // A tenant (`auth.tenant`) qualifies the key; without one it stays as it was
  const tenant = tenantOf(authInfo);
  return tenant === undefined ? key : `tenant-principal:${encodeURIComponent(tenant)}:${key}`;
}

/**
 * Who a persistent question belongs to: the caller's {@link principalKeyOf}, so a later session of the same user gets
 * the answer and a user of another issuer does not, else `session:<id>` for the session the server verified, else
 * nobody (undefined). For a token without an `iss`, `issuerless-` goes before the key.
 */
export function questionSubjectOf(authInfo: Partial<AuthInfo> | undefined): string | undefined {
  const principalKey = principalKeyOf(authInfo);
  if (principalKey) return keptIssuerOf(authInfo) === '' ? `issuerless-${principalKey}` : principalKey;
  const owner = resolveElicitationOwner({ authInfo });
  return owner?.startsWith('session:') ? owner : undefined;
}
