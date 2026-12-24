// The names every JWT authorization grant profile shares, kept apart from the verifiers so a schema reads them alone.

/** The grant a client redeems a JWT authorization grant with (RFC 7523). */
export const JWT_BEARER_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:jwt-bearer';

/** What precedes an entry's `profile` in the URNs listed in `authorization_grant_profiles_supported`. */
export const GRANT_PROFILE_URN_PREFIX = 'urn:ietf:params:oauth:grant-profile:';

/** The profile of Identity Assertion JWT Authorization Grants (ID-JAG, SEP-990). */
export const ID_JAG_PROFILE = 'id-jag';

/**
 * The profile of Workload Authorization Grants (WAG, MCP Workload Identity Federation).
 * @experimental
 */
export const WAG_PROFILE = 'wag';

/** The longest assertion the token endpoint reads, in characters. */
export const MAX_ASSERTION_LENGTH = 16_384;

/** The namespace of workload subjects (`wag:<entry id>:<sub>`): no person or ID-JAG subject starts with it. */
export const WORKLOAD_SUBJECT_NAMESPACE = 'wag:';

/** The namespace of the subjects of clients that act for themselves (`client:<client id>`, `client_credentials`). */
export const CLIENT_SUBJECT_NAMESPACE = 'client:';

/** The subject namespaces of other callers and stores: no entry's subject prefix may overlap one. */
export const RESERVED_SUBJECT_NAMESPACES: readonly string[] = [
  'anon:',
  CLIENT_SUBJECT_NAMESPACE,
  'principal:',
  'issuer-principal:',
  'tenant-principal:',
  WORKLOAD_SUBJECT_NAMESPACE,
];
