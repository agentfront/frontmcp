// The token endpoint's answer to each refused Workload Authorization Grant (WAG §7), naming who must act.
import { WAG_UNKNOWN_KID_COOLDOWN_MS } from './wag.constants';
import { WAG_REFUSAL_ACTORS, type WagRefusal, type WagRefusalActor } from './wag.refusals';

/**
 * Why the token endpoint refused a WAG request: a verifier refusal, or a check the endpoint runs itself.
 * @experimental
 */
export type WagEndpointRefusal =
  | WagRefusal
  | 'replayed'
  | 'agent_limit'
  | 'agent_pending'
  | 'rate_limited'
  | 'replay_store_failed'
  | 'proof_required'
  | 'proof_mismatch'
  | 'unknown_host'
  | 'resource_missing'
  | 'resource_repeated'
  | 'resource_invalid'
  | 'resource_mismatch'
  | 'resource_not_listed'
  | 'invalid_client';

/**
 * One body for every refused grant when `assertionGrants.genericErrors` is on.
 * @experimental
 */
export const WAG_GENERIC_ERROR_DESCRIPTION =
  "The assertion was not accepted. The platform or this server's administrator must act";

/**
 * A refusal's OAuth error body (RFC 6749 §5.2).
 * @experimental
 */
export interface WagErrorBody {
  error: string;
  error_description: string;
  error_uri?: string;
}

/**
 * A refusal as the token endpoint answers it: status, body, and `Retry-After` in seconds when the caller should retry.
 * @experimental
 */
export interface WagErrorResponse {
  status: number;
  body: WagErrorBody;
  retryAfterSeconds?: number;
}

/**
 * How refusals are worded: `assertionGrants.errorUri` and `genericErrors`.
 * @experimental
 */
export interface WagErrorOptions {
  errorUri?: string;
  genericErrors?: boolean;
  /** Overrides the default `Retry-After` of a 429 or 503. */
  retryAfterSeconds?: number;
}

interface WagErrorEntry {
  status: number;
  error: string;
  actor: WagRefusalActor;
  description: string;
  retryAfterSeconds?: number;
}

const RETRY_SOON_SECONDS = 5;
const KEY_FETCH_RETRY_SECONDS = Math.ceil(WAG_UNKNOWN_KID_COOLDOWN_MS / 1000);

function invalidGrant(reason: WagRefusal | WagEndpointRefusal, description: string): WagErrorEntry {
  const actor = (WAG_REFUSAL_ACTORS as Record<string, WagRefusalActor>)[reason] ?? 'platform';
  return { status: 400, error: 'invalid_grant', actor, description };
}

function adminGrant(description: string): WagErrorEntry {
  return { status: 400, error: 'invalid_grant', actor: 'administrator', description };
}

function platformGrant(description: string): WagErrorEntry {
  return { status: 400, error: 'invalid_grant', actor: 'platform', description };
}

function invalidTarget(description: string): WagErrorEntry {
  return { status: 400, error: 'invalid_target', actor: 'platform', description };
}

function unavailable(description: string, retryAfterSeconds: number): WagErrorEntry {
  return { status: 503, error: 'temporarily_unavailable', actor: 'retry', description, retryAfterSeconds };
}

/** The fixed message catalogue, one entry per refusal reason. */
const WAG_ERROR_CATALOGUE: Readonly<Record<WagEndpointRefusal, WagErrorEntry>> = Object.freeze({
  malformed: invalidGrant(
    'malformed',
    'The assertion is not a well-formed workload authorization grant; the platform must issue a valid one',
  ),
  wrong_type: invalidGrant(
    'wrong_type',
    "The assertion's typ is not oauth-wag+jwt; the platform must issue a typed workload authorization grant",
  ),
  alg_not_allowed: invalidGrant(
    'alg_not_allowed',
    'The assertion is signed with an algorithm this server does not accept for its issuer; the platform must sign with an allowed algorithm',
  ),
  untrusted_issuer: adminGrant(
    "This server does not trust the assertion's issuer; an administrator of this server must trust this provider",
  ),
  ambiguous_entry: adminGrant(
    'The assertion matches more than one trusted provider entry; an administrator of this server must correct the entries',
  ),
  entry_disabled: adminGrant(
    "The assertion's provider entry is disabled; an administrator of this server must enable it",
  ),
  entry_pending: adminGrant(
    "The assertion's provider entry awaits approval; an administrator of this server must approve it",
  ),
  invalid_signature: invalidGrant(
    'invalid_signature',
    "The assertion's signature does not verify under its issuer's keys; the platform must sign with a published key",
  ),
  key_fetch_failed: unavailable("The issuer's keys could not be fetched; retry later", KEY_FETCH_RETRY_SECONDS),
  wrong_audience: invalidGrant(
    'wrong_audience',
    "The assertion's aud does not name this server; the platform must issue the grant for this server's issuer",
  ),
  expired: invalidGrant('expired', 'The assertion has expired; the platform must issue a new grant'),
  not_yet_valid: invalidGrant(
    'not_yet_valid',
    'The assertion is not valid yet (nbf); the platform must check its clock',
  ),
  iat_in_future: invalidGrant(
    'iat_in_future',
    'The assertion was issued in the future (iat); the platform must check its clock',
  ),
  lifetime_exceeded: invalidGrant(
    'lifetime_exceeded',
    'The assertion lives longer than this server accepts; the platform must issue shorter-lived grants',
  ),
  missing_claim: invalidGrant(
    'missing_claim',
    'The assertion lacks a required claim; the platform must issue a complete grant',
  ),
  invalid_claim: invalidGrant(
    'invalid_claim',
    'The assertion carries an invalid claim value; the platform must issue a valid grant',
  ),
  wrong_aud_tenant: adminGrant(
    "The assertion's aud_tenant names no tenant this server maps; an administrator of this server must map it",
  ),
  denied_by_policy: adminGrant(
    "This server's policy did not accept the assertion; an administrator of this server must allow this agent",
  ),
  policy_failed: unavailable("This server's policy could not decide; retry later", RETRY_SOON_SECONDS),
  replayed: platformGrant(
    'The assertion was already redeemed; the platform must issue a new grant for each token request',
  ),
  agent_limit: adminGrant(
    'The provider entry admits no more agents; an administrator of this server must raise the limit',
  ),
  agent_pending: unavailable(
    'This server is still admitting this agent for another request; retry later',
    RETRY_SOON_SECONDS,
  ),
  rate_limited: {
    status: 429,
    error: 'temporarily_unavailable',
    actor: 'retry',
    description: 'Too many token requests; retry later',
    retryAfterSeconds: RETRY_SOON_SECONDS,
  },
  replay_store_failed: unavailable('This server cannot record the assertion now; retry later', RETRY_SOON_SECONDS),
  proof_required: {
    status: 400,
    error: 'invalid_dpop_proof',
    actor: 'platform',
    description: 'This server requires a DPoP proof; the platform must send one',
  },
  proof_mismatch: platformGrant(
    'The assertion is bound to a key the request did not prove; the platform must send a DPoP proof for that key',
  ),
  unknown_host: platformGrant(
    "The request's Host is not an address of this server; the platform must send the request to this server's issuer",
  ),
  resource_missing: invalidTarget("A resource is required; the platform must name this server's resource"),
  resource_repeated: invalidTarget('Send exactly one resource; the platform must name one resource'),
  resource_invalid: invalidTarget(
    "The resource must be an absolute URL without a fragment; the platform must name this server's resource",
  ),
  resource_mismatch: invalidTarget("The resource is not this server's; the platform must name this server's resource"),
  resource_not_listed: invalidTarget(
    "The resource is not one this provider's tokens may be issued for; the platform must name a listed resource",
  ),
  invalid_client: {
    status: 401,
    error: 'invalid_client',
    actor: 'platform',
    description: 'Client authentication failed',
  },
});

/**
 * Who must act on a refusal: this server's administrator, the platform, or nobody yet (retry).
 * @experimental
 */
export function wagEndpointRefusalActor(reason: WagEndpointRefusal): WagRefusalActor {
  return WAG_ERROR_CATALOGUE[reason].actor;
}

/**
 * The token endpoint's answer to a refusal; with `genericErrors`, every `invalid_grant` refusal has one body.
 * @experimental
 */
export function wagErrorResponse(reason: WagEndpointRefusal, options: WagErrorOptions = {}): WagErrorResponse {
  const entry = WAG_ERROR_CATALOGUE[reason];
  const retryAfterSeconds =
    entry.retryAfterSeconds === undefined ? undefined : (options.retryAfterSeconds ?? entry.retryAfterSeconds);
  if (options.genericErrors && entry.error === 'invalid_grant') {
    const body: WagErrorBody = { error: 'invalid_grant', error_description: WAG_GENERIC_ERROR_DESCRIPTION };
    if (options.errorUri !== undefined) body.error_uri = options.errorUri;
    return { status: entry.status, body };
  }
  const body: WagErrorBody = { error: entry.error, error_description: entry.description };
  if (options.errorUri !== undefined && entry.actor === 'administrator') body.error_uri = options.errorUri;
  return { status: entry.status, body, ...(retryAfterSeconds !== undefined && { retryAfterSeconds }) };
}
