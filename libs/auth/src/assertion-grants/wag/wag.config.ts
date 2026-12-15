import { classifyIpAddress, isProduction } from '@frontmcp/utils';

import {
  WAG_MAX_ACCESS_TOKEN_TTL_SECONDS,
  WAG_MAX_ASSERTION_LIFETIME_SECONDS,
  WAG_MAX_KEYS,
  WAG_RESERVED_MATCH_CLAIMS,
  WAG_SIGNING_ALGORITHMS,
} from './wag.constants';
import type { WagEntryOptions, WagMatch } from './wag.types';

/** @experimental */
export const WAG_ENTRY_ID_PATTERN = /^[a-z0-9-]{1,64}$/;

/** @experimental */
export const WAG_MATCH_CLAIM_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

// RFC 6749 §3.3 scope-token characters, without `*`, so a scope is always a literal.
const SCOPE_TOKEN_PATTERN = /^[\x21\x23-\x29\x2B-\x5B\x5D-\x7E]+$/;

// Printable ASCII only: an issuer with any other character is not in its normalized form.
const PRINTABLE_ASCII_PATTERN = /^[\x21-\x7E]+$/;

/**
 * Where an entry comes from and where the server runs, for the rules that differ between them.
 * @experimental
 */
export interface WagEntryContext {
  /** Whether `NODE_ENV` is `production`; read from the environment when unset. */
  production?: boolean;
  /** Whether the entry is stored (a registry entry) rather than static config. */
  stored?: boolean;
}

/**
 * Whether a hostname names this machine: `localhost`, or a loopback IP literal.
 * @experimental
 */
export function isWagLoopbackHost(hostname: string): boolean {
  if (hostname.toLowerCase() === 'localhost') return true;
  return classifyIpAddress(hostname)?.range === 'loopback';
}

/**
 * Whether http and loopback hosts are allowed for this entry: `allowLoopback` on a static entry, outside production.
 * @experimental
 */
export function wagLoopbackAllowed(allowLoopback: boolean | undefined, context: WagEntryContext = {}): boolean {
  const production = context.production ?? isProduction();
  return allowLoopback === true && !context.stored && !production;
}

/**
 * Why `issuer` cannot be a WAG issuer, or undefined; never rewritten, it must already be normalized (WAG §6.1).
 * @experimental
 */
export function wagIssuerProblem(
  issuer: string,
  allowLoopback?: boolean,
  context: WagEntryContext = {},
): string | undefined {
  if (!PRINTABLE_ASCII_PATTERN.test(issuer)) return 'must be printable ASCII, with a punycode hostname';
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return 'must be a URL';
  }
  if (url.username !== '' || url.password !== '') return 'must not carry userinfo';
  if (issuer.includes('?')) return 'must not carry a query';
  if (issuer.includes('#')) return 'must not carry a fragment';
  const schemeProblem = wagSchemeProblem(url, allowLoopback, context);
  if (schemeProblem) return schemeProblem;
  const isOriginOnly = url.pathname === '/' && !issuer.endsWith('/');
  const normalized = isOriginOnly ? `${issuer}/` : issuer;
  if (url.href !== normalized) {
    return `must be written in its normalized form (lowercase scheme and host, no default port): '${url.href}'`;
  }
  return undefined;
}

/**
 * Why `jwksUri` (or a discovered `jwks_uri`) cannot be fetched for a WAG entry, or undefined.
 * @experimental
 */
export function wagKeyUrlProblem(
  keyUrl: string,
  allowLoopback?: boolean,
  context: WagEntryContext = {},
): string | undefined {
  let url: URL;
  try {
    url = new URL(keyUrl);
  } catch {
    return 'must be a URL';
  }
  if (url.username !== '' || url.password !== '') return 'must not carry userinfo';
  if (url.hash !== '') return 'must not carry a fragment';
  return wagSchemeProblem(url, allowLoopback, context);
}

function wagSchemeProblem(url: URL, allowLoopback: boolean | undefined, context: WagEntryContext): string | undefined {
  if (url.protocol === 'https:') return undefined;
  if (url.protocol !== 'http:') return 'must use https';
  if (!isWagLoopbackHost(url.hostname)) return 'must use https; http is allowed only on a loopback host';
  if (wagLoopbackAllowed(allowLoopback, context)) return undefined;
  if (allowLoopback !== true) return 'must use https; set allowLoopback for an http loopback host outside production';
  return context.stored ? 'allowLoopback applies to static entries only' : 'allowLoopback does not apply in production';
}

/**
 * Why `claim` cannot be a `match` claim, or undefined.
 * @experimental
 */
export function wagMatchClaimProblem(claim: string): string | undefined {
  if (!WAG_MATCH_CLAIM_PATTERN.test(claim))
    return 'must be a top-level claim name matching ^[A-Za-z][A-Za-z0-9_]{0,63}$';
  if (WAG_RESERVED_MATCH_CLAIMS.includes(claim)) return `'${claim}' cannot tell entries apart`;
  return undefined;
}

/**
 * Why `scope` cannot be an entry scope, or undefined: scopes are literal scope tokens, never a pattern.
 * @experimental
 */
export function wagScopeProblem(scope: string): string | undefined {
  if (!SCOPE_TOKEN_PATTERN.test(scope)) return `scope '${scope}' must be a literal scope token, without '*'`;
  if (scope === 'offline_access') return "'offline_access' is never granted to a workload";
  return undefined;
}

/**
 * Every reason a WAG entry cannot be used, beyond its field types; empty when it can.
 * @experimental
 */
export function wagEntryProblems(entry: WagEntryOptions, context: WagEntryContext = {}): string[] {
  const problems: string[] = [];
  if (!WAG_ENTRY_ID_PATTERN.test(entry.id)) problems.push('id must match [a-z0-9-]{1,64}');
  const issuerProblem = wagIssuerProblem(entry.issuer, entry.allowLoopback, context);
  if (issuerProblem) problems.push(`issuer ${issuerProblem}`);

  const keySources = [entry.jwks !== undefined, entry.jwksUri !== undefined, entry.discovery === true];
  if (keySources.filter(Boolean).length !== 1) problems.push('needs exactly one of jwks, jwksUri and discovery: true');
  if (entry.jwksUri !== undefined) {
    const keyUrlProblem = wagKeyUrlProblem(entry.jwksUri, entry.allowLoopback, context);
    if (keyUrlProblem) problems.push(`jwksUri ${keyUrlProblem}`);
  }
  if (entry.jwks !== undefined) problems.push(...wagInlineKeysProblems(entry.jwks.keys));

  const unknownAlgorithms = (entry.algorithms ?? []).filter(
    (algorithm) => !(WAG_SIGNING_ALGORITHMS as readonly string[]).includes(algorithm),
  );
  if (unknownAlgorithms.length > 0) problems.push(`algorithms must be asymmetric: ${unknownAlgorithms.join(', ')}`);
  if (entry.algorithms !== undefined && entry.algorithms.length === 0) problems.push('algorithms must not be empty');

  if (entry.match !== undefined) {
    const claimProblem = wagMatchClaimProblem(entry.match.claim);
    if (claimProblem) problems.push(`match.claim ${claimProblem}`);
    if (entry.match.value.length === 0) problems.push('match.value must not be empty');
  }
  if (entry.tenant !== undefined && entry.audTenants !== undefined) problems.push('set tenant or audTenants, not both');
  if (entry.audTenants !== undefined) problems.push(...wagAudTenantsProblems(entry.audTenants));
  for (const scope of entry.scopes ?? []) {
    const scopeProblem = wagScopeProblem(scope);
    if (scopeProblem) problems.push(scopeProblem);
  }
  problems.push(...wagLifetimeProblems(entry));
  return problems;
}

function wagInlineKeysProblems(keys: readonly Record<string, unknown>[]): string[] {
  const problems: string[] = [];
  if (keys.length === 0) problems.push('jwks must hold at least one key');
  if (keys.length > WAG_MAX_KEYS) problems.push(`jwks holds ${keys.length} keys, at most ${WAG_MAX_KEYS}`);
  if (keys.some((key) => key['kty'] === 'oct' || key['d'] !== undefined))
    problems.push('jwks must hold public keys only');
  return problems;
}

function wagAudTenantsProblems(audTenants: Record<string, string>): string[] {
  const pairs = Object.entries(audTenants);
  if (pairs.length === 0) return ['audTenants must map at least one aud_tenant value'];
  if (pairs.some(([value, tenant]) => value.length === 0 || tenant.length === 0)) {
    return ['audTenants keys and tenants must not be empty'];
  }
  return [];
}

function wagLifetimeProblems(entry: WagEntryOptions): string[] {
  const problems: string[] = [];
  const { accessTokenTtlSeconds, maxAssertionLifetimeSeconds } = entry;
  if (accessTokenTtlSeconds !== undefined && !isWithin(accessTokenTtlSeconds, WAG_MAX_ACCESS_TOKEN_TTL_SECONDS)) {
    problems.push(`accessTokenTtlSeconds must be an integer from 1 to ${WAG_MAX_ACCESS_TOKEN_TTL_SECONDS}`);
  }
  if (
    maxAssertionLifetimeSeconds !== undefined &&
    !isWithin(maxAssertionLifetimeSeconds, WAG_MAX_ASSERTION_LIFETIME_SECONDS)
  ) {
    problems.push(`maxAssertionLifetimeSeconds must be an integer from 1 to ${WAG_MAX_ASSERTION_LIFETIME_SECONDS}`);
  }
  return problems;
}

function isWithin(value: number, max: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= max;
}

/**
 * The fields of any assertion-grant entry the cross-entry checks read.
 * @experimental
 */
export interface WagOverlapCandidate {
  profile: string;
  id?: string;
  issuer: string;
  match?: WagMatch;
}

/**
 * Why two `wag` entries could match one grant, or undefined; other profiles never overlap, as their `typ` differs.
 * @experimental
 */
export function wagEntryOverlap(entries: readonly WagOverlapCandidate[]): string | undefined {
  const byIssuer = new Map<string, WagOverlapCandidate[]>();
  for (const entry of entries) {
    if (entry.profile !== 'wag') continue;
    const group = byIssuer.get(entry.issuer) ?? [];
    group.push(entry);
    byIssuer.set(entry.issuer, group);
  }
  for (const [issuer, group] of byIssuer) {
    if (group.length < 2) continue;
    if (group.some((entry) => entry.match === undefined)) {
      return `entries on '${issuer}' need a match each: an entry without match must be the only one on its issuer`;
    }
    const claims = new Set(group.map((entry) => entry.match?.claim));
    if (claims.size > 1) return `entries on '${issuer}' must match on the same claim`;
    const values = new Set(group.map((entry) => entry.match?.value));
    if (values.size < group.length) return `entries on '${issuer}' must match distinct values`;
  }
  return undefined;
}

/**
 * Why entry ids collide, or undefined: an `id` names one entry, whatever its profile.
 * @experimental
 */
export function duplicateWagEntryId(entries: readonly { id?: string }[]): string | undefined {
  const seen = new Set<string>();
  for (const { id } of entries) {
    if (id === undefined) continue;
    if (seen.has(id)) return `id '${id}' is used by more than one entry`;
    seen.add(id);
  }
  return undefined;
}
