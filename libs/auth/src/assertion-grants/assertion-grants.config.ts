// Pure checks of `auth.assertionGrants` entries, for the option schema and the verifiers alike: no verifier code here.
import { canonicalJson, sha256Base64url } from '@frontmcp/utils';

import {
  CLIENT_SUBJECT_NAMESPACE,
  GRANT_PROFILE_URN_PREFIX,
  ID_JAG_PROFILE,
  RESERVED_SUBJECT_NAMESPACES,
  WORKLOAD_SUBJECT_NAMESPACE,
} from './assertion-grants.constants';
import { assertionGrantTenantsOf } from './assertion-grants.tenants';
import type { AssertionGrantEntryFields, AssertionGrantKeySource } from './assertion-grants.types';

const ENTRY_ID = /^[a-z0-9-]{1,64}$/;

/** Whether `value` is a valid entry `id`: 1 to 64 lowercase letters, digits or hyphens. */
export function isAssertionGrantEntryId(value: string): boolean {
  return ENTRY_ID.test(value);
}

/** Whether a subject takes the workload namespace `wag:`, which only workload grants issue. */
export function isWorkloadSubject(subject: string): boolean {
  return subject.startsWith(WORKLOAD_SUBJECT_NAMESPACE);
}

/** Whether a subject is in a namespace no person signs in under: `wag:` (workloads) or `client:` (clients themselves). */
export function isReservedPersonSubject(subject: string): boolean {
  return isWorkloadSubject(subject) || subject.startsWith(CLIENT_SUBJECT_NAMESPACE);
}

/** The reserved namespace a subject prefix overlaps (one starts the other), or undefined. */
export function reservedNamespaceOverlap(prefix: string): string | undefined {
  return RESERVED_SUBJECT_NAMESPACES.find((namespace) => namespace.startsWith(prefix) || prefix.startsWith(namespace));
}

/** The key source an entry verifies with, as one comparable string: its `jwks` digest, its `jwksUri`, or discovery. */
export function assertionGrantKeySource(entry: AssertionGrantKeySource & { discovery?: boolean }): string {
  if (entry.jwks) return `jwks:${sha256Base64url(canonicalJson(entry.jwks))}`;
  if (entry.jwksUri === undefined && entry.discovery === true) return 'discovery';
  return `jwks-uri:${entry.jwksUri ?? ''}`;
}

/** The URNs `authorization_grant_profiles_supported` lists for these entries, one per profile. */
export function assertionGrantProfileUrns(entries: readonly AssertionGrantEntryFields[]): string[] {
  return [...new Set(entries.map((entry) => `${GRANT_PROFILE_URN_PREFIX}${entry.profile}`))];
}

/** How an entry is named in a startup message: its `id`, else its profile and issuer. */
function entryLabel(entry: AssertionGrantEntryFields): string {
  return entry.id ?? `${entry.profile} entry '${entry.issuer}'`;
}

/** Why two entries cannot be told apart by `id`, or undefined: ids are unique across entries. */
export function assertionGrantIdConflict(entries: readonly AssertionGrantEntryFields[]): string | undefined {
  const seen = new Set<string>();
  for (const { id } of entries) {
    if (id === undefined) continue;
    if (seen.has(id)) return `id '${id}' names more than one entry`;
    seen.add(id);
  }
  return undefined;
}

/** Why one assertion could reach two entries of one profile, or undefined: entries sharing an issuer each need a `match`. */
export function assertionGrantIssuerConflict(entries: readonly AssertionGrantEntryFields[]): string | undefined {
  for (const [index, entry] of entries.entries()) {
    const twin = entries.find(
      (other, at) =>
        at > index && other.profile === entry.profile && other.issuer === entry.issuer && !(entry.match && other.match),
    );
    if (twin) return `issuer '${entry.issuer}' has more than one ${entry.profile} entry`;
  }
  return undefined;
}

/** Why entries on one issuer could verify under different keys, or undefined: they name one identical key source. */
export function assertionGrantKeySourceConflict(entries: readonly AssertionGrantEntryFields[]): string | undefined {
  const sourceOf = new Map<string, { source: string; label: string }>();
  for (const entry of entries) {
    const source = assertionGrantKeySource(entry);
    const first = sourceOf.get(entry.issuer);
    if (first === undefined) {
      sourceOf.set(entry.issuer, { source, label: entryLabel(entry) });
    } else if (first.source !== source) {
      return `${first.label} and ${entryLabel(entry)} share issuer '${entry.issuer}' but not their keys; give them the same jwks, jwksUri or discovery`;
    }
  }
  return undefined;
}

/** Why a subject prefix could take another caller's subjects, or undefined: see the checks below. */
export function assertionGrantSubjectConflict(entries: readonly AssertionGrantEntryFields[]): string | undefined {
  const idJagEntries = entries.filter((entry) => entry.profile === ID_JAG_PROFILE);
  // With several id-jag entries, at most one goes without a prefix
  const unprefixed = idJagEntries.filter((entry) => !entry.subjectPrefix);
  if (idJagEntries.length > 1 && unprefixed.length > 1) {
    return 'with several id-jag entries, give each but one a subjectPrefix';
  }
  const prefixes = entries.map((entry) => entry.subjectPrefix ?? '').filter((prefix) => prefix !== '');
  // No prefix overlaps a reserved namespace or starts another entry's prefix
  for (const [index, prefix] of prefixes.entries()) {
    const reserved = reservedNamespaceOverlap(prefix);
    if (reserved !== undefined)
      return `subjectPrefix '${prefix}' overlaps the reserved subject namespace '${reserved}'`;
    const other = prefixes.find((candidate, at) => at !== index && candidate.startsWith(prefix));
    if (other !== undefined) return `subjectPrefix '${other}' starts with another entry's '${prefix}'`;
  }
  return undefined;
}

/** Why two `id-jag` entries could put their users in one tenant, or undefined: see the checks below. */
export function assertionGrantTenantConflict(entries: readonly AssertionGrantEntryFields[]): string | undefined {
  const idJagEntries = entries.filter((entry) => entry.profile === ID_JAG_PROFILE);
  // A tenant belongs to one organization: entries share it only when each names that same organization
  const namedBy = new Map<string, AssertionGrantEntryFields>();
  for (const entry of idJagEntries) {
    for (const tenant of assertionGrantTenantsOf(entry) ?? []) {
      const other = namedBy.get(tenant);
      if (other !== undefined && !isOfOneOrganization(other, entry)) {
        return (
          `tenant '${tenant}' is listed by both ${entryLabel(other)} and ${entryLabel(entry)}; ` +
          'when both are providers of one organization, give both the same organization'
        );
      }
      namedBy.set(tenant, entry);
    }
  }
  // Once an entry of another profile names a tenant, every id-jag entry names its own
  const namesTenant = entries.find(
    (entry) => entry.profile !== ID_JAG_PROFILE && (entry.tenant !== undefined || entry.audTenants !== undefined),
  );
  const unlisted = idJagEntries.find((entry) => assertionGrantTenantsOf(entry) === undefined);
  if (namesTenant && unlisted) {
    return `${entryLabel(namesTenant)} names a tenant, so every id-jag entry lists its tenants; ${entryLabel(unlisted)} lists none`;
  }
  return undefined;
}

/** Why two `id-jag` entries could name one person by SAML NameID, or undefined: a SAML issuer has one organization. */
export function assertionGrantSamlConflict(entries: readonly AssertionGrantEntryFields[]): string | undefined {
  const namedBy = new Map<string, AssertionGrantEntryFields>();
  for (const entry of entries) {
    if (entry.samlIssuer === undefined) continue;
    const other = namedBy.get(entry.samlIssuer);
    if (other !== undefined && !isOfOneOrganization(other, entry)) {
      return (
        `samlIssuer '${entry.samlIssuer}' is set by both ${entryLabel(other)} and ${entryLabel(entry)}; ` +
        'when both are providers of one organization, give both the same organization'
      );
    }
    namedBy.set(entry.samlIssuer, entry);
  }
  return undefined;
}

/** Whether two entries say that they are providers of the same organization; one that names none stands alone. */
function isOfOneOrganization(left: AssertionGrantEntryFields, right: AssertionGrantEntryFields): boolean {
  return left.organization !== undefined && left.organization === right.organization;
}

/** Why these entries cannot be used together, or undefined: the first refusal of the checks above. */
export function assertionGrantsConfigProblem(entries: readonly AssertionGrantEntryFields[]): string | undefined {
  return (
    assertionGrantIdConflict(entries) ??
    assertionGrantIssuerConflict(entries) ??
    assertionGrantKeySourceConflict(entries) ??
    assertionGrantSubjectConflict(entries) ??
    assertionGrantTenantConflict(entries) ??
    assertionGrantSamlConflict(entries)
  );
}
