import { IN_PROCESS_ISSUER, normalizeIssuer } from '@frontmcp/auth';

export { issuerSubjectKey, issuerTenantSubjectKey } from '@frontmcp/auth';

/** The issuer that named the caller's subject (see {@link subjectIssuerOf}), or '' when the token names none. */
export function resolveIssuer(authInfo: Partial<Record<string, unknown>> | undefined): string {
  const user = asRecord(authInfo?.['user']) ?? asRecord(asRecord(authInfo?.['extra'])?.['user']);
  const issuer = user?.['iss'];
  const { principalIssuer, signInIssuer } = asRecord(authInfo?.['extra']) ?? {};
  return subjectIssuerOf(typeof issuer === 'string' ? issuer : '', principalIssuer, signInIssuer);
}

/**
 * The issuer that named a caller's subject, from the `iss` of their token and two fields of `authInfo.extra`:
 *
 * - `principalIssuer`, when it is another issuer than that `iss` (trailing slash aside);
 * - `signInIssuer`, for one of the scope's own users whose claims name no issuer, as an in-process client's do;
 * - else that `iss`.
 */
export function subjectIssuerOf(tokenIssuer: string, principalIssuer: unknown, signInIssuer?: unknown): string {
  if (typeof principalIssuer === 'string') {
    const isAnother = principalIssuer !== '' && normalizeIssuer(principalIssuer) !== normalizeIssuer(tokenIssuer);
    return isAnother ? principalIssuer : tokenIssuer;
  }
  const isNamed = tokenIssuer !== '' && tokenIssuer !== IN_PROCESS_ISSUER;
  return !isNamed && typeof signInIssuer === 'string' && signInIssuer !== '' ? signInIssuer : tokenIssuer;
}

/** The value as a plain record, or undefined when it is not an object. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}
