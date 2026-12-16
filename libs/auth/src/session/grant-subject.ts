import { normalizeIssuer } from '../jwks/jwks.utils';
import type { SubjectOrigin } from './authorization.store';

/** Who named a grant's subject, as a stored code or refresh token records it. */
export interface GrantSubject {
  subjectIssuer?: string;
  subjectOrigin?: SubjectOrigin;
}

/** What tells who named the subject of a grant stored without it: the server's mode and its upstream providers. */
export type GrantSubjectPolicy =
  | { mode: 'remote'; providerIssuer: string | undefined; providerNamesOtherIssuers: boolean }
  | { mode: 'local'; hasProviders: boolean };

/** The issuers a provider accepts besides its own: `additionalIssuers`, or any with `verifyIssuer: false`. */
export interface ProviderIssuers {
  additionalIssuers?: string[];
  verifyIssuer?: boolean;
}

/** Whether a provider's users may be named by an issuer other than its own (`providerIssuer`). */
export function providerNamesOtherIssuers(provider: ProviderIssuers, providerIssuer: string | undefined): boolean {
  if (provider.verifyIssuer === false) return true;
  return (provider.additionalIssuers ?? []).some((issuer) => normalizeIssuer(issuer) !== providerIssuer);
}

/** Who named a stored grant's subject, or `'sign_in_again'` when the grant cannot tell and its user signs in again. */
export function grantSubjectOf(grant: GrantSubject, policy: GrantSubjectPolicy): GrantSubject | 'sign_in_again' {
  if (grant.subjectIssuer !== undefined) return { subjectIssuer: grant.subjectIssuer, subjectOrigin: 'issuer' };
  if (policy.mode === 'remote') {
    if (policy.providerNamesOtherIssuers) return 'sign_in_again';
    return { subjectIssuer: policy.providerIssuer, subjectOrigin: 'issuer' };
  }
  if (grant.subjectOrigin !== undefined) return { subjectOrigin: grant.subjectOrigin };
  return policy.hasProviders ? 'sign_in_again' : {};
}
