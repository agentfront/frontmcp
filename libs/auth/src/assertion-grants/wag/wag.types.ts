import type { JSONWebKeySet } from 'jose';

import type { WagSigningAlgorithm } from './wag.constants';

/**
 * The claim and value that tell apart several entries on one issuer (WAG §6.3).
 * @experimental
 */
export interface WagMatch {
  /** A top-level claim name; never a registered claim, `nickname` or `aud_tenant`. */
  claim: string;
  /** The value the claim holds, compared as a string, byte for byte. */
  value: string;
}

/**
 * What a `policy` callback is given.
 * @experimental
 */
export interface WagPolicyContext {
  /** The verified grant's claims, frozen, with a null prototype and without `nickname`. */
  claims: Readonly<Record<string, unknown>>;
  entry: Readonly<{ id: string; issuer: string; tenant?: string }>;
  /** The scopes the token request asked for. */
  requestedScopes: readonly string[];
  /** The resource the token request named. */
  resource: string;
}

/**
 * The most an agent gets (`string[]`), no narrowing (`undefined`), or a denial (`false`).
 * @experimental
 */
export type WagPolicyResult = readonly string[] | false | undefined;

/**
 * Narrows what a verified grant gets; its result is intersected with the other scope sources, never trusted alone.
 * @experimental
 */
export type WagPolicy = (context: WagPolicyContext) => WagPolicyResult | Promise<WagPolicyResult>;

/**
 * A request budget per window.
 * @experimental
 */
export interface WagRateLimit {
  /** The most requests per window. */
  maxRequests: number;
  /** The window, in milliseconds (default 60000). */
  windowMs?: number;
}

/**
 * A Workload Identity Provider whose Workload Authorization Grants this server accepts.
 * @experimental
 */
export interface WagGrantEntry {
  profile: 'wag';
  /** Immutable, `[a-z0-9-]{1,64}`, unique across every entry, and never reused after the entry is removed. */
  id: string;
  /** The provider's issuer identifier, compared byte for byte with the grant's `iss`. */
  issuer: string;
  /** The provider's public keys inline. Exactly one of `jwks`, `jwksUri` and `discovery` is set. */
  jwks?: JSONWebKeySet;
  /** Where the provider's public keys are. */
  jwksUri?: string;
  /** Find the keys through the issuer's metadata (OpenID Connect Discovery, then RFC 8414). */
  discovery?: boolean;
  /** Allow an http issuer and key URLs on a loopback host, outside production only. */
  allowLoopback?: boolean;
  /** The algorithms a key without its own `alg` is used with (default `['ES256', 'RS256']`). */
  algorithms?: WagSigningAlgorithm[];
  /** The claim that tells this entry apart from others on the same issuer. */
  match?: WagMatch;
  /** The tenant of every token issued for this entry. Not with `audTenants`. */
  tenant?: string;
  /** The tenant for each `aud_tenant` value a grant may carry. Not with `tenant`. */
  audTenants?: Record<string, string>;
  /** The literal scopes a token for this entry may carry (default none). */
  scopes?: string[];
  /** Narrows the scopes per grant, or denies it. */
  policy?: WagPolicy;
  /** Access token lifetime (default 300, max 3600). */
  accessTokenTtlSeconds?: number;
  /** The longest an accepted grant may live, `exp - iat` (default 300, max 300). */
  maxAssertionLifetimeSeconds?: number;
  /** The resources a token for this entry may be issued for, each this server's canonical resource (default it alone). */
  resources?: string[];
  /** The apps a token for this entry reaches when incremental authorization is on (default none). */
  apps?: string[];
  /** The most token requests per window with grants of this entry whose signature verified. */
  rateLimit?: WagRateLimit;
  /** The most distinct agents (`sub` values) this entry admits; an agent already admitted is always accepted. */
  maxAgents?: number;
  /** A stored entry's revision; a configured entry has none. */
  version?: number;
}
