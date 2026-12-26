// Whose users the people of the `id-jag` entries are, and which tenants their provider may name.
import { ID_JAG_PROFILE, JWT_BEARER_GRANT_TYPE } from '../assertion-grants/assertion-grants.constants';
import { assertionGrantTenantsOf } from '../assertion-grants/assertion-grants.tenants';
import type { AssertionGrantEntryFields, IdJagGrantEntry } from '../assertion-grants/assertion-grants.types';
import { tokenTenantOf, type TokenTenantOptions } from '../authorities/authorities.context';
import { normalizeIssuer } from '../jwks/jwks.utils';
import { subjectIdIssuerOf } from '../utils/subject-identifier';

/**
 * Whether the claims of a token of this server say whose user its person is. The token of an ID-JAG names the provider
 * in `sub_id`, except where `subjects: 'server'` makes its people the server's own. So a `sub_id` that is missing says
 * it only when the people of every `id-jag` entry are the own ones, those of `ownIssuer` included.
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
 * The tenant `auth.tenant` reads from the claims of an ID-JAG's access token, whichever claim it reads, and whether the
 * server accepts the token, as its verification answers. The provider of `entry` names only the tenants of the entry,
 * and none without them, unless it is `ownIssuer`. As for the `tenant` claim, `auth.issuerTenants` adds none.
 */
export function idJagTokenTenantOf(
  entry: IdJagGrantEntry,
  tokenClaims: Record<string, unknown>,
  { ownIssuer, ...options }: Pick<TokenTenantOptions, 'tenant' | 'tenantRequired'> & { ownIssuer: string | undefined },
): ReturnType<typeof tokenTenantOf> {
  const provider = normalizeIssuer(entry.issuer);
  const limited = assertionGrantTenantsOf(entry) === undefined && provider === ownIssuer ? undefined : provider;
  return tokenTenantOf(tokenClaims, { ...options, assertionGrants: { issuers: [entry] } }, limited);
}
