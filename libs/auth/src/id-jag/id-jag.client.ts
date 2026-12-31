/**
 * The client half of Enterprise-Managed Authorization (SEP-990): exchange the user's ID token for an ID-JAG at the
 * enterprise identity provider (RFC 8693), then redeem the ID-JAG for an access token at the MCP server's
 * authorization server (RFC 7523).
 */
import { fetchWithoutRedirect } from '@frontmcp/utils';

import { JWT_BEARER_GRANT_TYPE } from '../assertion-grants/assertion-grants.constants';
import { readTokenAnswer, TOKEN_ANSWER_TIMEOUT_MS } from '../utils/token-answer';
import { isSecureIdJagUrl } from './id-jag.config';
import { ID_JAG_TOKEN_TYPE, ID_TOKEN_TYPE, TOKEN_EXCHANGE_GRANT_TYPE } from './id-jag.constants';

/** How a client authenticates at a token endpoint: `client_secret_basic` with a secret, else its `client_id` only. */
export interface TokenEndpointClient {
  /** An https URL, or http on a loopback host. Redirects are not followed. */
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  /** Replaces the global `fetch`. */
  fetch?: typeof fetch;
}

export interface IdJagRequest extends TokenEndpointClient {
  /** The user's ID token from single sign-on at the identity provider. */
  idToken: string;
  /** The issuer identifier of the MCP server's authorization server. */
  audience: string;
  /** The MCP server's resource identifier (RFC 9728). */
  resource?: string;
  scope?: string;
}

export interface IdJagRedemption extends TokenEndpointClient {
  /** The ID-JAG the identity provider issued: redeem it once, and ask for a new one after any failure. */
  assertion: string;
  /** The MCP server's resource identifier (RFC 9728). */
  resource?: string;
  scope?: string;
  /** Extra headers, such as a `DPoP` proof. */
  headers?: Record<string, string>;
}

/** A token endpoint's success response. */
export interface TokenEndpointResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
  scope?: string;
  issued_token_type?: string;
}

/** A token endpoint refused the request; `error` is its OAuth error code. */
export class TokenEndpointError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    readonly errorDescription?: string,
  ) {
    super(`The token endpoint answered ${status} ${error}${errorDescription ? `: ${errorDescription}` : ''}`);
    this.name = 'TokenEndpointError';
  }
}

/** Ask the enterprise identity provider for an ID-JAG for the MCP server's authorization server (SEP-990 §4). */
export async function requestIdJag(request: IdJagRequest): Promise<TokenEndpointResponse> {
  return postTokenRequest(request, {
    grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
    requested_token_type: ID_JAG_TOKEN_TYPE,
    audience: request.audience,
    subject_token: request.idToken,
    subject_token_type: ID_TOKEN_TYPE,
    ...(request.resource && { resource: request.resource }),
    ...(request.scope && { scope: request.scope }),
  });
}

/** Redeem an ID-JAG for an access token at the MCP server's authorization server (SEP-990 §5). */
export async function redeemIdJag(redemption: IdJagRedemption): Promise<TokenEndpointResponse> {
  return postTokenRequest(
    redemption,
    {
      grant_type: JWT_BEARER_GRANT_TYPE,
      assertion: redemption.assertion,
      ...(redemption.resource && { resource: redemption.resource }),
      ...(redemption.scope && { scope: redemption.scope }),
    },
    redemption.headers,
  );
}

async function postTokenRequest(
  client: TokenEndpointClient,
  params: Record<string, string>,
  extraHeaders: Record<string, string> = {},
): Promise<TokenEndpointResponse> {
  if (!isSecureIdJagUrl(client.tokenEndpoint)) {
    throw new Error(`${client.tokenEndpoint} is not an https URL; only a loopback host may use http`);
  }
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
    ...extraHeaders,
  };
  const body = new URLSearchParams(params);
  if (client.clientSecret) {
    const credentials = `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`;
    headers['authorization'] = `Basic ${btoa(credentials)}`;
  } else {
    body.set('client_id', client.clientId);
  }
  const signal = AbortSignal.timeout(TOKEN_ANSWER_TIMEOUT_MS);
  const request = { method: 'POST', headers, body, signal };
  const response = await fetchWithoutRedirect(client.tokenEndpoint, request, client.fetch);
  const answer = await readTokenAnswer(response);
  if (!response.ok || typeof answer['access_token'] !== 'string') {
    throw new TokenEndpointError(
      response.status,
      typeof answer['error'] === 'string' ? answer['error'] : 'invalid_response',
      typeof answer['error_description'] === 'string' ? answer['error_description'] : undefined,
    );
  }
  return answer as unknown as TokenEndpointResponse;
}
