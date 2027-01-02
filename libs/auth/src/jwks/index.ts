/**
 * JWKS Module
 *
 * JSON Web Key Set management for JWT signing and verification.
 */

// Types
export type { JwksServiceOptions, ProviderVerifyRef, TokenVerifyFailure, VerifyResult } from './jwks.types';

// Service
export { JwksService, tokenVerifyFailureOf } from './jwks.service';
export { LocalTokenKeys } from './local-token-keys';
export type { LocalSigningKeyConfig } from './local-token-keys';

// Published key sets
export { holdsSecretKey, publicKeySetOf } from './public-key-set';

// Utils
export { trimSlash, normalizeIssuer, decodeJwtPayloadSafe, isOwnServerToken } from './jwks.utils';
