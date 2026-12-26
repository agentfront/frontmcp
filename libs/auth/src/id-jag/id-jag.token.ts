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

/** The `id-jag` entry a token names: its issuer, and which state of the entry it was (`idJagEntryKeys`). */
export interface IdJagEntryRef {
  issuer: string;
  entry: string;
}

/** The entry a token says it was issued under; undefined for a token that names none. */
export function idJagEntryOf(claims: Claims): IdJagEntryRef | undefined {
  const named = claims[ID_JAG_ENTRY_CLAIM];
  if (typeof named !== 'object' || named === null) return undefined;
  const { iss, entry } = named as Record<string, unknown>;
  return typeof iss === 'string' && typeof entry === 'string' ? { issuer: iss, entry } : undefined;
}

/** Who the access token of an ID-JAG names: their subject, who named it (`sub_id`), and what it says of them. */
export interface IdJagTokenPerson {
  sub: string;
  subjectId?: IssuerSubjectIdentifier | OpaqueSubjectIdentifier;
  profile: Claims;
}

/** The person of an ID-JAG as a user of the provider: `subject` is theirs after the entry's prefix. */
export function providersPerson(entry: IdJagGrantEntry, subject: string, asserted: Claims): IdJagTokenPerson {
  const { email, name, tenant } = asserted;
  return {
    sub: subject,
    ...(entry.subjects !== 'server' && {
      subjectId: issuerSubjectIdentifier(normalizeIssuer(entry.issuer), subject),
    }),
    profile: {
      ...(email !== undefined && { email }),
      ...(email !== undefined && isUnverifiedEmail(asserted) && { email_verified: false }),
      ...(name !== undefined && { name }),
      ...(tenant !== undefined && { tenant }),
    },
  };
}

/**
 * The person of an ID-JAG as the user of this server the host named, spelled as the token of their sign-in spells them:
 * by the issuer of their provider (`ownIssuer` is remote mode's), or as a subject this server named. What the ID-JAG
 * says of them is left out, since a rule may tell users apart by it; an email the host took over from it stays marked.
 */
export function hostsPerson(person: ResolvedPerson, ownIssuer: string | undefined, asserted: Claims): IdJagTokenPerson {
  const { sub, issuer = ownIssuer, email, name } = person;
  const isAsserted = email !== undefined && String(asserted['email']).toLowerCase() === email.toLowerCase();
  return {
    sub,
    subjectId: issuer === undefined ? serverSubjectIdentifier(sub) : issuerSubjectIdentifier(issuer, sub),
    profile: {
      ...(email !== undefined && { email }),
      ...(isAsserted && isUnverifiedEmail(asserted) && { email_verified: false }),
      ...(name !== undefined && { name }),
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
    // An entry that chose the tenant writes it itself, so what the ID-JAG named is not copied beside it
    ...(tenant ? { [tenant.claim]: tenant.value } : namedTenant !== undefined && { tenant: namedTenant }),
    ...(input.authorizedApps && { authorized_apps: [...input.authorizedApps] }),
    ...(input.dpopJkt !== undefined && { cnf: { jkt: input.dpopJkt } }),
    ...input.issuingServer,
  };
}

/**
 * Why the token of an `id-jag` entry could not carry its tenant (its `tenant`, one of its `audTenants`, or the one of its
 * `tenants` the provider names), naming the setting to change; undefined when it can. The claim must have no other
 * meaning, and `auth.tenant` must read the tenant back from it.
 */
export function idJagTenantSetupProblem(
  grants: AssertionGrantsOptions,
  tenant: TenantResolver | undefined,
  issuingServer: Claims,
  mapping?: AuthoritiesClaimsMapping,
): string | undefined {
  const claim = tenant === undefined ? undefined : wagTenantClaimFor(grants, tenant);
  for (const entry of grants.issuers.filter(isIdJagEntry)) {
    const label = `auth.assertionGrants entry '${entry.id ?? entry.issuer}'`;
    const chosen = entry.tenant === undefined ? Object.values(entry.audTenants ?? {}) : [entry.tenant];
    const named = entry.tenants ?? [];
    if (chosen.length + named.length === 0) continue;
    if (chosen.length > 0 && tenant === undefined) {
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
    if (tenant === undefined || claim === undefined) continue;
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
