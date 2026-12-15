import { isLoopbackRedirectUri } from '../utils/redirect-uri.utils';
import type { IdJagIssuerConfig } from './id-jag';

/** HTTPS, or HTTP to a loopback host (a local identity provider): where an issuer's keys or token endpoint may be. */
export function isSecureIdJagUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'https:' || (protocol === 'http:' && isLoopbackRedirectUri(url));
  } catch {
    return false;
  }
}

/**
 * Why two issuers could name the same access-token subject, or undefined: with several issuers, at most one goes
 * without a `subjectPrefix`, and no prefix starts another.
 */
export function idJagSubjectOverlap(issuers: readonly IdJagIssuerConfig[]): string | undefined {
  if (issuers.length < 2) return undefined;
  const prefixes = issuers.map((issuer) => issuer.subjectPrefix ?? '');
  if (prefixes.filter((prefix) => prefix === '').length > 1) {
    return 'with several issuers, give each but one a subjectPrefix';
  }
  const named = prefixes.filter((prefix) => prefix !== '');
  for (const [index, prefix] of named.entries()) {
    const other = named.find((candidate, at) => at !== index && candidate.startsWith(prefix));
    if (other !== undefined) return `subjectPrefix '${other}' starts with another issuer's '${prefix}'`;
  }
  return undefined;
}

/** Why two issuers could put their users in one tenant, or undefined: no tenant is listed by more than one issuer. */
export function idJagTenantOverlap(issuers: readonly IdJagIssuerConfig[]): string | undefined {
  const listedBy = new Map<string, string>();
  for (const { issuer, tenants = [] } of issuers) {
    for (const tenant of new Set(tenants)) {
      const other = listedBy.get(tenant);
      if (other !== undefined) return `tenant '${tenant}' is listed by both '${other}' and '${issuer}'`;
      listedBy.set(tenant, issuer);
    }
  }
  return undefined;
}
