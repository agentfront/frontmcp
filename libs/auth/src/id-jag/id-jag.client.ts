/**
 * The client half of Enterprise-Managed Authorization (SEP-990): exchange what proves the user's sign-in for an ID-JAG
 * at the enterprise identity provider (RFC 8693), then redeem the ID-JAG for an access token at the MCP server's
 * authorization server (RFC 7523).
 */
import type { JWK } from 'jose';

import { fetchWithoutRedirect } from '@frontmcp/utils';

import { JWT_BEARER_GRANT_TYPE, MAX_ASSERTION_LENGTH } from '../assertion-grants/assertion-grants.constants';
import { loadJose } from '../jwks/jose.loader';
import {
  authenticateTokenRequest,
  chooseTokenRequestAuth,
  ClientAssertionKey,
  type SignClientAssertion,
  type TokenEndpointAuthMethod,
} from '../token-request';
import { readTokenAnswer, TOKEN_ANSWER_TIMEOUT_MS } from '../utils/token-answer';
import { isSecureIdJagUrl } from './id-jag.config';
import { ID_JAG_JWT_TYPE, ID_JAG_TOKEN_TYPE, TOKEN_EXCHANGE_GRANT_TYPE } from './id-jag.constants';

/**
 * How a client authenticates at a token endpoint: with `clientSecret` (`client_secret_basic`), with `clientKey` or
 * `signClientAssertion` (`private_key_jwt`), or, with none of them, by its `client_id` only.
 */
export interface TokenEndpointClient {
  /** An https URL, or http on a loopback host. Redirects are not followed. */
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  /** The private key the client signs a new assertion with for each request, instead of a `clientSecret`. */
  clientKey?: JWK | ClientAssertionKey;
  /** Signs that assertion with a key FrontMCP never sees, instead of a `clientKey`. */
  signClientAssertion?: SignClientAssertion;
  /**
   * The issuer of the authorization server at `tokenEndpoint`, exactly as its metadata names it; `clientKey` and
   * `signClientAssertion` need it.
   */
  issuer?: string;
  /** Set `client_secret_post` to send `clientSecret` in the body, for a server that does not support Basic. */
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
  /** The algorithms that server takes for client assertions. Default: every asymmetric one. */
  signingAlgorithms?: readonly string[];
  /** Replaces the global `fetch`. */
  fetch?: typeof fetch;
}

const SUBJECT_TOKEN_TYPES = ['id_token', 'refresh_token', 'saml2'] as const;

/** What proves a user's sign-in: an ID token, a refresh token of the identity provider, or a SAML 2.0 assertion. */
export type IdJagSubjectTokenType = (typeof SUBJECT_TOKEN_TYPES)[number];

export interface IdJagRequest extends TokenEndpointClient {
  /** The user's ID token from single sign-on at the identity provider: a `subjectToken` of type `id_token`. */
  idToken?: string;
  /** What proves the user's sign-in at the identity provider, when it is not an `idToken`. */
  subjectToken?: string;
  /** The type of `subjectToken`. Default: `id_token`. */
  subjectTokenType?: IdJagSubjectTokenType;
  /** The issuer identifier of the MCP server's authorization server. */
  audience: string;
  /** The MCP server's resource identifier (RFC 9728). */
  resource?: string;
  scope?: string;
  /** The client id at the MCP server's authorization server: an ID-JAG for another client is refused. */
  redeemingClientId?: string;
  /** The user's subject at the identity provider: an ID-JAG that names somebody else is refused. */
  subject?: string;
  /** The user's tenant at the identity provider: an ID-JAG that names another one, or none, is refused. */
  tenant?: string;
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

/** Whether a token endpoint that answered with this status and OAuth error may give a token later: it says "later". */
export function isTemporaryRefusal(status: number, error?: string): boolean {
  const saysLater = error === 'temporarily_unavailable' || error === 'server_error' || error === 'slow_down';
  return status >= 500 || status === 408 || status === 429 || saysLater;
}

/**
 * Ask the enterprise identity provider for an ID-JAG for the MCP server's authorization server (SEP-990 §4). The answer
 * is refused (`invalid_response`) unless it is an ID-JAG for what was asked: its type, `aud`, `resource` and `exp`, and
 * its `iss`, `client_id`, `sub` and `tenant` when `issuer`, `redeemingClientId`, `subject` and `tenant` say what they
 * must be. Its signature is for the MCP server's authorization server to check.
 */
export async function requestIdJag(request: IdJagRequest): Promise<TokenEndpointResponse> {
  const subjectToken = request.idToken ?? request.subjectToken;
  const subjectTokenType = request.idToken === undefined ? (request.subjectTokenType ?? 'id_token') : 'id_token';
  if (!subjectToken || (request.idToken !== undefined && request.subjectToken !== undefined)) {
    throw new Error('requestIdJag needs one token that proves the sign-in: idToken, or subjectToken with its type');
  }
  if (!SUBJECT_TOKEN_TYPES.includes(subjectTokenType)) {
    throw new Error(`subjectTokenType must be one of ${SUBJECT_TOKEN_TYPES.join(', ')}`);
  }
  const answer = await postTokenRequest(request, {
    grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
    requested_token_type: ID_JAG_TOKEN_TYPE,
    audience: request.audience,
    subject_token: subjectToken,
    subject_token_type: `urn:ietf:params:oauth:token-type:${subjectTokenType}`,
    ...(request.resource && { resource: request.resource }),
    ...(request.scope && { scope: request.scope }),
  });
  const problem = await idJagAnswerProblem(answer, request);
  if (problem) throw new TokenEndpointError(200, 'invalid_response', problem);
  return answer;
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

/** Why the identity provider's answer is not the ID-JAG that was asked for, or undefined. */
async function idJagAnswerProblem(answer: TokenEndpointResponse, request: IdJagRequest): Promise<string | undefined> {
  if (answer.issued_token_type !== ID_JAG_TOKEN_TYPE) return 'the issued token is not an ID-JAG';
  if (String(answer.token_type).toLowerCase() !== 'n_a') return 'the token_type of the issued ID-JAG is not N_A';
  if (answer.access_token.length > MAX_ASSERTION_LENGTH) return 'the issued ID-JAG is too long';

  const { decodeJwt, decodeProtectedHeader } = await loadJose();
  let claims: Record<string, unknown>;
  try {
    const type = String(decodeProtectedHeader(answer.access_token).typ).toLowerCase();
    if (type !== ID_JAG_JWT_TYPE && type !== `application/${ID_JAG_JWT_TYPE}`)
      return 'the issued ID-JAG has another typ';
    claims = decodeJwt(answer.access_token);
  } catch {
    return 'the issued ID-JAG is not a JWT';
  }

  if (!namesOnly(claims['aud'], request.audience)) return 'the issued ID-JAG is for another authorization server (aud)';
  if (request.resource && !namesOnly(claims['resource'], request.resource)) {
    return 'the issued ID-JAG is not for the resource that was asked for';
  }
  if (typeof claims['exp'] !== 'number' || claims['exp'] * 1000 <= Date.now()) return 'the issued ID-JAG has expired';
  if (request.issuer !== undefined && claims['iss'] !== request.issuer) return 'the issued ID-JAG has another issuer';
  const { redeemingClientId, subject, tenant } = request;
  if (redeemingClientId !== undefined && claims['client_id'] !== redeemingClientId) {
    return 'the issued ID-JAG is for another client';
  }
  if (subject !== undefined && claims['sub'] !== subject) return 'the issued ID-JAG names another person (sub)';
  if (tenant !== undefined && claims['tenant'] !== tenant)
    return 'the issued ID-JAG is not for the tenant of the person';
  return undefined;
}

/** Whether a claim is exactly `expected`, or a list with only that one value. */
function namesOnly(claim: unknown, expected: string): boolean {
  return claim === expected || (Array.isArray(claim) && claim.length === 1 && claim[0] === expected);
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
  const { issuer, clientKey } = client;
  const key = clientKey && !(clientKey instanceof ClientAssertionKey) ? new ClientAssertionKey(clientKey) : clientKey;
  const sender = { ...client, clientKey: key as ClientAssertionKey | undefined };
  const { method, signingAlgorithms } = chooseTokenRequestAuth(sender);
  const auth = { method, issuer, signingAlgorithms: client.signingAlgorithms ?? signingAlgorithms };
  await authenticateTokenRequest({ headers, body }, sender, auth);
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
