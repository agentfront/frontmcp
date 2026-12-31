/** How this process authenticates as an OAuth client in the token requests it sends (RFC 6749 section 2.3, RFC 7523). */
import type { ClientAssertionKey, TokenEndpointAuthMetadata } from './client-assertion-key';

/** The client a token request is sent as: with a secret, with a key, or, with neither, by its `clientId` alone. */
export interface TokenRequestClient {
  clientId: string;
  clientSecret?: string;
  clientKey?: ClientAssertionKey;
}

/** The authorization server a token request goes to. */
export interface TokenRequestServer {
  /** Its issuer, exactly as its metadata names it: the audience of a client assertion. Needed with a `clientKey`. */
  issuer?: string;
  /** Whether the secret goes in the body (see {@link takesSecretInBody}), not in an `Authorization: Basic` header. */
  secretInBody?: boolean;
}

/** Whether a server supports `client_secret_post` and not `client_secret_basic`, by its metadata. */
export function takesSecretInBody(metadata: TokenEndpointAuthMetadata | undefined): boolean {
  const methods = metadata?.token_endpoint_auth_methods_supported;
  if (!Array.isArray(methods)) return false;
  return !methods.includes('client_secret_basic') && methods.includes('client_secret_post');
}

/** Adds to one token request what authenticates `client` at `server`: exactly one way. */
export async function authenticateTokenRequest(
  request: { headers: Record<string, string>; body: URLSearchParams },
  client: TokenRequestClient,
  server: TokenRequestServer = {},
): Promise<void> {
  const { clientId, clientSecret, clientKey } = client;
  if (clientSecret !== undefined && clientKey !== undefined) {
    throw new Error('A client authenticates with clientSecret or with clientKey, not with both');
  }
  if (clientKey) {
    if (!server.issuer) throw new Error('clientKey needs the issuer of the authorization server it authenticates at');
    const params = await clientKey.authenticationParams(clientId, server.issuer);
    for (const [name, value] of Object.entries(params)) request.body.set(name, value);
  } else if (!clientSecret) {
    request.body.set('client_id', clientId);
  } else if (server.secretInBody) {
    request.body.set('client_id', clientId);
    request.body.set('client_secret', clientSecret);
  } else {
    request.headers['authorization'] =
      `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`)}`;
  }
}
