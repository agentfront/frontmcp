// Whose users the people of the `id-jag` entries are, and which tenants their provider may name.
import { ID_JAG_PROFILE, JWT_BEARER_GRANT_TYPE } from '../assertion-grants/assertion-grants.constants';
import type { AssertionGrantEntryFields, IdJagGrantEntry } from '../assertion-grants/assertion-grants.types';
import { tokenTenantOf, type TokenTenantOptions } from '../authorities/authorities.context';
import { normalizeIssuer } from '../jwks/jwks.utils';
import { subjectIdIssuerOf } from '../utils/subject-identifier';

/**
 * Whether the claims of a token of this server say whose user its person is. The token of an ID-JAG names the provider
 * in `sub_id`, except where `subjects: 'server'` makes its people the server's own; one an earlier version issued names
 * no provider, so without a `sub_id` the claims say it only when each `id-jag` entry's people are the own ones, those
 * of `ownIssuer` included.
 */
export function idJagClaimsSayWhoseUser(
  claims: Readonly<Record<string, unknown>>,
  issuers: readonly AssertionGrantEntryFields[],
  ownIssuer: string | undefined,
): boolean {
  if (claims['gty'] !== JWT_BEARER_GRANT_TYPE || subjectIdIssuerOf(claims) !== undefined) return true;
  const entries = issuers.filter((entry): entry is IdJagGrantEntry => entry.profile === ID_JAG_PROFILE);
  return (
    entries.length > 0 &&
    entries.every(({ subjects, issuer }) => subjects === 'server' || normalizeIssuer(issuer) === ownIssuer)
  );
}

/**
 * The tenant `auth.tenant` (`tenant`) reads from the claims of an ID-JAG's access token, whichever claim it reads, when
 * the provider of `entry` may not name it: an entry with `tenants` names those, and one without them none, unless its
 * provider is `ownIssuer`. As for the `tenant` claim, `auth.issuerTenants` adds none.
 */
export function unlistedIdJagTenantOf(
  entry: IdJagGrantEntry,
  tokenClaims: Record<string, unknown>,
  { tenant, ownIssuer }: { tenant: TokenTenantOptions['tenant']; ownIssuer: string | undefined },
): string | undefined {
  const provider = normalizeIssuer(entry.issuer);
  const limited = entry.tenants === undefined && provider === ownIssuer ? undefined : provider;
  return tokenTenantOf(tokenClaims, { tenant, assertionGrants: { issuers: [entry] } }, limited).unlistedTenant;
}
