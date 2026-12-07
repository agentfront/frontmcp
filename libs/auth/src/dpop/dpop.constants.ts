/** The JWS algorithms a DPoP proof may use: asymmetric only, never `none` or a MAC (RFC 9449 §11.6). */
export const DPOP_SIGNING_ALGORITHMS = [
  'ES256',
  'ES384',
  'ES512',
  'PS256',
  'PS384',
  'PS512',
  'RS256',
  'RS384',
  'RS512',
  'EdDSA',
] as const;

export type DpopSigningAlgorithm = (typeof DPOP_SIGNING_ALGORITHMS)[number];

/** How far a proof's `iat` may be from now, in seconds: the ±5 minutes SEP-1932 allows at most. */
export const DPOP_PROOF_MAX_AGE_SECONDS = 300;
