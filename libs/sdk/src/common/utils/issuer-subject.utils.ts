import { subjectIssuerOf } from '@frontmcp/auth';

export { issuerSubjectKey, issuerTenantSubjectKey, subjectIssuerOf } from '@frontmcp/auth';

/** The issuer that named the caller's subject (see {@link subjectIssuerOf}), or '' when the token names none. */
export function resolveIssuer(authInfo: Partial<Record<string, unknown>> | undefined): string {
  const user = asRecord(authInfo?.['user']) ?? asRecord(asRecord(authInfo?.['extra'])?.['user']);
  const issuer = user?.['iss'];
  const { principalIssuer, signInIssuer } = asRecord(authInfo?.['extra']) ?? {};
  return subjectIssuerOf(typeof issuer === 'string' ? issuer : '', principalIssuer, signInIssuer);
}

/** The value as a plain record, or undefined when it is not an object. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}
