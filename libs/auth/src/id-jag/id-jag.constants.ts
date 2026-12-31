// The ID-JAG grant names, kept apart from the verifier so a server reads them without loading it (#948).
/** The grant profile an authorization server that accepts ID-JAGs advertises in `authorization_grant_profiles_supported`. */
export const ID_JAG_GRANT_PROFILE = 'urn:ietf:params:oauth:grant-profile:id-jag';
/** The `requested_token_type` of the token exchange that asks an identity provider for an ID-JAG. */
export const ID_JAG_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:id-jag';
/** The `typ` header every ID-JAG carries. */
export const ID_JAG_JWT_TYPE = 'oauth-id-jag+jwt';
/** The token exchange grant (RFC 8693). */
export const TOKEN_EXCHANGE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:token-exchange';
/** The `subject_token_type` of an OpenID Connect ID token (RFC 8693 §3). */
export const ID_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:id_token';
/** The claim in which a token issued for an ID-JAG names the entry it was issued under: `{ iss, entry }`. */
export const ID_JAG_ENTRY_CLAIM = 'id_jag';
/** How long an access token issued for an ID-JAG lives, in seconds, unless its entry says less. */
export const ID_JAG_MAX_ACCESS_TOKEN_TTL_SECONDS = 3600;
/** The longest an ID-JAG may live, in seconds, unless its entry says otherwise. */
export const ID_JAG_DEFAULT_MAX_ASSERTION_LIFETIME_SECONDS = 600;
/** The most `maxAssertionLifetimeSeconds` may allow. */
export const ID_JAG_MAX_ASSERTION_LIFETIME_SECONDS = 3600;
/** The longest `iss` that `assertionGrants.resolveIssuer` is asked about. */
export const ID_JAG_MAX_ISSUER_LENGTH = 512;
/** The longest entity ID of a SAML issuer (SAML 2.0 core §8.3.6), and the longest of any other member of a NameID. */
export const ID_JAG_MAX_SAML_LENGTH = 1024;
/** How long an entry `assertionGrants.resolveIssuer` answered is kept, so when a removed one ends. */
export const ID_JAG_KNOWN_ISSUER_TTL_MS = 60_000;
/** How long an issuer `assertionGrants.resolveIssuer` does not know is not asked for again. */
export const ID_JAG_UNKNOWN_ISSUER_TTL_MS = 10_000;
/** How long `assertionGrants.resolveIssuer` and `resolvePerson` may take. */
export const ID_JAG_RESOLVER_TIMEOUT_MS = 5000;
/** Clock skew allowed each way when an ID-JAG's times are checked, in seconds. */
export const ID_JAG_CLOCK_TOLERANCE_SECONDS = 30;
