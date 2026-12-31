import { sha256Base64url } from '@frontmcp/utils';

import { WAG_CLOCK_TOLERANCE_SECONDS, WAG_MAX_IDENTIFIER_LENGTH } from './wag.constants';
import type { WagRefusal } from './wag.refusals';
import type { WagGrantEntry, WagMatch } from './wag.types';

type Claims = Readonly<Record<string, unknown>>;

/**
 * Whether a grant satisfies an entry's `match`: an own string claim equal to the value; no `match` matches all.
 * @experimental
 */
export function wagMatches(match: WagMatch | undefined, claims: Claims): boolean {
  if (match === undefined) return true;
  if (!Object.hasOwn(claims, match.claim)) return false;
  const value = claims[match.claim];
  return typeof value === 'string' && value === match.value;
}

/**
 * Why a grant's `aud` is refused, or undefined: one value (a string or a one-item array) equal to the pinned issuer.
 * @experimental
 */
export function wagAudienceRefusal(audience: unknown, pinnedIssuer: string): WagRefusal | undefined {
  if (audience === undefined) return 'missing_claim';
  const values = Array.isArray(audience) ? audience : [audience];
  if (values.length !== 1 || values[0] !== pinnedIssuer) return 'wrong_audience';
  return undefined;
}

/**
 * The clock and lifetime a grant's times are checked against.
 * @experimental
 */
export interface WagTimeLimits {
  /** The current time, in seconds since the epoch. */
  now: number;
  /** The entry's `maxAssertionLifetimeSeconds`. */
  maxAssertionLifetimeSeconds: number;
  /** Clock skew allowed each way (default 30 s). */
  toleranceSeconds?: number;
}

/**
 * Why a grant's `exp`, `iat` and `nbf` are refused, or undefined: valid now and living at most the entry's lifetime.
 * @experimental
 */
export function wagTimeRefusal(claims: Claims, limits: WagTimeLimits): WagRefusal | undefined {
  const { exp, iat, nbf } = claims;
  if (exp === undefined || iat === undefined) return 'missing_claim';
  if (!isTimestamp(exp) || !isTimestamp(iat)) return 'invalid_claim';
  if (nbf !== undefined && !isTimestamp(nbf)) return 'invalid_claim';

  const { now, maxAssertionLifetimeSeconds } = limits;
  const tolerance = limits.toleranceSeconds ?? WAG_CLOCK_TOLERANCE_SECONDS;
  if (iat > now + tolerance) return 'iat_in_future';
  if (nbf !== undefined && nbf > now + tolerance) return 'not_yet_valid';
  if (exp <= now - tolerance) return 'expired';
  if (nbf !== undefined && nbf > exp) return 'invalid_claim';
  if (exp - iat > maxAssertionLifetimeSeconds) return 'lifetime_exceeded';
  if (exp > now + maxAssertionLifetimeSeconds + tolerance) return 'lifetime_exceeded';
  return undefined;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Why a grant's `sub` or `jti` is refused, or undefined: each is 1 to 255 characters, with no control characters.
 * @experimental
 */
export function wagIdentifierRefusal(claims: Claims): WagRefusal | undefined {
  for (const name of ['sub', 'jti']) {
    const value = claims[name];
    if (value === undefined) return 'missing_claim';
    if (!isIdentifier(value)) return 'invalid_claim';
  }
  return undefined;
}

/** Why a grant's `scope` claim is refused, or undefined: it is absent or a string. */
export function wagScopeRefusal(claims: Claims): WagRefusal | undefined {
  const scope = claims['scope'];
  return scope === undefined || typeof scope === 'string' ? undefined : 'invalid_claim';
}

function isIdentifier(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > WAG_MAX_IDENTIFIER_LENGTH) return false;
  return !hasControlCharacter(value);
}

/** Whether a string holds a C0 or C1 control character, or DEL. */
export function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * The token's tenant for a grant, or a refusal.
 * @experimental
 */
export type WagTenantResult = { tenant: string | undefined } | { refusal: WagRefusal };

/**
 * The token's tenant: the entry's `tenant`, or the one `audTenants` maps `aud_tenant` to; never the grant's `tenant`.
 * @experimental
 */
export function wagTenantFor(entry: Pick<WagGrantEntry, 'tenant' | 'audTenants'>, claims: Claims): WagTenantResult {
  const { audTenants } = entry;
  if (audTenants === undefined) return { tenant: entry.tenant };
  const audTenant = Object.hasOwn(claims, 'aud_tenant') ? claims['aud_tenant'] : undefined;
  if (typeof audTenant !== 'string' || !Object.hasOwn(audTenants, audTenant)) return { refusal: 'wrong_aud_tenant' };
  return { tenant: audTenants[audTenant] };
}

/**
 * The key a grant's `jti` is stored under: its SHA-256 in base64url, never the raw value.
 * @experimental
 */
export function wagJtiStorageKey(jti: string): string {
  return sha256Base64url(jti);
}
