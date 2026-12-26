import { isAnonymousSubject, tenantOf } from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';

import { hostSubjectOf, issuerOfSubject, keptIssuerOf } from '../../common/utils/issuer-subject.utils';
import { resolvePrincipal } from '../../common/utils/principal.utils';
import { resolveElicitationOwner } from '../helpers/fallback.helper';

/** What goes before the key of a caller whose token has no `iss`: a user no issuer names has the key without it. */
export const ISSUERLESS_PREFIX = 'issuerless-';

/**
 * The key of a signed-in caller: `principal:<iss>#<sub>`, or `principal:<sub>` for a user no issuer names, so a
 * user of another issuer never shares it, behind `tenant-principal:<tenant>:` for a caller with a tenant and
 * {@link ISSUERLESS_PREFIX} for a token without an `iss`. Undefined for an anonymous caller. A stored event
 * subscription is found by this key, so its form stays.
 */
export function principalKeyOf(authInfo: Partial<AuthInfo> | undefined): string | undefined {
  const { sub: tokenSubject, claims } = resolvePrincipal(authInfo as Partial<Record<string, unknown>> | undefined);
  const sub = hostSubjectOf(authInfo) ?? tokenSubject;
  if (isAnonymousSubject(sub)) return undefined;
  const issuer = issuerOfSubject(authInfo, claims['iss']);
  const key = issuer ? `principal:${issuer}#${sub}` : `principal:${sub}`;
  // A tenant (`auth.tenant`) qualifies the key; without one it stays as it was
  const tenant = tenantOf(authInfo);
  const principalKey = tenant === undefined ? key : `tenant-principal:${encodeURIComponent(tenant)}:${key}`;
  return keptIssuerOf(authInfo) === '' ? ISSUERLESS_PREFIX + principalKey : principalKey;
}

/**
 * Who a persistent question belongs to: the caller's {@link principalKeyOf}, so a later session of the same user gets
 * the answer and a user of another issuer does not, else `session:<id>` for the session the server verified, else
 * nobody (undefined).
 */
export function questionSubjectOf(authInfo: Partial<AuthInfo> | undefined): string | undefined {
  const principalKey = principalKeyOf(authInfo);
  if (principalKey) return principalKey;
  const owner = resolveElicitationOwner({ authInfo });
  return owner?.startsWith('session:') ? owner : undefined;
}
