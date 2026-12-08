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
  detectPrincipal,
  detectPrincipalForMode,
  isAuthPrincipal,
  PRINCIPAL_KIND_CLAIMS,
  resolvePrincipal,
  type AuthPrincipal,
  type PrincipalKind,
  type PrincipalResolver,
} from './principal';
export { reservePrincipalClaims } from './reserved-claims';
export {
  anonymousScopesOf,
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
