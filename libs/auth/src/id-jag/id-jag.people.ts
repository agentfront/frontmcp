// Whose users the people of the `id-jag` entries are, and which tenants their provider may name.
import { ID_JAG_PROFILE, JWT_BEARER_GRANT_TYPE } from '../assertion-grants/assertion-grants.constants';
import { assertionGrantTenantsOf } from '../assertion-grants/assertion-grants.tenants';
import type { AssertionGrantEntryFields, IdJagGrantEntry } from '../assertion-grants/assertion-grants.types';
import { tokenTenantOf, type TokenTenantOptions } from '../authorities/authorities.context';
import { normalizeIssuer } from '../jwks/jwks.utils';
import type { ProviderIssuers } from '../session/grant-subject';
import { subjectIdOriginOf } from '../utils/subject-identifier';

/**
 * Whether the claims of a token of this server say whose user its person is. The token of an ID-JAG names the provider
 * in `sub_id`, or this server for a user `resolvePerson` named, except where `subjects: 'server'` makes its people the
 * server's own. So a `sub_id` that is missing says it only when the people of every `id-jag` entry are the own ones,
 * those of `ownIssuer` included.
 */
export function idJagClaimsSayWhoseUser(
  claims: Readonly<Record<string, unknown>>,
  issuers: readonly AssertionGrantEntryFields[],
  ownIssuer: string | undefined,
): boolean {
  if (claims['gty'] !== JWT_BEARER_GRANT_TYPE || subjectIdOriginOf(claims) !== undefined) return true;
  const entries = issuers.filter((entry): entry is IdJagGrantEntry => entry.profile === ID_JAG_PROFILE);
  return (
    entries.length > 0 &&
    entries.every(({ subjects, issuer }) => subjects === 'server' || normalizeIssuer(issuer) === ownIssuer)
  );
}

/**
 * The tenant `auth.tenant` reads from the claims of an ID-JAG's access token, whichever one it reads, and whether the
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

/** A provider people sign in through: the issuer it names them with (or its token endpoint), and any others. */
export interface SignInProvider extends ProviderIssuers {
  issuer: string | undefined;
}

/**
 * `issuer` as the sign-in at one of `providers` spells it, so the user `resolvePerson` names is the same caller there;
 * undefined when no provider names its people with it. One with `verifyIssuer: false` may name any, as the `iss` of the
 * ID token at sign-in; the host answers https ones.
 */
export function signInIssuerNamed(issuer: string, providers: readonly SignInProvider[]): string | undefined {
  const named = normalizeIssuer(issuer);
  const own = providers.find((provider) => provider.issuer !== undefined && normalizeIssuer(provider.issuer) === named);
  if (own) return own.issuer;
  const isNamed = providers.some(
    ({ additionalIssuers = [], verifyIssuer }) =>
      additionalIssuers.some((other) => normalizeIssuer(other) === named) ||
      (verifyIssuer === false && URL.canParse(named) && new URL(named).protocol === 'https:'),
  );
  return isNamed ? named : undefined;
}
