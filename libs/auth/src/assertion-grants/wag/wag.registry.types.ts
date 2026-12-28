import type { AuthoritiesMetadata } from '../../authorities/authorities.types';
import type { PrincipalKind } from '../../session/utils/principal';
import type { WagGrantEntry, WagPolicyContext, WagPolicyResult } from './wag.types';

/**
 * A declarative scope rule of a stored entry: a grant whose `claim` holds one of `in` gets at most `scopes`.
 * @experimental
 */
export interface WagRegistryRule {
  /** A top-level claim name, with the rules of `match.claim`; never `nickname`. */
  claim: string;
  /** The string values that select this rule. */
  in: string[];
  /** The literal scopes a grant this rule selects gets at most, within the entry's `scopes`. */
  scopes: string[];
}

/**
 * The server-wide `registry.policy`: the `policy` contract of a static entry, given the stored entry it runs for.
 * @experimental
 */
export type WagRegistryPolicy = (
  entry: Readonly<WagStoredEntry>,
  context: WagPolicyContext,
) => WagPolicyResult | Promise<WagPolicyResult>;

/**
 * The scopes a tenant's stored entries may name; undefined falls back to `allowedScopes`. Called for every tenant an
 * entry names when it is written, and for the token's tenant (undefined: none) for each token.
 * @experimental
 */
export type WagRegistryScopesFor = (
  tenant: string | undefined,
) => readonly string[] | undefined | Promise<readonly string[] | undefined>;

/**
 * `auth.assertionGrants.registry`: `wag` entries kept in the token storage and written at runtime.
 * @experimental
 */
export interface WagRegistryOptions {
  /** How long an instance may use a registry record without reading it again, in seconds (default 0, max 300). */
  maxStalenessSeconds?: number;
  /** The authorities rule a server-wide registry admin passes; any other person administers their own tenant only. */
  admins: AuthoritiesMetadata;
  /** Applies to every stored entry, with the `policy` contract of a static entry. */
  policy?: WagRegistryPolicy;
  /**
   * The scopes each tenant's entries may name and their tokens carry; unset, `allowedScopes`; with neither, stored
   * entries get no scopes.
   */
  scopesFor?: WagRegistryScopesFor;
  /**
   * Earlier values of `JWT_SECRET`, after a rotation: records and id claims sealed with one are still read, and sealed
   * again with `JWT_SECRET` when read or written (every instance reads every record at startup). Each is held to the
   * `JWT_SECRET` length rule. Remove one once an instance started after the last one running it logs that every
   * registry record is sealed with JWT_SECRET.
   */
  previousSecrets?: string[];
}

/**
 * Whether a stored entry issues tokens: `pending` until approved or activated by a grant, `disabled` after `disable`.
 * @experimental
 */
export type WagStoredEntryStatus = 'active' | 'pending' | 'disabled';

/**
 * The fields a registry write may set; anything else is refused.
 * @experimental
 */
export interface WagRegistryEntryInput {
  /** Immutable, `[a-z0-9-]{1,64}`, unique across static and stored entries, never reused after removal. */
  id: string;
  /** Immutable; https only. */
  issuer: string;
  jwks?: WagGrantEntry['jwks'];
  jwksUri?: string;
  discovery?: boolean;
  algorithms?: WagGrantEntry['algorithms'];
  /** Immutable. */
  match?: WagGrantEntry['match'];
  /** Immutable; the writing caller's tenant when unset. */
  tenant?: string;
  audTenants?: Record<string, string>;
  scopes?: string[];
  rules?: WagRegistryRule[];
  accessTokenTtlSeconds?: number;
  maxAssertionLifetimeSeconds?: number;
  resources?: string[];
  apps?: string[];
  rateLimit?: WagGrantEntry['rateLimit'];
  maxAgents?: number;
}

/**
 * The fields `update` may change: every input field but `id`, `issuer`, `match` and `tenant`. In an active entry, a
 * caller who is no registry administrator only narrows `scopes`, `rules`, `algorithms`, `resources`, `maxAgents` and
 * `rateLimit`, and keeps the keys (`jwks`, `jwksUri`, `discovery`); the other fields stay theirs to change.
 * @experimental
 */
export type WagRegistryEntryPatch = Partial<Omit<WagRegistryEntryInput, 'id' | 'issuer' | 'match' | 'tenant'>>;

/**
 * The activation rule of a stored entry: the `aud_tenant` hash a grant matches, and whether every grant carries it.
 * @experimental
 */
export interface WagActivationRule {
  /** SHA-256 (base64url) of the activation value. */
  sha256: string;
  /** False while pending (only an activating grant carries it); true once a grant activated the entry. */
  required: boolean;
}

/**
 * The person who wrote a stored entry.
 * @experimental
 */
export interface WagRegistryWriter {
  sub: string;
  tenant?: string;
}

/**
 * A `wag` entry as the registry stores it.
 * @experimental
 */
export interface WagStoredEntry extends WagRegistryEntryInput {
  profile: 'wag';
  status: WagStoredEntryStatus;
  /** Raised by every write of this entry. */
  version: number;
  createdBy: WagRegistryWriter;
  createdAt: string;
  updatedAt: string;
  /** The SHA-256 (base64url) of the value a grant carries as `aud_tenant` to activate this pending entry. */
  activationSha256?: string;
  /** Set once a grant activated the entry: every later grant carries the same `aud_tenant`. */
  requiresActivationAudTenant?: boolean;
}

/**
 * The caller of a registry operation, as the server verified it.
 * @experimental
 */
export interface WagRegistryActor {
  /** The caller's subject. */
  sub: string;
  kind: PrincipalKind;
  /** The caller's tenant (`auth.tenant`). */
  tenant?: string;
  /** Whether the caller passes `registry.admins`. */
  registryAdmin: boolean;
  /** The request the call belongs to, for the audit record. */
  requestId?: string;
  /** Asks the person to confirm a write, `writeKey` naming that write and version; refused when it answers false. */
  confirm?: (prompt: string, writeKey: string) => Promise<boolean>;
}

/**
 * What a registry write did.
 * @experimental
 */
export type WagRegistryAction = 'add' | 'update' | 'approve' | 'disable' | 'remove' | 'activate' | 'overlap-disable';

/**
 * One audit record per registry write.
 * @experimental
 */
export interface WagRegistryAuditRecord {
  /** The writer's subject; `wag:<entry id>:<grant sub>` for an activation by grant, `server` for a startup change. */
  actor: string;
  tenant?: string;
  action: WagRegistryAction;
  entry: string;
  before: WagStoredEntry | null;
  after: WagStoredEntry | null;
  /** ISO 8601. */
  time: string;
  requestId?: string;
}

/**
 * What `add` returns: the stored entry and, for a pending entry, its activation value, returned this once.
 * @experimental
 */
export interface WagRegistryAddResult {
  entry: WagStoredEntry;
  activationValue?: string;
}

/**
 * One page of `list`.
 * @experimental
 */
export interface WagRegistryPage {
  entries: WagStoredEntry[];
  /** Pass it to the next `list` call; unset on the last page. */
  cursor?: string;
}

/**
 * The registry operations a tool or job calls, as the caller of the request.
 * @experimental
 */
export interface WagRegistryApi {
  add(entry: WagRegistryEntryInput): Promise<WagRegistryAddResult>;
  update(id: string, patch: WagRegistryEntryPatch): Promise<WagStoredEntry>;
  /** With `version`, the one the person was shown, an entry at another one is refused with `RegistryConflictError`. */
  approve(id: string, options?: { version?: number }): Promise<WagStoredEntry>;
  disable(id: string): Promise<WagStoredEntry>;
  remove(id: string): Promise<void>;
  get(id: string): Promise<WagStoredEntry | undefined>;
  list(options?: { cursor?: string; limit?: number }): Promise<WagRegistryPage>;
}
