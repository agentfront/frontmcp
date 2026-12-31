// What a token request says about its client and its target, read the same way for every grant.
import { base64Decode, parseAuthorizationCredentials } from '@frontmcp/utils';

import { decodeJwtPayloadSafe } from '../jwks/jwks.utils';

/** A client id and secret of an `Authorization: Basic` header. */
export interface BasicCredentialPair {
  clientId: string;
  clientSecret: string;
}

/** The two readings of a Basic header: RFC 6749 §2.3.1 form-encodes both parts, which some clients leave out. */
export interface BasicClientCredentials {
  /** The pair as it was sent. */
  sent: BasicCredentialPair;
  /** The form-decoded pair, when both parts decode and it differs from {@link sent}. */
  decoded?: BasicCredentialPair;
}

/** The client a Basic header names, with the secret of each reading that names it. */
export interface BasicClient {
  clientId: string;
  clientSecrets: readonly string[];
}

/** An OAuth error answer (RFC 6749 §5.2). */
export interface TokenRequestRefusal {
  error: string;
  error_description: string;
  /** What the log says, where the answer does not. */
  reason?: string;
}

/** The body parameters that name and authenticate a client; undefined for one that is left out or has no value. */
export interface ClientParameters {
  /** `client_id`, else the unverified `sub` of the client assertion. */
  client_id: unknown;
  client_secret: unknown;
  client_assertion: unknown;
  client_assertion_type: unknown;
}

/** What a token request holds to authenticate its client; at most one method. */
export interface TokenRequestAuthentication {
  /** The request's Basic header. */
  basic?: BasicClientCredentials;
  parameters: ClientParameters;
}

/** The readings of an `Authorization: Basic` header; `'malformed'` for one with no `id:secret`, or an empty id. */
export function readBasicClientCredentials(
  authorization: string | undefined,
): BasicClientCredentials | 'malformed' | undefined {
  const encoded = parseAuthorizationCredentials(authorization, 'Basic');
  if (encoded === undefined) return undefined;
  const pair = decodeBasicPair(encoded);
  const separator = pair?.indexOf(':') ?? -1;
  if (pair === undefined || separator < 1) return 'malformed';
  const sent = { clientId: pair.slice(0, separator), clientSecret: pair.slice(separator + 1) };
  const clientId = formDecode(sent.clientId);
  const clientSecret = formDecode(sent.clientSecret);
  if (clientId === undefined || clientSecret === undefined) return { sent };
  const isSame = clientId === sent.clientId && clientSecret === sent.clientSecret;
  return isSame ? { sent } : { sent, decoded: { clientId, clientSecret } };
}

/**
 * The one client Basic credentials name: `namedId`, the request's own `client_id`, when it has one; else the decoded id
 * when a client has it, else the id as sent. Only a reading that names this client gives a secret for it.
 */
export async function resolveBasicClient(
  { sent, decoded }: BasicClientCredentials,
  namedId: string | undefined,
  hasClient: (clientId: string) => Promise<boolean>,
): Promise<BasicClient> {
  const readings = decoded ? [decoded, sent] : [sent];
  let clientId = namedId ?? sent.clientId;
  if (namedId === undefined && decoded && decoded.clientId !== sent.clientId && (await hasClient(decoded.clientId))) {
    clientId = decoded.clientId;
  }
  const secrets = readings.filter((pair) => pair.clientId === clientId).map((pair) => pair.clientSecret);
  return { clientId, clientSecrets: [...new Set(secrets)] };
}

/**
 * How a token request authenticates its client: by one method at most (RFC 6749 §2.3), with a `client_id` that names
 * the client of its Basic header or client assertion. A parameter without a value counts as left out (§3.2).
 */
export function readTokenRequestClient(
  body: Readonly<Record<string, unknown>>,
  authorization: string | undefined,
): TokenRequestAuthentication | TokenRequestRefusal {
  const basic = readBasicClientCredentials(authorization);
  if (basic === 'malformed') return invalidClient('its Basic header has no client id and secret');
  const parameters: ClientParameters = {
    client_id: parameterOf(body, 'client_id'),
    client_secret: parameterOf(body, 'client_secret'),
    client_assertion: parameterOf(body, 'client_assertion'),
    client_assertion_type: parameterOf(body, 'client_assertion_type'),
  };
  const { client_id: clientId, client_assertion: assertion } = parameters;
  const hasAssertion = assertion !== undefined || parameters.client_assertion_type !== undefined;
  const methods = [basic !== undefined, parameters.client_secret !== undefined, hasAssertion];
  if (methods.filter(Boolean).length > 1) return invalidRequest('Use one client authentication method');
  if (basic) {
    const isNamed = clientId === undefined || clientId === basic.sent.clientId || clientId === basic.decoded?.clientId;
    return isNamed
      ? { basic, parameters }
      : invalidRequest('client_id names another client than the Authorization header');
  }
  if (typeof assertion !== 'string') return { parameters };
  // RFC 7521 §4.2: the assertion's `sub` names the client. One that is no JWT is refused when it is verified
  const claims = decodeJwtPayloadSafe(assertion);
  if (clientId !== undefined && claims && claims['sub'] !== clientId) {
    return invalidClient('its client_id is not the sub of its client assertion');
  }
  return { parameters: { ...parameters, client_id: clientId ?? claims?.['sub'] } };
}

/**
 * Why a token request's `authorization_details` (RFC 9396) is refused: this server grants none, so only an empty list
 * is accepted, as JSON text or, in a JSON body, as a list.
 */
export function authorizationDetailsRefusal(value: unknown): TokenRequestRefusal | undefined {
  if (value === undefined || value === '') return undefined;
  const details = typeof value === 'string' ? parseJson(value) : value;
  if (Array.isArray(details) && details.length === 0) return undefined;
  return {
    error: 'invalid_authorization_details',
    error_description: 'This server does not support authorization_details',
  };
}

/** Whether a `resource` value (RFC 8707 §2) names `own`: a URL without a fragment that `matches` it. */
export function namesResource(
  value: unknown,
  own: string,
  matches: (provided: string, canonical: string) => boolean,
): boolean {
  return typeof value === 'string' && !value.includes('#') && URL.canParse(value) && matches(value, own);
}

/** The values of a token request's `resource`, which it may repeat (RFC 8707 §2.2); none without a value. */
export function requestedResources(value: unknown): unknown[] {
  if (value === undefined || value === '') return [];
  return Array.isArray(value) ? value : [value];
}

/** A request parameter, or undefined when it is left out or has no value (RFC 6749 §3.2). */
function parameterOf(body: Readonly<Record<string, unknown>>, name: string): unknown {
  const value = Object.hasOwn(body, name) ? body[name] : undefined;
  return value === '' ? undefined : value;
}

function invalidRequest(description: string): TokenRequestRefusal {
  return { error: 'invalid_request', error_description: description };
}

function invalidClient(reason: string): TokenRequestRefusal {
  return { error: 'invalid_client', error_description: 'Client authentication failed', reason };
}

/** The text of base64 Basic credentials: UTF-8, or Latin-1 as `btoa` encodes it when the bytes are no UTF-8. */
function decodeBasicPair(encoded: string): string | undefined {
  let bytes: Uint8Array;
  try {
    bytes = base64Decode(encoded);
  } catch {
    return undefined;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
  }
}

/** A form-encoded value (`application/x-www-form-urlencoded`), or undefined when a percent sequence is malformed. */
function formDecode(value: string): string | undefined {
  try {
    return decodeURIComponent(value.replaceAll('+', ' '));
  } catch {
    return undefined;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
