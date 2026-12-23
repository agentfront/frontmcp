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
   * The tenants its ID-JAGs may name, in `tenant` or in another claim `auth.tenant` reads, none shared with another
   * `id-jag` entry; unset, they may name none. The provider of remote mode may name any in that other claim, unless set.
   */
  tenants?: string[];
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
   * Accept a replay store that holds a used `jti` in this instance only (no conditional write, or memory in a
   * distributed or serverless deployment); logs one warning (default false: such a store fails startup). With it,
   * `maxAgents` counts agents in the shared token storage without a lock (per instance when there is none), and static
   * entry ids are recorded without a lock and read back.
   * @experimental
   */
  allowPerInstanceReplay?: boolean;
  /**
   * The claim a WAG token carries its tenant in, needed when `auth.tenant` is a function.
   * @experimental
   */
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
  /** Find the keys through the issuer's metadata (a `wag` entry). */
  discovery?: boolean;
  subjectPrefix?: string;
  tenants?: readonly string[];
  /** The one tenant an entry of another profile gives every token it issues. */
  tenant?: string;
  /** The tenants an entry of another profile maps `aud_tenant` values to. */
  audTenants?: Readonly<Record<string, string>>;
  /** The claim that tells apart the entries of one profile on one issuer. */
  match?: unknown;
}
