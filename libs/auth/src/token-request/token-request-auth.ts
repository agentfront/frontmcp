/** How this process authenticates as an OAuth client in the token requests it sends (RFC 6749 section 2.3, RFC 7523). */
import { CLIENT_ASSERTION_SIGNING_ALGORITHMS } from '../cimd/cimd-client-assertion';
import { clientAssertionParams, ClientAuthenticationError, type SignClientAssertion } from './client-assertion';
import type { ClientAssertionKey } from './client-assertion-key';
import { clientCredentialsProblem, type TokenEndpointAuthMethod } from './client-credentials';

/** The client a token request is sent as: with one of the three credentials, or, with none, by its `clientId` alone. */
export interface TokenRequestClient {
  clientId: string;
  clientSecret?: string;
  clientKey?: ClientAssertionKey;
  signClientAssertion?: SignClientAssertion;
  /** Default: the one its credential and the server's metadata have in common. */
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
}

/** What an authorization server's metadata says about how a client authenticates at its token endpoint (RFC 8414). */
export interface TokenEndpointAuthMetadata {
  token_endpoint_auth_methods_supported?: unknown;
  token_endpoint_auth_signing_alg_values_supported?: unknown;
}

/** How a client authenticates at one server. */
export interface TokenRequestAuth {
  method: TokenEndpointAuthMethod | 'none';
  /** The algorithms that server takes for client assertions. */
  signingAlgorithms?: readonly string[];
}

/**
 * How `client` authenticates at the server with this metadata. Choose it before the first request that carries a
 * credential. A server that lists its methods gets no other one; one that lists none, or no algorithms, gets a client
 * assertion only when `tokenEndpointAuthMethod` says so. Without `metadata`, the configuration alone decides.
 * @throws ClientAuthenticationError when they have nothing in common
 */
export function chooseTokenRequestAuth(
  client: TokenRequestClient,
  metadata?: TokenEndpointAuthMetadata,
): TokenRequestAuth {
  const problem = clientCredentialsProblem(client);
  if (problem) throw new ClientAuthenticationError(`the client is not configured right: ${problem}`);
  const possible = methodsOf(client);
  const listed = metadata?.token_endpoint_auth_methods_supported;
  const method = Array.isArray(listed) ? possible.find((candidate) => listed.includes(candidate)) : possible[0];
  if (!method) {
    throw new ClientAuthenticationError(
      `the authorization server does not list ${possible.join(' or ')} for client authentication`,
    );
  }
  if (method !== 'private_key_jwt') return { method };

  const ours = client.clientKey ? [client.clientKey.algorithm] : CLIENT_ASSERTION_SIGNING_ALGORITHMS;
  const algorithms = metadata?.token_endpoint_auth_signing_alg_values_supported;
  const isSilent = metadata !== undefined && !(Array.isArray(listed) && Array.isArray(algorithms));
  if (isSilent && !client.tokenEndpointAuthMethod) {
    throw new ClientAuthenticationError(
      'the authorization server does not list private_key_jwt with its algorithms; set tokenEndpointAuthMethod to private_key_jwt if it takes client assertions',
    );
  }
  const signingAlgorithms = Array.isArray(algorithms) ? ours.filter((alg) => algorithms.includes(alg)) : ours;
  if (signingAlgorithms.length === 0) {
    throw new ClientAuthenticationError(
      `the authorization server does not list ${ours.join(' or ')} for client assertions`,
    );
  }
  return { method, signingAlgorithms };
}

/** Adds to one token request what authenticates `client`, the way `auth` says and no other. */
export async function authenticateTokenRequest(
  request: { headers: Record<string, string>; body: URLSearchParams },
  client: TokenRequestClient,
  auth: TokenRequestAuth & {
    /** The server's issuer, exactly as its metadata names it: the audience of a client assertion, which needs it. */
    issuer?: string;
  },
): Promise<void> {
  const { clientId, clientSecret = '', clientKey, signClientAssertion } = client;
  switch (auth.method) {
    case 'private_key_jwt': {
      const sign = clientKey?.sign ?? signClientAssertion;
      const { issuer, signingAlgorithms: allowedAlgorithms = CLIENT_ASSERTION_SIGNING_ALGORITHMS } = auth;
      if (!sign || !issuer) {
        throw new ClientAuthenticationError(
          'a client assertion needs the issuer of the authorization server it is for',
        );
      }
      const params = await clientAssertionParams(sign, { issuer, clientId, allowedAlgorithms });
      for (const [name, value] of Object.entries(params)) request.body.set(name, value);
      return;
    }
    case 'client_secret_post':
      request.body.set('client_id', clientId);
      request.body.set('client_secret', clientSecret);
      return;
    case 'client_secret_basic':
      request.headers['authorization'] =
        `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`)}`;
      return;
    case 'none':
      request.body.set('client_id', clientId);
  }
}

/** The methods the client's credential allows, the preferred one first. */
function methodsOf(client: TokenRequestClient): Array<TokenRequestAuth['method']> {
  if (client.tokenEndpointAuthMethod) return [client.tokenEndpointAuthMethod];
  if (client.clientKey || client.signClientAssertion) return ['private_key_jwt'];
  return client.clientSecret === undefined ? ['none'] : ['client_secret_basic', 'client_secret_post'];
}
