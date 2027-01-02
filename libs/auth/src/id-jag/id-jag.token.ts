// The access token an ID-JAG is redeemed for: its claims, its tenant, and the entry it stays tied to.
import { base64urlEncode, canonicalJson, hkdfSha256, hmacSha256 } from '@frontmcp/utils';

import { ID_JAG_PROFILE, JWT_BEARER_GRANT_TYPE } from '../assertion-grants/assertion-grants.constants';
import type {
  AssertionGrantEntryFields,
  AssertionGrantsOptions,
  IdJagGrantEntry,
  ResolvedPerson,
} from '../assertion-grants/assertion-grants.types';
import { otherMeaningOf } from '../assertion-grants/tenant-claim';
import { wagTenantFor } from '../assertion-grants/wag/wag.claims';
import { wagTenantClaimFor } from '../assertion-grants/wag/wag.setup';
import { resolveTenant, type TenantResolver } from '../authorities/authorities.context';
import type { AuthoritiesClaimsMapping } from '../authorities/authorities.profiles';
import { normalizeIssuer } from '../jwks/jwks.utils';
import { isUnverifiedEmail } from '../utils/sign-in-claims';
import {
  issuerSubjectIdentifier,
  serverSubjectIdentifier,
  SUBJECT_ID_CLAIM,
  type IssuerSubjectIdentifier,
  type OpaqueSubjectIdentifier,
} from '../utils/subject-identifier';
import type { AssertedActor, AssertedSignIn } from './id-jag.claims';
import { ID_JAG_ENTRY_CLAIM } from './id-jag.constants';

type Claims = Readonly<Record<string, unknown>>;

/** Whether an entry is one of the `id-jag` profile. */
export function isIdJagEntry(entry: AssertionGrantEntryFields): entry is IdJagGrantEntry {
  return entry.profile === ID_JAG_PROFILE;
}

/**
 * The tenant an entry puts the person of an ID-JAG in, or a refusal. The entry decides: its `tenant`, or the one
 * `audTenants` maps `aud_tenant` to (undefined for an entry with neither). An `aud_tenant` the entry does not know is
 * refused, and so is a `tenant` claim that names another tenant than the entry's, or one its `tenants` do not list.
 */
export function idJagTenantFor(
  entry: Pick<IdJagGrantEntry, 'tenant' | 'audTenants' | 'tenants'>,
  claims: Claims,
): { tenant: string | undefined } | { refusal: 'wrong_tenant' } {
  const refused = { refusal: 'wrong_tenant' } as const;
  const chosen = wagTenantFor(entry, claims);
  if ('refusal' in chosen) return refused;
  const { aud_tenant: audTenant, tenant: named } = claims;
  if (audTenant !== undefined && entry.audTenants === undefined && audTenant !== entry.tenant) return refused;
  if (named === undefined) return chosen;
  const mayName = chosen.tenant === undefined ? (entry.tenants ?? []) : [chosen.tenant];
  return typeof named === 'string' && mayName.includes(named) ? chosen : refused;
}

/** Names the state of an entry in its tokens, see {@link idJagEntryKeys}. */
export type IdJagEntryKeyOf = (entry: IdJagGrantEntry) => string;

/** What the key of the entries' names is derived for, so it is no other key of the server. */
const ENTRY_KEY_LABEL = 'frontmcp/id-jag-entry';

/**
 * Names each state of an entry under `secret`, the server's own (`JWT_SECRET`), which every instance has: the holder of
 * a token cannot tell from the name what the entry says.
 */
export function idJagEntryKeys(secret: Uint8Array): IdJagEntryKeyOf {
  const encoder = new TextEncoder();
  const key = hkdfSha256(secret, new Uint8Array(0), encoder.encode(ENTRY_KEY_LABEL), 32);
  return (entry) => base64urlEncode(hmacSha256(key, encoder.encode(entryState(entry))));
}

/**
 * What tells one state of an entry from another: everything that decides whom it names and what their tokens may do.
 * Its `id` (a name for logs) and its two lifetimes are left out, and lists count in any order.
 */
function entryState(entry: IdJagGrantEntry): string {
  const { id: _id, accessTokenTtlSeconds: _ttl, maxAssertionLifetimeSeconds: _lifetime, ...settings } = entry;
  const { jwks, tenants, apps, subjects = 'provider', subjectPrefix = '' } = settings;
  const inAnyOrder = (values: readonly unknown[] | undefined) => values?.map((value) => canonicalJson(value)).sort();
  return canonicalJson({
    ...settings,
    jwks: inAnyOrder(jwks?.keys),
    tenants: inAnyOrder(tenants),
    apps: inAnyOrder(apps),
    subjects,
    subjectPrefix,
  });
}

/** Who the access token of an ID-JAG names: their subject, who named it (`sub_id`), and what it says of them. */
export interface IdJagTokenPerson {
  sub: string;
  subjectId?: IssuerSubjectIdentifier | OpaqueSubjectIdentifier;
  profile: Claims;
}

/** The person of an ID-JAG as a user of the provider: `subject` is theirs after the entry's prefix. */
export function providersPerson(
  entry: IdJagGrantEntry,
  subject: string,
  asserted: Claims,
  signIn: AssertedSignIn = {},
): IdJagTokenPerson {
  const { email, name, tenant } = asserted;
  return {
    sub: subject,
    ...(entry.subjects !== 'server' && {
      subjectId: issuerSubjectIdentifier(normalizeIssuer(entry.issuer), subject),
    }),
    profile: {
      ...(email !== undefined && { email }),
      ...(email !== undefined && isUnverifiedEmail(asserted, entry) && { email_verified: false }),
      ...(name !== undefined && { name }),
      ...(tenant !== undefined && { tenant }),
      ...signIn,
    },
  };
}

/**
 * The person of an ID-JAG as the user of this server the host named, spelled as the token of their sign-in spells them:
 * by the issuer of their provider (`ownIssuer` is remote mode's), or as a subject this server named. What the ID-JAG
 * says of them is left out, since a rule may tell users apart by it; an email the host took over from it stays marked.
 * So is how they signed in, unless the host keeps it: a rule would take the provider's word for the host's own user.
 */
export function hostsPerson(
  entry: Pick<IdJagGrantEntry, 'verifiesEmail'>,
  person: ResolvedPerson,
  ownIssuer: string | undefined,
  asserted: Claims,
  signIn: AssertedSignIn = {},
): IdJagTokenPerson {
  const { sub, issuer = ownIssuer, email, name, keepSignIn } = person;
  const isAsserted = email !== undefined && String(asserted['email']).toLowerCase() === email.toLowerCase();
  return {
    sub,
    subjectId: issuer === undefined ? serverSubjectIdentifier(sub) : issuerSubjectIdentifier(issuer, sub),
    profile: {
      ...(email !== undefined && { email }),
      ...(isAsserted && isUnverifiedEmail(asserted, entry) && { email_verified: false }),
      ...(name !== undefined && { name }),
      ...(keepSignIn === true && signIn),
    },
  };
}

/** What the access token of an ID-JAG is built from; nothing else reaches it. */
export interface IdJagTokenInput {
  entry: IdJagGrantEntry;
  /** The name of the entry's state, see {@link idJagEntryKeys}. */
  entryKey: string;
  person: IdJagTokenPerson;
  clientId: string;
  scopes: readonly string[];
  /** Who acts for the person. It never says who the token names, whoever named the person. */
  actor?: AssertedActor;
  /** The tenant the entry chose, and the claim it is written to. */
  tenant?: { claim: string; value: string };
  dpopJkt?: string;
  /** The apps the token reaches, when incremental authorization is on. */
  authorizedApps?: readonly string[];
  /** The issuing-server claim (`issuingServerClaim`), when the server has a name. */
  issuingServer?: Claims;
}

/** The claims of an ID-JAG's access token, apart from `iss`, `aud`, `iat`, `exp` and `jti`. */
export function idJagAccessTokenClaims(input: IdJagTokenInput): Record<string, unknown> {
  const { entry, entryKey, person, tenant } = input;
  const { tenant: namedTenant, ...profile } = person.profile;
  return {
    sub: person.sub,
    ...(person.subjectId && { [SUBJECT_ID_CLAIM]: person.subjectId }),
    client_id: input.clientId,
    gty: JWT_BEARER_GRANT_TYPE,
    [ID_JAG_ENTRY_CLAIM]: { iss: entry.issuer, entry: entryKey },
    scope: input.scopes.join(' '),
    ...profile,
    ...(input.actor && { act: input.actor }),
    // An entry that chose the tenant writes it itself, so what the ID-JAG named is not copied beside it
    ...(tenant ? { [tenant.claim]: tenant.value } : namedTenant !== undefined && { tenant: namedTenant }),
    ...(input.authorizedApps && { authorized_apps: [...input.authorizedApps] }),
    ...(input.dpopJkt !== undefined && { cnf: { jkt: input.dpopJkt } }),
    ...input.issuingServer,
  };
}

/** The claims of a token that the identity provider fills with its own words, besides who the person is. */
const PROVIDER_CLAIMS = ['act', 'acr', 'amr', 'auth_time'];

function isProviderClaim(path: string): boolean {
  return PROVIDER_CLAIMS.some((claim) => path === claim || path.startsWith(`${claim}.`));
}

/** What `authorities.claimsMapping` must not read from a claim the identity provider fills. */
const MAPPED_BY_THE_SERVER = ['roles', 'permissions', 'userId', 'tenantId'] as const;

/** Why a tenant, or what `authorities.claimsMapping` reads, would be the word of an identity provider. */
function providerClaimProblem(tenantClaim = '', mapping?: AuthoritiesClaimsMapping): string | undefined {
  if (isProviderClaim(tenantClaim)) {
    return `Tokens issued for an ID-JAG cannot carry their tenant in '${tenantClaim}', a claim the identity provider fills`;
  }
  const mapped = MAPPED_BY_THE_SERVER.find((name) => isProviderClaim(mapping?.[name] ?? ''));
  if (mapped === undefined) return undefined;
  return (
    `authorities.claimsMapping.${mapped} reads '${mapping?.[mapped]}', which the identity providers of ` +
    'auth.assertionGrants fill: they would say what a person may do, or who they are'
  );
}

/**
 * Why the token of an `id-jag` entry could not carry its tenant (its `tenant`, one of its `audTenants`, or the one of its
 * `tenants` the provider names), naming the setting to change; undefined when it can. An entry with one of them needs
 * `auth.tenant`: without it nothing reads the tenant, which is part of who a person is. The claim must have no other
 * meaning, and `auth.tenant` must read the tenant back from it. Nor may `authorities.claimsMapping` (`mapping`) read a
 * role, a permission, the user or the tenant from what the identity provider says of a sign-in or an actor.
 */
export function idJagTenantSetupProblem(
  grants: AssertionGrantsOptions,
  tenant: TenantResolver | undefined,
  issuingServer: Claims,
  mapping?: AuthoritiesClaimsMapping,
): string | undefined {
  const claim = wagTenantClaimFor(grants, tenant);
  const redeemsIdJags = grants.resolveIssuer !== undefined || grants.issuers.some(isIdJagEntry);
  const providersWord = redeemsIdJags ? providerClaimProblem(claim, mapping) : undefined;
  if (providersWord !== undefined) return providersWord;
  for (const entry of grants.issuers.filter(isIdJagEntry)) {
    const label = `auth.assertionGrants entry '${entry.id ?? entry.issuer}'`;
    const chosen = entry.tenant === undefined ? Object.values(entry.audTenants ?? {}) : [entry.tenant];
    const named = entry.tenants ?? [];
    if (chosen.length + named.length === 0) continue;
    if (tenant === undefined) {
      return `${label} names a tenant, so auth.tenant must name the claim that carries it`;
    }
    if (chosen.length > 0 && claim === undefined) {
      return 'auth.tenant is a function, so auth.assertionGrants.tenantClaim must name the claim tokens carry the tenant in';
    }
    // The tenant a provider names is in `tenant` where no setting names a claim for it
    const otherMeaning = otherMeaningOf(claim ?? 'tenant', mapping);
    if (otherMeaning !== undefined) {
      return `Tokens issued for an ID-JAG cannot carry their tenant in '${claim ?? 'tenant'}', ${otherMeaning}`;
    }
    if (claim === undefined) continue;
    // A function may read the tenants a provider names from another claim, such as the domain of `email`
    const values = typeof tenant === 'string' ? [...chosen, ...named] : chosen;
    const unread = values.find((value) => !readsBack(entry, { claim, value }, tenant, issuingServer));
    if (unread !== undefined) {
      return `auth.tenant does not read the tenant of ${label} back from the claim '${claim}' of its tokens`;
    }
  }
  return undefined;
}

/** Whether `auth.tenant` reads the tenant back from a sample token that carries it. */
function readsBack(
  entry: IdJagGrantEntry,
  carried: { claim: string; value: string },
  tenant: TenantResolver,
  issuingServer: Claims,
): boolean {
  const sample = idJagAccessTokenClaims({
    entry,
    entryKey: '',
    person: providersPerson(entry, 'startup-check', {}),
    clientId: 'startup-check',
    scopes: [],
    tenant: carried,
    issuingServer,
  });
  try {
    return resolveTenant(sample, tenant) === carried.value;
  } catch {
    return false;
  }
}
