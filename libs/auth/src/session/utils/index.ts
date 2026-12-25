/**
 * Session utilities
 */

export { TinyTtlCache } from './tiny-ttl-cache';
export {
  isJwt,
  getTokenSignatureFingerprint,
  deriveTypedUser,
  anonymousCallerClaims,
  extractBearerToken,
  type AnonymousCallerClaimsOptions,
} from './auth-token.utils';
export {
  authTimeOf,
  detectPrincipal,
  detectPrincipalForMode,
  isAuthPrincipal,
  PRINCIPAL_KIND_CLAIMS,
  resolvePrincipal,
  type AuthPrincipal,
  type PrincipalDetectionOptions,
  type PrincipalKind,
  type PrincipalResolver,
  type WorkloadPrincipal,
} from './principal';
export { reservePrincipalClaims } from './reserved-claims';
export {
  anonymousScopesOf,
  FILLED_IN_ISSUERS,
  IN_PROCESS_ISSUER,
  inProcessAuthInfo,
  type InProcessAuthInfo,
  type InProcessCaller,
} from './in-process-caller';
export {
  getKey,
  encryptJson,
  decryptSessionJson,
  isCanonicalBase64url,
  isCanonicalSessionId,
  safeDecrypt,
  resetCachedKey,
  isSessionSecretConfigured,
} from './session-crypto.utils';
