import type { IdJagGrantEntry } from '../assertion-grants/assertion-grants.types';
import { wagIssuerProblem } from '../assertion-grants/wag/wag.config';
import { isLoopbackRedirectUri } from '../utils/redirect-uri.utils';

/** HTTPS, or HTTP to a loopback host (a local identity provider): where an issuer's keys or token endpoint may be. */
export function isSecureIdJagUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'https:' || (protocol === 'http:' && isLoopbackRedirectUri(url));
  } catch {
    return false;
  }
}

/** Every reason an `id-jag` entry cannot be used, beyond its field types; empty when it can. */
export function idJagEntryProblems(entry: IdJagGrantEntry): string[] {
  // SAML people have another subject here than at the provider, which 'server' says is the same
  const samlProblems =
    entry.samlIssuer !== undefined && entry.subjects === 'server'
      ? ["samlIssuer and subjects: 'server' contradict each other"]
      : [];
  return [...keySourceProblems(entry), ...tenantProblems(entry), ...samlProblems];
}

/** The tenants that more than one `aud_tenant` value of an entry stands for. */
function sharedAudTenants({ audTenants = {} }: Pick<IdJagGrantEntry, 'audTenants'>): string[] {
  const tenants = Object.values(audTenants);
  return tenants.filter((tenant, index) => tenants.indexOf(tenant) !== index);
}

/**
 * Whether several `aud_tenant` values of an entry stand for `tenant`: one `sub` may then be a person in each of them, so
 * only `assertionGrants.resolvePerson` can say who somebody is.
 */
export function isSharedAudTenant(entry: Pick<IdJagGrantEntry, 'audTenants'>, tenant: string | undefined): boolean {
  return tenant !== undefined && sharedAudTenants(entry).includes(tenant);
}

/** Why an entry cannot be used without `assertionGrants.resolvePerson`; undefined when it can. */
export function idJagPersonProblem(entry: IdJagGrantEntry): string | undefined {
  if (entry.samlIssuer !== undefined) {
    return 'samlIssuer needs auth.assertionGrants.resolvePerson, which says who the person of a SAML NameID is';
  }
  const [shared] = sharedAudTenants(entry);
  if (shared === undefined) return undefined;
  return (
    `audTenants gives tenant '${shared}' to several aud_tenant values, where one subject may be several people; ` +
    'map each to a tenant of its own, or set auth.assertionGrants.resolvePerson'
  );
}

function keySourceProblems(entry: IdJagGrantEntry): string[] {
  const hasKeys = entry.jwks !== undefined || entry.jwksUri !== undefined;
  if (entry.discovery !== true) return hasKeys ? [] : ['entries need jwks, jwksUri or discovery: true'];
  if (hasKeys) return ['discovery: true finds the keys itself; leave out jwks and jwksUri'];
  if (!isSecureIdJagUrl(entry.issuer)) return ['discovery: true needs an https issuer, or http on a loopback host'];
  // The metadata must name the issuer byte for byte, so one that is not in its normalized form never matches
  const issuerProblem = wagIssuerProblem(entry.issuer, true, { production: false });
  return issuerProblem === undefined ? [] : [`issuer ${issuerProblem}`];
}

function tenantProblems({ tenant, audTenants, tenants }: IdJagGrantEntry): string[] {
  const settings = Object.entries({ tenant, audTenants, tenants }).filter(([, value]) => value !== undefined);
  if (settings.length > 1) {
    return [
      `${settings.map(([name]) => name).join(' and ')} contradict each other; set one of tenant, audTenants, tenants`,
    ];
  }
  if (audTenants === undefined) return [];
  const pairs = Object.entries(audTenants);
  if (pairs.length === 0) return ['audTenants must map at least one aud_tenant value'];
  const isBlank = pairs.some(([value, mapped]) => value === '' || mapped === '');
  return isBlank ? ['audTenants keys and tenants must not be empty'] : [];
}
