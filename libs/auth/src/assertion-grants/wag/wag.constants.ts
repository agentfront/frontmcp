// Workload Authorization Grant names and limits, apart from the verifier so schemas read them without loading it.

/**
 * The grant profile a server accepting Workload Authorization Grants lists in `authorization_grant_profiles_supported`.
 * @experimental
 */
export const WAG_GRANT_PROFILE = 'urn:ietf:params:oauth:grant-profile:wag';

/**
 * The token type identifier of a Workload Authorization Grant, for `requested_token_type` and `issued_token_type`.
 * @experimental
 */
export const WAG_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:wag';

/**
 * The `typ` header every Workload Authorization Grant carries, compared as RFC 7515 §4.1.9 says.
 * @experimental
 */
export const WAG_JWT_TYPE = 'oauth-wag+jwt';

/**
 * The asymmetric algorithms a Workload Authorization Grant may be signed with; never `none` or `HS*`.
 * @experimental
 */
export const WAG_SIGNING_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
  'Ed25519',
] as const;

/** @experimental */
export type WagSigningAlgorithm = (typeof WAG_SIGNING_ALGORITHMS)[number];

/**
 * The algorithms a key without its own `alg` is used with, when the entry names none.
 * @experimental
 */
export const WAG_DEFAULT_ALGORITHMS: readonly WagSigningAlgorithm[] = ['ES256', 'RS256'];

/** @experimental */
export const WAG_CLOCK_TOLERANCE_SECONDS = 30;

/** @experimental */
export const WAG_DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 300;

/** @experimental */
export const WAG_DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;

/** @experimental */
export const WAG_MAX_ACCESS_TOKEN_TTL_SECONDS = 3600;

/** @experimental */
export const WAG_DEFAULT_MAX_ASSERTION_LIFETIME_SECONDS = 300;

/** @experimental */
export const WAG_MAX_ASSERTION_LIFETIME_SECONDS = 300;

/**
 * The longest a `sub` or `jti` may be, in characters.
 * @experimental
 */
export const WAG_MAX_IDENTIFIER_LENGTH = 255;

/**
 * Claims an entry's `match` may not name: registered claims, display-only claims and the tenant hint.
 * @experimental
 */
export const WAG_RESERVED_MATCH_CLAIMS: readonly string[] = [
  'iss',
  'sub',
  'aud',
  'exp',
  'nbf',
  'iat',
  'jti',
  'scope',
  'nickname',
  'aud_tenant',
  'cnf',
];

/**
 * The most keys a WAG key set may hold.
 * @experimental
 */
export const WAG_MAX_KEYS = 20;

/** @experimental */
export const WAG_FETCH_TIMEOUT_MS = 5_000;

/** @experimental */
export const WAG_FETCH_MAX_BYTES = 65_536;

/**
 * How long fetched issuer metadata is used before it is fetched again.
 * @experimental
 */
export const WAG_METADATA_MAX_AGE_MS = 3_600_000;

/**
 * How long a fetched key set is used before it is fetched again.
 * @experimental
 */
export const WAG_KEY_SET_MAX_AGE_MS = 600_000;

/**
 * The shortest time between two key set fetches an unknown `kid` starts, per entry.
 * @experimental
 */
export const WAG_UNKNOWN_KID_COOLDOWN_MS = 30_000;

/** @experimental */
export const WAG_POLICY_TIMEOUT_MS = 2_000;
