import type { JSONWebKeySet } from '../common/jwt.types';
import type { WagRegistryOptions } from './wag/wag.registry.types';
import type { WagGrantEntry } from './wag/wag.types';

/** Where an entry's signing keys are: inline, or at a URL. */
export interface AssertionGrantKeySource {
  /** Its public keys inline. */
  jwks?: JSONWebKeySet;
  /** Where its public keys are, when not inline: an https URL, or http on a loopback host; anything else fails startup. */
  jwksUri?: string;
}

/** An enterprise identity provider whose ID-JAGs (SEP-990) the token endpoint redeems. */
export interface IdJagGrantEntry extends AssertionGrantKeySource {
  profile: 'id-jag';
  /** Names the entry in logs and caches: `[a-z0-9-]{1,64}`, unique across entries. */
  id?: string;
  /** The identity provider's issuer identifier, exactly as its ID-JAGs' `iss`. */
  issuer: string;
  /** Put before the ID-JAG's `sub` in the token's `sub`; needed on all but one of several `id-jag` entries. */
  subjectPrefix?: string;
  /**
   * Whose users its ID-JAGs name. `'provider'`: the provider's, kept apart from a user of this server with the same
   * subject. `'server'`: this server's own, when the same person has the same subject at both.
   * @default 'provider'
   */
  subjects?: 'provider' | 'server';
  /**
   * Find the provider's keys through its metadata (OpenID Connect Discovery, then RFC 8414), read again within the hour.
   * Not with `jwks` or `jwksUri`.
   */
  discovery?: boolean;
  /**
   * The tenant of every person this entry names. An ID-JAG that names another one, in `aud_tenant` or `tenant`, is
   * refused. Set one of `tenant`, `audTenants` and `tenants`; with none, the entry's people have no tenant.
   */
  tenant?: string;
  /** The tenant for each `aud_tenant` value an ID-JAG may carry; one with no value, or another, is refused. */
  audTenants?: Record<string, string>;
  /**
   * The tenants its ID-JAGs may name themselves: in `tenant`, or in a claim the token keeps (`email`, `name`, `sub`)
   * that a function `auth.tenant` reads. Unset, they may name none; the provider of remote mode may then name any in
   * such a claim.
   */
  tenants?: string[];
  /**
   * The customer this provider belongs to, in your own words. A tenant belongs to one organization: two `id-jag`
   * entries that name the same tenant fail startup unless both have the same `organization`.
   */
  organization?: string;
  /** The apps its people's tokens reach when incremental authorization is on (default none). */
  apps?: string[];
  /** Access token lifetime (default 3600, max 3600). */
  accessTokenTtlSeconds?: number;
  /** The longest an accepted ID-JAG may live, `exp - iat` (default 600, max 3600). */
  maxAssertionLifetimeSeconds?: number;
  /**
   * Accept a client that does not authenticate (a public client, known by its `client_id` alone), so whoever holds an
   * unused ID-JAG can redeem it. Without it, such a client needs an ID-JAG bound to a key it proves with DPoP, and is
   * told the same for an issuer that has an entry and one that has none; with it, anyone can tell that this one has.
   * @default false
   */
  allowPublicClients?: boolean;
}

/** One trusted issuer of JWT authorization grants under one profile, discriminated by `profile`. */
export type AssertionGrantEntry = IdJagGrantEntry | WagGrantEntry;

/** The suffix of a grant profile URN that an entry names: `id-jag` or `wag`. */
export type AssertionGrantProfile = AssertionGrantEntry['profile'];

/**
 * The limits on jwt-bearer token requests.
 * @experimental
 */
export interface AssertionGrantsRateLimit {
  /**
   * Requests per client IP, for every jwt-bearer request; unset, 600 per minute on a server with a `wag` entry and no
   * limit otherwise. `false` turns it off. A hosted platform's agents can share egress IPs, so raise it or turn it off
   * for such a platform and rely on the per-entry `rateLimit`.
   */
  perIp?: false | { maxRequests: number; windowMs?: number };
}

/** `auth.assertionGrants`: the issuers whose JWT authorization grants the token endpoint redeems (RFC 7523). */
export interface AssertionGrantsOptions {
  /** One entry per issuer and profile; may be empty when `registry` is set. */
  issuers: AssertionGrantEntry[];
  /**
   * Keep `wag` entries in the token storage and write them at runtime through the `WagRegistry` service; its presence
   * enables WAG. Needs `JWT_SECRET` and a token storage with compare-and-set (Redis, Upstash, SQLite, D1 or Durable
   * Objects).
   * @experimental
   */
  registry?: WagRegistryOptions;
  /**
   * Accept a token storage that records a used assertion (`jti`) in this instance only (no conditional write, or memory
   * in a distributed or serverless deployment), so each instance accepts it once; logs one warning (default false: such
   * a storage fails startup). For `wag` entries, `maxAgents` then counts agents in the shared token storage without a
   * lock (per instance when there is none), and static entry ids are recorded without a lock and read back.
   */
  allowPerInstanceReplay?: boolean;
  /** The claim a token carries the tenant of its entry in, needed when `auth.tenant` is a function. */
  tenantClaim?: string;
  /**
   * A static documentation URL added as `error_uri` to the refusals an administrator of this server must act on.
   * @experimental
   */
  errorUri?: string;
  /**
   * Answer every refused WAG with one body; the reason goes to the server log only (default false).
   * @experimental
   */
  genericErrors?: boolean;
  /**
   * Limits on jwt-bearer token requests.
   * @experimental
   */
  rateLimit?: AssertionGrantsRateLimit;
}

/** The fields of an entry of any profile that the checks across entries, the lookup and the caches read. */
export interface AssertionGrantEntryFields extends AssertionGrantKeySource {
  profile: string;
  id?: string;
  issuer: string;
  /** A stored entry's revision; a configured entry has none. */
  version?: number;
  /** Find the keys through the issuer's metadata. */
  discovery?: boolean;
  subjectPrefix?: string;
  tenants?: readonly string[];
  /** The one tenant an entry gives every token it issues. */
  tenant?: string;
  /** The tenants an entry maps `aud_tenant` values to. */
  audTenants?: Readonly<Record<string, string>>;
  /** The customer an `id-jag` entry's provider belongs to. */
  organization?: string;
  /** The claim that tells apart the entries of one profile on one issuer. */
  match?: unknown;
}
