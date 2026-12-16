/**
 * The client half of Workload Authorization Grants: ask a Workload Identity Provider for a grant (RFC 8693), then
 * redeem the grant for an access token at the MCP server's authorization server (RFC 7523).
 */
import { isProduction } from '@frontmcp/utils';

import type { DpopKey } from '../../dpop/dpop';
import type { TokenEndpointResponse } from '../../id-jag/id-jag.client';
import { TOKEN_EXCHANGE_GRANT_TYPE } from '../../id-jag/id-jag.constants';
import { JWT_BEARER_GRANT_TYPE } from '../assertion-grants.constants';
import { isWagLoopbackHost } from './wag.config';
import { WAG_TOKEN_TYPE } from './wag.constants';

/**
 * The longest `error_description` from a remote server that is kept, in characters.
 * @experimental
 */
export const WAG_REMOTE_TEXT_MAX_LENGTH = 200;

// An OAuth error code as a remote server may name it; anything else is dropped.
const REMOTE_ERROR_CODE_PATTERN = /^[a-z_]{1,64}$/;

// eslint-disable-next-line no-control-regex -- remote text loses C0 and C1 controls, DEL and the line separators
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

const REDIRECT_STATUS_MIN = 300;
const REDIRECT_STATUS_MAX = 399;

/** A token endpoint's answer, with the `DPoP-Nonce` it sent for the next proof. */
type WagTokenEndpointAnswer = TokenEndpointResponse & { dpopNonce?: string };

/**
 * Where and how a token request is sent.
 * @experimental
 */
export interface WagTokenEndpointRequest {
  /** An https URL, or http on a loopback host outside production. Redirects are refused. */
  tokenEndpoint: string;
  /** Extra headers. */
  headers?: Record<string, string>;
  /** Replaces the global `fetch`. */
  fetch?: typeof fetch;
  /** Whether production rules apply; read from `NODE_ENV` when unset. */
  production?: boolean;
}

/**
 * A Workload Authorization Grant to redeem at an MCP server's authorization server.
 * @experimental
 */
export interface WagRedemption extends WagTokenEndpointRequest {
  /** The grant the Workload Identity Provider issued. */
  assertion: string;
  /** The MCP server's resource identifier (RFC 8707). */
  resource: string;
  scope?: string;
  /** Sends a DPoP proof made with this key, so the server may bind the token to it (RFC 9449). */
  dpopKey?: DpopKey;
  /** The server's `DPoP-Nonce`, for the proof. */
  dpopNonce?: string;
}

/**
 * A token exchange at a Workload Identity Provider for a Workload Authorization Grant.
 * @experimental
 */
export interface WagRequest extends WagTokenEndpointRequest {
  /** The token that proves the workload's identity to the provider, such as a platform service account token. */
  subjectToken: string;
  /** The type of `subjectToken`, such as `urn:ietf:params:oauth:token-type:jwt`. */
  subjectTokenType: string;
  /** The issuer identifier of the MCP server's authorization server, exactly as its metadata names it. */
  audience: string;
  /** The MCP server's resource identifier (RFC 8707). */
  resource?: string;
  scope?: string;
  /** The client id at the provider, when it asks for one. */
  clientId?: string;
  /** The client secret at the provider, sent with `client_secret_basic`. */
  clientSecret?: string;
}

/**
 * A token endpoint refused a Workload Authorization Grant request. `error` and `errorDescription` are remote text,
 * already cleaned: `error` only when it is a well-formed OAuth error code.
 * @experimental
 */
export class WagTokenEndpointError extends Error {
  constructor(
    readonly status: number,
    readonly error: string | undefined,
    readonly errorDescription: string | undefined,
    /** The `DPoP-Nonce` the server sent with its refusal. */
    readonly dpopNonce?: string,
  ) {
    super(wagTokenEndpointRefusal(status, error, errorDescription));
    this.name = 'WagTokenEndpointError';
  }
}

/**
 * A remote server's `error`, kept only when it is a well-formed OAuth error code.
 * @experimental
 */
export function wagRemoteErrorCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return REMOTE_ERROR_CODE_PATTERN.test(value) ? value : undefined;
}

/**
 * A remote server's `error_description`, without control characters and cut to 200 characters.
 * @experimental
 */
export function wagRemoteErrorText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(CONTROL_CHARACTERS, '');
  const characters = Array.from(cleaned.slice(0, WAG_REMOTE_TEXT_MAX_LENGTH * 2));
  const kept = characters.slice(0, WAG_REMOTE_TEXT_MAX_LENGTH).join('');
  return kept.length > 0 ? kept : undefined;
}

/**
 * Why `url` cannot be a token endpoint a grant is sent to, or undefined: it must be https, or http on a loopback
 * host outside production.
 * @experimental
 */
export function wagTokenEndpointProblem(url: string, production: boolean = isProduction()): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'is not a URL';
  }
  if (parsed.protocol === 'https:') return undefined;
  if (parsed.protocol !== 'http:') return 'must be an https URL';
  if (production) return 'must be an https URL in production';
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  return isWagLoopbackHost(hostname) ? undefined : 'must be an https URL; only a loopback host may use http';
}

/**
 * Redeem a Workload Authorization Grant for an access token at the MCP server's authorization server: jwt-bearer with
 * `assertion`, `resource` and an optional `scope`, and no client authentication. A grant is sent once: a retry needs a
 * new grant. With `dpopKey`, the request carries a DPoP proof, and `token_type` is `DPoP` when the token is bound.
 * @experimental
 */
export async function redeemWag(redemption: WagRedemption): Promise<WagTokenEndpointAnswer> {
  const headers: Record<string, string> = { ...redemption.headers };
  if (redemption.dpopKey) {
    headers['dpop'] = await redemption.dpopKey.proof('POST', redemption.tokenEndpoint, {
      nonce: redemption.dpopNonce,
    });
  }
  const params: Record<string, string> = {
    grant_type: JWT_BEARER_GRANT_TYPE,
    assertion: redemption.assertion,
    resource: redemption.resource,
  };
  if (redemption.scope) params['scope'] = redemption.scope;
  return postWagTokenRequest({ ...redemption, headers }, new URLSearchParams(params));
}

/**
 * Ask a Workload Identity Provider for a Workload Authorization Grant by token exchange (RFC 8693), with
 * `requested_token_type=urn:ietf:params:oauth:token-type:wag`. The grant is the response's `access_token`; use it
 * inside a `remoteAuth: { mode: 'wag' }` assertion callback.
 * @experimental
 */
export async function requestWag(request: WagRequest): Promise<TokenEndpointResponse> {
  const params: Record<string, string> = {
    grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
    requested_token_type: WAG_TOKEN_TYPE,
    subject_token: request.subjectToken,
    subject_token_type: request.subjectTokenType,
    audience: request.audience,
  };
  if (request.resource) params['resource'] = request.resource;
  if (request.scope) params['scope'] = request.scope;
  const body = new URLSearchParams(params);
  const headers: Record<string, string> = { ...request.headers };
  if (request.clientId !== undefined && request.clientSecret !== undefined) {
    const credentials = `${encodeURIComponent(request.clientId)}:${encodeURIComponent(request.clientSecret)}`;
    headers['authorization'] = `Basic ${btoa(credentials)}`;
  } else if (request.clientId !== undefined) {
    body.set('client_id', request.clientId);
  }
  const answer = await postWagTokenRequest({ ...request, headers }, body);
  if (answer.issued_token_type !== undefined && answer.issued_token_type !== WAG_TOKEN_TYPE) {
    throw new WagTokenEndpointError(200, 'invalid_response', 'the issued token is not a workload authorization grant');
  }
  return answer;
}

async function postWagTokenRequest(
  request: WagTokenEndpointRequest,
  body: URLSearchParams,
): Promise<WagTokenEndpointAnswer> {
  const problem = wagTokenEndpointProblem(request.tokenEndpoint, request.production ?? isProduction());
  if (problem) throw new Error(`The token endpoint ${problem}`);
  const response = await (request.fetch ?? fetch)(request.tokenEndpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      ...request.headers,
    },
    body,
    redirect: 'error',
  });
  if (response.status >= REDIRECT_STATUS_MIN && response.status <= REDIRECT_STATUS_MAX) {
    await response.body?.cancel().catch(() => undefined);
    throw new WagTokenEndpointError(response.status, undefined, undefined);
  }
  const parsed: unknown = await response.json().catch(() => undefined);
  const answer = isJsonObject(parsed) ? parsed : {};
  const dpopNonce = response.headers.get('dpop-nonce') ?? undefined;
  if (!response.ok || !isNonEmptyString(answer['access_token']) || !isNonEmptyString(answer['token_type'])) {
    throw new WagTokenEndpointError(
      response.status,
      response.ok ? 'invalid_response' : wagRemoteErrorCode(answer['error']),
      wagRemoteErrorText(answer['error_description']),
      dpopNonce,
    );
  }
  return { ...(answer as unknown as TokenEndpointResponse), dpopNonce };
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function wagTokenEndpointRefusal(status: number, error?: string, errorDescription?: string): string {
  if (status >= REDIRECT_STATUS_MIN && status <= REDIRECT_STATUS_MAX) {
    return `The token endpoint answered with a redirect (HTTP ${status}), which is not followed`;
  }
  const code = error ? ` ${error}` : '';
  const text = errorDescription ? `, with this text from the remote server: ${JSON.stringify(errorDescription)}` : '';
  return `The token endpoint answered HTTP ${status}${code}${text}`;
}
