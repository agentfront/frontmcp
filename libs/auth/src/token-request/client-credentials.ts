/** The ways a client of an authorization server can authenticate at its token endpoint (RFC 6749 section 2.3). */
export const TOKEN_ENDPOINT_AUTH_METHODS = ['client_secret_basic', 'client_secret_post', 'private_key_jwt'] as const;

export type TokenEndpointAuthMethod = (typeof TOKEN_ENDPOINT_AUTH_METHODS)[number];

/** Why a client cannot have these credentials and this method together, or undefined. */
export function clientCredentialsProblem(client: {
  clientSecret?: unknown;
  clientKey?: unknown;
  signClientAssertion?: unknown;
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
}): string | undefined {
  const { clientSecret, clientKey, signClientAssertion, tokenEndpointAuthMethod: method } = client;
  const signs = clientKey !== undefined || signClientAssertion !== undefined;
  if ([clientSecret, clientKey, signClientAssertion].filter((credential) => credential !== undefined).length > 1) {
    return 'it takes only one of clientSecret, clientKey and signClientAssertion';
  }
  if (method === 'private_key_jwt' && !signs) {
    return 'tokenEndpointAuthMethod private_key_jwt needs clientKey or signClientAssertion';
  }
  if (method !== undefined && method !== 'private_key_jwt' && clientSecret === undefined) {
    return `tokenEndpointAuthMethod ${method} needs clientSecret`;
  }
  return undefined;
}
