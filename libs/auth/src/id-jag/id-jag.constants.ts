// The ID-JAG grant names, kept apart from the verifier so a server reads them without loading it (#948).
/** The grant a client redeems an ID-JAG with (RFC 7523). */
export const JWT_BEARER_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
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
