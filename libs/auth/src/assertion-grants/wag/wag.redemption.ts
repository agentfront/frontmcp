import { grantScopes } from '../../utils/scope-grant.utils';
import { WORKLOAD_SUBJECT_NAMESPACE } from '../assertion-grants.constants';
import { wagJtiStorageKey } from './wag.claims';
import { WAG_CLOCK_TOLERANCE_SECONDS, WAG_GRANT_PROFILE } from './wag.constants';
import { intersectWagScopes } from './wag.policy';

// RFC 6749 §3.3 scope-token: %x21 / %x23-5B / %x5D-7E, one or more.
const SCOPE_TOKEN_PATTERN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

/** The scope a workload token never carries: it gets no refresh token. */
const OFFLINE_ACCESS_SCOPE = 'offline_access';

/**
 * The key a used `jti` is recorded under: `wag-jti:<entry id>:<sha256(jti) base64url>`.
 * @experimental
 */
export const WAG_REPLAY_KEY_PREFIX = 'wag-jti:';

/**
 * Claims a WAG token's tenant claim cannot be: the token's own claims, those that name a person or a client, and those
 * that scopes, roles and permissions are read from.
 * @experimental
 */
export const WAG_TOKEN_RESERVED_CLAIMS: readonly string[] = [
  'iss',
  'sub',
  'aud',
  'iat',
  'exp',
  'nbf',
  'jti',
  'scope',
  'scopes',
  'scp',
  'gty',
  'wag',
  'cnf',
  'authorized_apps',
  'client_id',
  'azp',
  'roles',
  'permissions',
  'name',
  'email',
  'nickname',
];

/**
 * The longest an unverified value is written to a log line, in characters.
 * @experimental
 */
export const WAG_LOG_VALUE_MAX_LENGTH = 256;

/**
 * The subject of a token issued for a WAG: `wag:<entry id>:<grant sub>`, which no other sign-in path issues.
 * @experimental
 */
export function wagTokenSubject(entryId: string, sub: string): string {
  return `${WORKLOAD_SUBJECT_NAMESPACE}${entryId}:${sub}`;
}

/**
 * The key a grant's `jti` is claimed under, per entry; the raw `jti` is never stored.
 * @experimental
 */
export function wagReplayKey(entryId: string, jti: string): string {
  return `${WAG_REPLAY_KEY_PREFIX}${entryId}:${wagJtiStorageKey(jti)}`;
}

/**
 * How long a claimed `jti` is kept, in seconds: `exp` plus twice the tolerance plus 1 s, for replicas up to the tolerance behind.
 * @experimental
 */
export function wagReplayTtlSeconds(
  exp: number,
  nowSeconds: number,
  toleranceSeconds: number = WAG_CLOCK_TOLERANCE_SECONDS,
): number {
  return Math.max(1, Math.ceil(exp + 2 * toleranceSeconds + 1 - nowSeconds));
}

/**
 * The scope tokens of a request or grant `scope`: undefined when absent or empty; invalid tokens dropped, duplicates collapsed.
 * @experimental
 */
export function parseWagScope(value: unknown): string[] | undefined {
  if (typeof value !== 'string') return undefined;
  const tokens = value.split(' ').filter((token) => SCOPE_TOKEN_PATTERN.test(token));
  if (value.trim() === '') return undefined;
  return [...new Set(tokens)];
}

/**
 * The scope tokens a grant's `scope` claim limits the token to: undefined when the claim is absent or empty, and
 * `invalid_claim` when it is present but not a string, so a malformed claim never widens the token.
 * @experimental
 */
export function wagGrantScope(
  claims: Readonly<Record<string, unknown>>,
): { scopes?: string[] } | { refusal: 'invalid_claim' } {
  const claim = claims['scope'];
  if (claim === undefined) return {};
  if (typeof claim !== 'string') return { refusal: 'invalid_claim' };
  return { scopes: parseWagScope(claim) };
}

/**
 * Where the scopes of a WAG token come from; an undefined source does not narrow, except `entry` (default none).
 * @experimental
 */
export interface WagScopeSources {
  /** The token request's `scope`. */
  requested?: readonly string[];
  /** The grant's `scope` claim. */
  grant?: readonly string[];
  /** The entry's `scopes`. */
  entry?: readonly string[];
  /** The server's `allowedScopes`, patterns included. */
  allowed?: readonly string[];
  /** The entry's `policy` result. */
  policy?: readonly string[];
}

/**
 * The scopes a WAG token carries: the entry's scopes within every other set source, never `offline_access`.
 * @experimental
 */
export function wagGrantedScopes(sources: WagScopeSources): string[] {
  const narrowed = intersectWagScopes(sources.entry ?? [], sources.requested, sources.grant, sources.policy);
  const allowed = sources.allowed === undefined ? narrowed : grantScopes(narrowed, sources.allowed);
  return allowed.filter((scope) => scope !== OFFLINE_ACCESS_SCOPE && SCOPE_TOKEN_PATTERN.test(scope));
}

/**
 * What a WAG access token is built from; nothing else reaches it.
 * @experimental
 */
export interface WagTokenClaimsInput {
  /** This server's issuer. */
  issuer: string;
  /** The server-computed canonical resource. */
  audience: string;
  /** The entry the grant verified under. */
  entry: { id: string; issuer: string };
  /** The grant's verified `sub`. */
  grantSubject: string;
  scopes: readonly string[];
  /** The tenant from the entry, and the claim it is written to. */
  tenant?: { claim: string; value: string };
  /** The DPoP key thumbprint the request proved. */
  dpopJkt?: string;
  /** The issuing-server claim (`issuingServerClaim`), when the server has a name. */
  issuingServer?: Readonly<Record<string, unknown>>;
  /** The apps the token reaches, when incremental authorization is on. */
  authorizedApps?: readonly string[];
  /** The token's issue time, in seconds since the epoch. */
  issuedAt: number;
  /** The token's lifetime, in seconds. */
  ttlSeconds: number;
  /** The token's own id. */
  jti: string;
}

/**
 * The claims of a WAG access token: a fixed allowlist on a null-prototype object; no grant claim is copied.
 * @experimental
 */
export function wagAccessTokenClaims(input: WagTokenClaimsInput): Record<string, unknown> {
  const claims = Object.create(null) as Record<string, unknown>;
  claims['iss'] = input.issuer;
  claims['sub'] = wagTokenSubject(input.entry.id, input.grantSubject);
  claims['aud'] = input.audience;
  claims['iat'] = input.issuedAt;
  claims['exp'] = input.issuedAt + input.ttlSeconds;
  claims['jti'] = input.jti;
  claims['scope'] = input.scopes.join(' ');
  claims['gty'] = WAG_GRANT_PROFILE;
  const workload = Object.create(null) as Record<string, unknown>;
  workload['iss'] = input.entry.issuer;
  workload['sub'] = input.grantSubject;
  workload['entry'] = input.entry.id;
  claims['wag'] = workload;
  if (input.dpopJkt !== undefined) {
    const confirmation = Object.create(null) as Record<string, unknown>;
    confirmation['jkt'] = input.dpopJkt;
    claims['cnf'] = confirmation;
  }
  for (const [name, value] of Object.entries(input.issuingServer ?? {})) {
    if (!Object.hasOwn(claims, name)) claims[name] = value;
  }
  if (input.authorizedApps !== undefined) claims['authorized_apps'] = [...input.authorizedApps];
  if (input.tenant !== undefined && !Object.hasOwn(claims, input.tenant.claim)) {
    claims[input.tenant.claim] = input.tenant.value;
  }
  return claims;
}

/**
 * An unverified value as a log line may show it: JSON-escaped and cut to 256 characters.
 * @experimental
 */
export function wagLogValue(value: unknown, maxLength: number = WAG_LOG_VALUE_MAX_LENGTH): string {
  const text = typeof value === 'string' ? value : value === undefined ? '' : String(value);
  const escaped = JSON.stringify(text).slice(1, -1);
  return escaped.length > maxLength ? `${escaped.slice(0, maxLength)}...` : escaped;
}
