import { IN_PROCESS_ISSUER, subjectIssuerOf, tenantOf } from '@frontmcp/auth';

export { issuerSubjectKey, issuerTenantSubjectKey, subjectIssuerOf } from '@frontmcp/auth';

/** The issuer that named the caller's subject (see {@link subjectIssuerOf}), or '' when the token names none. */
export function resolveIssuer(authInfo: Partial<Record<string, unknown>> | undefined): string {
  const user = asRecord(authInfo?.['user']) ?? asRecord(asRecord(authInfo?.['extra'])?.['user']);
  const issuer = user?.['iss'];
  const { principalIssuer, signInIssuer } = asRecord(authInfo?.['extra']) ?? {};
  return subjectIssuerOf(typeof issuer === 'string' ? issuer : '', principalIssuer, signInIssuer);
}

/**
 * What tells the callers a host names in-process apart: their issuer, tenant and subject, else their token; undefined
 * for nobody. A session id holds its hash, never the key.
 */
export function inProcessCallerKey(caller: object | undefined): string | undefined {
  const { user, extra, clientId, token } = asRecord(caller) ?? {};
  const subject = (asRecord(user) ?? asRecord(asRecord(extra)?.['user']))?.['sub'] || clientId;
  if (typeof subject === 'string' && subject !== '') {
    return JSON.stringify([resolveIssuer(asRecord(caller)) || IN_PROCESS_ISSUER, tenantOf(caller) ?? null, subject]);
  }
  return typeof token === 'string' && token !== '' ? token : undefined;
}

/** The value as a plain record, or undefined when it is not an object. */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}
