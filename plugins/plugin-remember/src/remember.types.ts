import { type Redis as RedisClient, type RedisOptions } from 'ioredis';

import { z } from '@frontmcp/lazy-zod';
import type { RedisClientInput, RedisClusterOption, StorageConfig } from '@frontmcp/utils';

import type { RememberAuthInfo } from './providers/remember-identity';

// ─────────────────────────────────────────────────────────────────────────────
// Memory Scopes
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Memory scope determines the visibility and lifetime of stored data.
 */
export type RememberScope = 'session' | 'user' | 'tool' | 'global';

/** Who may write `global` memory through the memory tools: nobody, signed-in callers, or every caller. */
export type RememberGlobalWrite = 'none' | 'authenticated' | 'any';

/**
 * Zod schema for RememberScope validation.
 */
export const rememberScopeSchema = z.enum(['session', 'user', 'tool', 'global']);

// ─────────────────────────────────────────────────────────────────────────────
// Branded Payload Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Brand symbol for compile-time type discrimination.
 */
declare const PayloadBrand: unique symbol;

/**
 * Branded type for memory payloads.
 * Provides compile-time safety for different payload purposes.
 */
export type BrandedPayload<T, Brand extends string> = T & {
  readonly [PayloadBrand]: Brand;
};

/** Approval payload - Tool approval state */
export type ApprovalPayload<T = unknown> = BrandedPayload<T, 'approval'>;

/** Preference payload - User preferences */
export type PreferencePayload<T = unknown> = BrandedPayload<T, 'preference'>;

/** Cache payload - Cached data */
export type CachePayload<T = unknown> = BrandedPayload<T, 'cache'>;

/** State payload - Application state */
export type StatePayload<T = unknown> = BrandedPayload<T, 'state'>;

/** Conversation payload - Conversation history/context */
export type ConversationPayload<T = unknown> = BrandedPayload<T, 'conversation'>;

/** Custom payload - Developer-defined data */
export type CustomPayload<T = unknown> = BrandedPayload<T, 'custom'>;

/**
 * Helper to create a branded payload at runtime.
 * The brand is stored in metadata, not on the value itself.
 */
export function brand<T, B extends string>(data: T, _brand: B): BrandedPayload<T, B> {
  return data as BrandedPayload<T, B>;
}

/**
 * All supported payload brands.
 */
export type PayloadBrandType = 'approval' | 'preference' | 'cache' | 'state' | 'conversation' | 'custom';

// ─────────────────────────────────────────────────────────────────────────────
// Memory Entry
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Stored entry with metadata.
 */
export interface RememberEntry<T = unknown> {
  /** The stored value */
  value: T;

  /** Payload brand for type discrimination */
  brand?: PayloadBrandType;

  /** When the entry was created */
  createdAt: number;

  /** When the entry was last updated */
  updatedAt: number;

  /** When the entry expires (timestamp) */
  expiresAt?: number;

  /** Additional metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Zod schema for RememberEntry validation.
 */
export const rememberEntrySchema = z.object({
  value: z.unknown(),
  brand: z.enum(['approval', 'preference', 'cache', 'state', 'conversation', 'custom']).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  expiresAt: z.number().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

// ─────────────────────────────────────────────────────────────────────────────
// Plugin Options
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Base options for all plugin configurations.
 */
export interface BaseRememberPluginOptions {
  /** Default TTL in seconds for entries without explicit TTL */
  defaultTTL?: number;

  /**
   * Key prefix for all storage keys. By default `remember:<hash>:`, which names the server (`info.name`), so two
   * servers on one store keep their values apart; a value stored under `remember:` before 2.0 is then read until its
   * key is set or forgotten. With a prefix of your own, nothing else is read.
   */
  keyPrefix?: string;

  /**
   * Skip the one-time purge of entries orphaned by the session/tool key-derivation change
   * (GHSA-h6f4-jg8x-38gj) and the namespace encoding (GHSA-225p-f8jh-f3rh).
   *
   * The purge runs automatically, `legacyPurgeDelayMs` after this layout first reached the
   * store, and deletes the pre-`v2` `session:`, `tool:` and `user:` entries under this
   * plugin's `keyPrefix` — they can no longer be read and would otherwise silently appear
   * absent. Set this to `true` only if you are migrating the data yourself.
   *
   * @default false
   */
  skipLegacyPurge?: boolean;

  /**
   * How long the fleet must have been on the `v2:` storage layout before the legacy purge
   * deletes anything.
   *
   * Measured from when the first instance on this layout reached the store, recorded under
   * `<keyPrefix>__layout__` -- not from this process's start, so a deploy or a crash does not
   * reset it. An instance that starts mid-rollout shares the store with the instances it is
   * replacing, and those still read and write the legacy prefixes; the window has to outlast
   * both the rollout and the window in which a bad deploy gets rolled back.
   *
   * @default 86400000 (24 hours)
   */
  legacyPurgeDelayMs?: number;

  /** Encryption configuration */
  encryption?: {
    /** Whether encryption is enabled (default: true) */
    enabled?: boolean;
    /**
     * Secret every encryption key is derived from, in place of `REMEMBER_SECRET` (or `MCP_MEMORY_SECRET` /
     * `MCP_SESSION_SECRET`). Each scope, session and user still gets its own key.
     */
    customKey?: string;
    /**
     * What to do with an entry that a version before 2.0.0 wrote, which is not bound to its key. `'refuse'` does not open
     * it: reading or setting its key throws `RememberEarlierEntryError`, and in a session it reads as missing.
     * `'rewrite'` opens it and stores it again bound to its key, all entries once memory is first used. Set `'rewrite'`
     * for one start after an upgrade only.
     * @default 'refuse'
     */
    earlierValues?: 'refuse' | 'rewrite';
  };

  /** LLM tools configuration */
  tools?: {
    /** Whether to expose tools to LLM (default: false) */
    enabled?: boolean;
    /** Restrict which scopes tools can access. The tools never offer `tool` scope, which is per tool. */
    allowedScopes?: RememberScope[];
    /**
     * Who may write `global` memory through the tools (`remember_this`, `forget`): `'none'` (the default), only
     * signed-in callers (`'authenticated'`), or every caller (`'any'`), anonymous ones included. `global` memory is
     * shared by every caller, so what one stores, every other caller's `recall` reads. Reading it through the tools
     * follows `allowedScopes` alone. `this.remember` in your own code is not affected.
     */
    global?: { write?: RememberGlobalWrite };
    /** Tool name prefix (default: none) */
    prefix?: string;
  };

  /**
   * Per-owner limits: how many values, and how many bytes (as stored), one owner may keep across the session, user and
   * tool scopes. The owner is the signed-in user, else the verified session. A `set()` past a limit fails with
   * `REMEMBER_QUOTA_EXCEEDED`; the `global` scope has no owner and no quota.
   */
  quota?: RememberQuotaOptions;

  /**
   * The longest a value is kept, in seconds, per scope, counted from when it was first stored: a value past it reads
   * as missing and is deleted, `set()` never gives it a longer TTL, and a duty sweeps the expired ones every
   * `sweepEvery` (default `'1h'`).
   */
  retention?: RememberRetentionOptions;

  /**
   * Index the values stored before 2.0 once, so `quota` counts them and the retention sweep removes them: a duty
   * (`remember-reindex`, one process per machine) writes the owner index entries they lack, records when it went over
   * the whole store, and after that reads one key per run. Safe to leave on, and to stop and restart. Off unless set.
   * Needs a store with `setIfAbsent` (`memory`, `redis`, `upstash`, and `storage` on memory, Redis, Upstash, SQLite,
   * Cloudflare D1 or Durable Objects): on another storage (Cloudflare KV, filesystem) it writes nothing and warns.
   */
  reindex?: boolean | RememberReindexOptions;

  /**
   * Semantic recall: each value stored with `set()` is embedded, and `this.remember.search(query)` returns the caller's
   * closest values in a scope. Off unless set; VectoriaDB (an optional peer) loads only for the local embedder.
   */
  semantic?: RememberSemanticOptions;
}

/** Turns texts into vectors: a remote embedding API, or anything else you call. */
export interface RememberEmbedder {
  embed(texts: string[]): Promise<number[][]>;
}

/** `semantic`: which embedder to use and what text of a value to embed. */
export interface RememberSemanticOptions {
  /**
   * `'local'` (default): VectoriaDB's embedding service, a transformers model run in this process
   * (`@huggingface/transformers`). Or your own `{ embed(texts) }`, such as a call to a remote embedding API.
   */
  embedder?: 'local' | RememberEmbedder;
  /** With the local embedder: the model to load. @default 'Xenova/all-MiniLM-L6-v2' */
  model?: string;
  /** With the local embedder: where the model is cached. */
  cacheDir?: string;
  /** The field of an object value to embed (dotted path); the whole value as text when unset. */
  field?: string;
  /** The lowest cosine similarity `search()` returns, from -1 to 1. @default 0.3 */
  minScore?: number;
}

/** `quota`: the most values and bytes one owner may keep. */
export interface RememberQuotaOptions {
  maxEntries?: number;
  maxBytes?: number;
}

/** `reindex`: how often the reindex duty runs while values are left to index, and checks afterwards. */
export interface RememberReindexOptions {
  /** Milliseconds, or a duration such as `'10m'`. @default '10m' */
  every?: number | string;
}

/** `retention`: the maximum age per scope, in seconds, and how often the sweep runs. */
export type RememberRetentionOptions = Partial<Record<RememberScope, number>> & {
  /** How often the retention duty runs: milliseconds, or a duration such as `'30m'`. @default '1h' */
  sweepEvery?: number | string;
};

/**
 * Who `RememberEraser.eraseOwner()` erases: a signed-in user, a caller's auth info, or a session. User memory is keyed
 * by the token's `iss` and the caller's tenant (`auth.tenant`) as well as the user id: pass the same `issuer` (`''` for
 * tokens without an `iss`; a slash at its end does not matter) and `tenant` the user's tokens carry, or the caller's
 * `authInfo` (`this.getAuthInfo()`), else nothing matches.
 */
export type RememberOwner =
  { userId: string; issuer?: string; tenant?: string } | { authInfo: RememberAuthInfo } | { sessionId: string };

/**
 * In-memory storage options.
 */
export interface MemoryRememberPluginOptions extends BaseRememberPluginOptions {
  type: 'memory';
}

/**
 * Redis storage options with connection config.
 */
export interface RedisRememberPluginOptions extends BaseRememberPluginOptions {
  type: 'redis';
  config: {
    host: string;
    port: number;
    password?: string;
    db?: number;
    /** TLS options for the connection; `{}` connects over TLS with the default certificate checks. */
    tls?: RedisOptions['tls'];
    /**
     * The host is a Redis Cluster endpoint (`true`, e.g. an AWS ElastiCache configuration endpoint),
     * or `{ nodes, options }` with seed nodes and ioredis ClusterOptions. A cluster has database 0 only.
     */
    cluster?: RedisClusterOption;
  };
}

/**
 * Redis storage options with existing client.
 */
export interface RedisClientRememberPluginOptions extends BaseRememberPluginOptions {
  type: 'redis-client';
  /**
   * A Redis client you made: an ioredis `Redis` or `Cluster`, a node-redis client or cluster, or a
   * FrontMcpRedisClient. The plugin never closes it; you do, after the server stops.
   */
  client: RedisClient | RedisClientInput;
}

/**
 * Upstash Redis over its REST API (`@upstash/redis`), which runs on edge runtimes.
 */
export interface UpstashRememberPluginOptions extends BaseRememberPluginOptions {
  type: 'upstash';
  /** Upstash REST URL (defaults to UPSTASH_REDIS_REST_URL env var) */
  url?: string;
  /** Upstash REST token (defaults to UPSTASH_REDIS_REST_TOKEN env var) */
  token?: string;
}

/**
 * A `@frontmcp/utils` store, such as a Cloudflare KV namespace, D1 database or Durable Object on Workers:
 * `{ type: 'storage', storage: { type: 'cloudflare-kv' } }`. Cloudflare KV keeps a TTL of 60 seconds or more.
 */
export interface StorageRememberPluginOptions extends BaseRememberPluginOptions {
  type: 'storage';
  /** The store, as `createStorage` from `@frontmcp/utils` takes it. */
  storage: StorageConfig;
}

/**
 * Global store configuration from @FrontMcp decorator.
 * Uses the redis/upstash config from main FrontMcp options.
 */
export interface GlobalStoreRememberPluginOptions extends BaseRememberPluginOptions {
  type: 'global-store';
}

/**
 * Union of all plugin options types.
 */
export type RememberPluginOptions =
  | MemoryRememberPluginOptions
  | RedisRememberPluginOptions
  | RedisClientRememberPluginOptions
  | UpstashRememberPluginOptions
  | StorageRememberPluginOptions
  | GlobalStoreRememberPluginOptions;

/** The options as one server uses them, which `RememberConfigToken` resolves to. */
export type RememberServerOptions = RememberPluginOptions & {
  /**
   * A prefix earlier values are under: one is read while its key has none under `keyPrefix`, and was neither set nor
   * forgotten there since. Only the erasure of an owner or a session, and the retention sweep, delete there.
   */
  earlierKeyPrefix?: string;
};

/**
 * Input type for plugin initialization (allows partial options).
 */
export type RememberPluginOptionsInput = Partial<RememberPluginOptions> & {
  type?: RememberPluginOptions['type'];
};

// ─────────────────────────────────────────────────────────────────────────────
// Accessor Options
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Options for the set() method.
 */
export interface RememberSetOptions {
  /** Memory scope (default: 'session') */
  scope?: RememberScope;
  /** Time-to-live in seconds */
  ttl?: number;
  /** Payload brand for type discrimination */
  brand?: PayloadBrandType;
  /** Additional metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Options for the get() method.
 */
export interface RememberGetOptions<T = unknown> {
  /** Memory scope (default: 'session') */
  scope?: RememberScope;
  /** Default value if key doesn't exist */
  defaultValue?: T;
}

/**
 * Options for the forget() method.
 */
export interface RememberForgetOptions {
  /** Memory scope (default: 'session') */
  scope?: RememberScope;
}

/**
 * Options for the knows() method.
 */
export interface RememberKnowsOptions {
  /** Memory scope (default: 'session') */
  scope?: RememberScope;
}

/**
 * Options for the list() method.
 */
/** `search()`: the scope to search, how many results, and the lowest score. */
export interface RememberSearchOptions {
  scope?: RememberScope;
  /** @default 5 */
  limit?: number;
  /** Overrides `semantic.minScore`. */
  minScore?: number;
}

/** One `search()` result: the key, its value and how close it is to the query (cosine similarity). */
export interface RememberSearchResult<T = unknown> {
  key: string;
  value: T;
  score: number;
  scope: RememberScope;
}

/** `forgetAll()`: one scope, or every scope the caller owns when omitted. */
export interface RememberForgetAllOptions {
  scope?: Exclude<RememberScope, 'global'>;
}

export interface RememberListOptions {
  /** Memory scope (default: 'session') */
  scope?: RememberScope;
  /** Pattern to filter keys (glob-style) */
  pattern?: string;
}
