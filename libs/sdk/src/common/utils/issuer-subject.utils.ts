import { normalizeIssuer } from '@frontmcp/auth';

export { issuerSubjectKey, issuerTenantSubjectKey } from '@frontmcp/auth';

/** The issuer that named the caller's subject (see {@link subjectIssuerOf}), or '' when the token names none. */
export function resolveIssuer(authInfo: Partial<Record<string, unknown>> | undefined): string {
  const user = asRecord(authInfo?.['user']) ?? asRecord(asRecord(authInfo?.['extra'])?.['user']);
  const issuer = user?.['iss'];
  return subjectIssuerOf(typeof issuer === 'string' ? issuer : '', asRecord(authInfo?.['extra'])?.['principalIssuer']);
}

/** `principalIssuer` when it names another issuer than the token's `iss` (trailing slash aside), else that `iss`. */
export function subjectIssuerOf(tokenIssuer: string, principalIssuer: unknown): string {
  const namesAnotherIssuer =
    typeof principalIssuer === 'string' &&
    principalIssuer !== '' &&
    normalizeIssuer(principalIssuer) !== normalizeIssuer(tokenIssuer);
  return namesAnotherIssuer ? principalIssuer : tokenIssuer;
}

/** The value as a plain record, or undefined when it is not an object. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}
