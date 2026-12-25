import { normalizeIssuer } from '../jwks/jwks.utils';
import { FILLED_IN_ISSUERS } from '../session/utils/in-process-caller';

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
  const isNamed = tokenIssuer !== '' && !FILLED_IN_ISSUERS.includes(tokenIssuer);
  return !isNamed && typeof signInIssuer === 'string' && signInIssuer !== '' ? signInIssuer : tokenIssuer;
}
