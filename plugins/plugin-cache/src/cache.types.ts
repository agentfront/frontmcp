import type { Redis as RedisClient, RedisOptions } from 'ioredis';

import type { ToolContext } from '@frontmcp/sdk';
import type { RedisClientInput, RedisClusterOption, StorageConfig } from '@frontmcp/utils';

declare global {
  interface ExtendFrontMcpToolMetadata {
    cache?: CachePluginToolOptions | true;
  }
}

/** Application context for a cache key, from the call's tool context; it may return a promise. */
export type CacheKeyBy = (ctx: ToolContext) => unknown;

/** What keeps cache entries apart beyond the tool, its arguments and the caller. */
export interface CacheKeyOptions {
  /**
   * Add application context to the key: entries are kept apart for each value it returns, such as the caller's
   * connected account. A plugin's and a tool's `keyBy` both apply. `keyByGrants` and `keyByCredential(provider)` are
   * ready-made.
   *
   * @example
   * ```typescript
   * cache: { keyBy: (ctx) => ctx.auth.claims['account_id'] }
   * ```
   */
  keyBy?: CacheKeyBy;

  /**
   * `'grants'` keys entries by the caller and a hash of their granted scopes, roles, permissions and apps, so a result
   * computed under broader access is not served under narrower access. `'caller'` keys them by the caller alone, as
   * in 1.x. `'token'` keys them by a hash of the caller's bearer token instead: the strictest isolation, and a call
   * without a token is not cached. A tool's `partition` wins over the plugin's.
   * @default 'grants'
   */
  partition?: 'grants' | 'caller' | 'token';
}

export interface CachePluginToolOptions extends CacheKeyOptions {
  /**
   * Time to live in seconds. Default is 1 day.
   */
  ttl?: number; // default 1 day

  /**
   * If true, every cache hit refreshes the entry's TTL (`ttl`, or the plugin's `defaultTTL`), so an
   * entry that keeps being read stays cached. Without it an entry expires `ttl` seconds after it was
   * written, however often it is read. `cache: true` does not slide.
   * Default is false.
   */
  slideWindow?: boolean;

  /**
   * Tags this tool's entries are filed under, or a function of the call's input that returns them, so
   * `this.cache.invalidate({ tag })` or another tool's `invalidates` can invalidate them.
   *
   * @example
   * ```typescript
   * cache: { ttl: 300, tags: (input) => [`customer:${input.id}`] }
   * ```
   */
  tags?: readonly string[] | CacheInputFunction<readonly string[]>;

  /**
   * Entries this tool makes stale, invalidated after each successful call: tool names, other targets, or a function of
   * the call's input that returns them. A tool that declares `invalidates` is never cached itself.
   *
   * @example
   * ```typescript
   * cache: { invalidates: (input) => [{ tool: 'get_customer', input: { id: input.id } }, 'list_customers'] }
   * ```
   */
  invalidates?: readonly CacheInvalidation[] | CacheInputFunction<readonly CacheInvalidation[]>;
}

/** A function of a tool call's validated input. */
export type CacheInputFunction<Result> = {
  // A method, so a function that declares its own input type is accepted
  fromInput(input: Record<string, unknown>): Result;
}['fromInput'];

/**
 * Cache entries to invalidate:
 * - a tool name, or `{ tool }`: every entry of that tool;
 * - `{ tool, input }`: the entries of that tool for these arguments, for every caller;
 * - `{ tag }`: every entry filed under the tag;
 * - `{ caller: 'current' }`: every entry of the caller making this call.
 *
 * A tool is the calling app's: `app` names another app, and `allApps: true` means the tool of that name in every app.
 */
export type CacheInvalidation =
  | string
  | { tool: string; input?: Record<string, unknown>; app?: string; allApps?: boolean }
  | { tag: string }
  | { caller: 'current' };

export interface BaseCachePluginOptions extends CacheKeyOptions {
  /**
   * Default time to live in seconds. Default is 1 day (86400 seconds).
   */
  defaultTTL?: number;

  /**
   * Tool names or glob patterns to cache. Each is matched with the tool's name (`get_customer`) and with its full
   * name, its app's id first (`crm.get_customer`). `*` stands for any text.
   * Tools matching these patterns use defaultTTL unless they have custom cache metadata.
   *
   * @example
   * ```typescript
   * toolPatterns: ['mintlify.*', 'local.ping', 'get_*']
   * ```
   */
  toolPatterns?: string[];

  /**
   * HTTP header name that clients can send to bypass cache for a specific request.
   * When this header is present with a truthy value ('true' or '1'), cache read/write is skipped.
   *
   * Must start with `x-frontmcp-`: the plugin reads the header from the request context, which
   * keeps only a request's `x-frontmcp-*` headers. Any other name throws
   * `CachePluginConfigurationError` when the plugin is created.
   *
   * @default 'x-frontmcp-disable-cache'
   *
   * @example
   * ```typescript
   * // Plugin config with custom bypass header
   * CachePlugin.init({ type: 'memory', bypassHeader: 'x-frontmcp-no-cache' })
   *
   * // Client request with header
   * fetch('/mcp', { headers: { 'x-frontmcp-disable-cache': 'true' } })
   * // or
   * fetch('/mcp', { headers: { 'x-frontmcp-disable-cache': '1' } })
   * ```
   */
  bypassHeader?: string;

  /**
   * Include the caller's identity in the cache key.
   *
   * On by default (GHSA-r6v6-p4r8-p936). Most cached tools return something that depends on
   * who is asking, and a key built only from the tool and its arguments serves the first
   * caller's response to everyone else.
   *
   * Set this to `false` ONLY for a cache whose entries are identical for every caller --
   * public reference data, a currency table, a static document. Anything derived from the
   * caller's own permissions, tenant or account must leave it on.
   *
   * @default true
   */
  keyByIdentity?: boolean;

  /**
   * Turn on invalidation: `this.cache.invalidate()`, a tool's `cache.tags` and a write tool's `cache.invalidates`.
   * Each lookup then reads the generations of its tool, call, caller and tags first, one more round trip to Redis or
   * Upstash. Off, a lookup makes the same store calls as in 1.15.0, and the invalidation APIs throw
   * `CachePluginConfigurationError`.
   * @default false
   */
  invalidation?: boolean;

  /**
   * Run concurrent identical cache misses once: the first call runs the tool and the others wait for the entry it
   * stores. On Redis and Upstash the first call takes a lock, so calls on other instances wait too. A wait ends
   * after `waitMs` (default 10 seconds), and the call then runs the tool itself. `false` runs every miss.
   * @default true
   */
  singleFlight?: boolean | { waitMs?: number };
}

export interface RedisClientCachePluginOptions extends BaseCachePluginOptions {
  type: 'redis-client';
  /**
   * A Redis client you made: an ioredis `Redis` or `Cluster`, a node-redis client or cluster, or a
   * FrontMcpRedisClient. The plugin never closes it; you do, after the server stops.
   */
  client: RedisClient | RedisClientInput;
  /** Prefix of every cache key, so servers that share one Redis database keep their entries apart. */
  keyPrefix?: string;
}

export interface RedisCachePluginOptions extends BaseCachePluginOptions {
  type: 'redis';
  config: {
    host: string;
    port: number;
    password?: string;
    db?: number;
    /** TLS options for the connection; `{}` connects over TLS with the default certificate checks. */
    tls?: RedisOptions['tls'];
    /** Prefix of every cache key, so servers that share one Redis database keep their entries apart. */
    keyPrefix?: string;
    /**
     * Milliseconds a command waits for Redis, 1 or more. A lookup that gets no answer in that time counts as a miss.
     * @default 2000
     */
    commandTimeout?: number;
    /**
     * How often a command is sent again while Redis can't be reached, within its `commandTimeout`.
     * @default 3
     */
    maxRetriesPerRequest?: number;
    /**
     * The host is a Redis Cluster endpoint (`true`, e.g. an AWS ElastiCache configuration endpoint),
     * or `{ nodes, options }` with seed nodes and ioredis ClusterOptions. A cluster has database 0 only.
     */
    cluster?: RedisClusterOption;
  };
}

export type MemoryCachePluginOptions = BaseCachePluginOptions & {
  type: 'memory';
  /**
   * Most entries the store keeps. When a new entry goes past it, the least recently used entry is
   * removed. `0` keeps any number of entries.
   * @default 10000
   */
  maxEntries?: number;
  /**
   * Most bytes (UTF-8 length of keys and of the values' JSON form) the store keeps. When a new entry goes past it,
   * the least recently used entries are removed; a single entry larger than this is not stored.
   * `0` keeps any size.
   * @default 67108864 (64 MiB)
   */
  maxBytes?: number;
};

/**
 * Use global store configuration from @FrontMcp decorator.
 * Requires `redis` to be configured in the main FrontMcp options.
 * Supports both Redis and Upstash global configurations.
 *
 * @example
 * ```typescript
 * // In main.ts - configure global store
 * @FrontMcp({
 *   redis: { host: 'localhost', port: 6379 },
 *   apps: [MyApp]
 * })
 *
 * // In app - use global store
 * @App({
 *   plugins: [CachePlugin.init({ type: 'global-store' })]
 * })
 * class MyApp {}
 * ```
 */
export interface GlobalStoreCachePluginOptions extends BaseCachePluginOptions {
  type: 'global-store';
  /**
   * Milliseconds a command waits when the server's store is a Redis host or cluster, 1 or more. A lookup that gets no
   * answer in that time counts as a miss. A `client` the server was given keeps its own limit, and so does Upstash.
   * @default 2000
   */
  commandTimeout?: number;
}

/**
 * A cache on a `@frontmcp/utils` store, such as a Cloudflare KV namespace, D1 database or Durable Object on Workers:
 * `CachePlugin.init({ type: 'storage', storage: { type: 'cloudflare-kv' } })`. Cloudflare KV keeps a TTL of 60
 * seconds or more and has no lock, so single-flight waits only within one isolate there.
 */
export interface StorageCachePluginOptions extends BaseCachePluginOptions {
  type: 'storage';
  /**
   * The store, as `createStorage` from `@frontmcp/utils` takes it. For Redis use `type: 'redis'`: on a store of type
   * `redis` a command has no limit, so a call waits as long as a Redis that doesn't answer keeps its connection open.
   */
  storage: StorageConfig;
  /** Prefix of every cache key, so caches that share a store keep their entries apart. @default 'cache:' */
  keyPrefix?: string;
}

export type RedisCacheOptions = RedisClientCachePluginOptions | RedisCachePluginOptions;

export type CachePluginOptions =
  MemoryCachePluginOptions | RedisCacheOptions | StorageCachePluginOptions | GlobalStoreCachePluginOptions;

export interface CacheStoreInterface {
  setValue(key: string, value: unknown, ttlSeconds?: number): Promise<void>;

  getValue<T = unknown>(key: string, defaultValue?: T): Promise<T | undefined>;

  delete(key: string): Promise<void>;

  exists(key: string): Promise<boolean>;

  close(): Promise<void>;

  /**
   * The current generation of each key: null for one never renewed. A cache key holds the generations of its tool,
   * call, caller and tags, so renewing one gives every entry under it a new key.
   */
  readGenerations?(generationKeys: readonly string[]): Promise<(string | null)[]>;

  /**
   * Give each key a new generation, kept for `ttlSeconds` (no expiry when undefined): the entries whose keys held the
   * old one are no longer found. It may expire once every entry it hid has expired.
   */
  renewGenerations?(generationKeys: readonly string[], ttlSeconds?: number): Promise<void>;

  /** Takes the lock `key` for `ttlMs` unless it is held; resolves the token that releases it, or undefined. */
  acquireLock?(key: string, ttlMs: number): Promise<string | undefined>;

  /** Releases the lock `key` if `token` still holds it. */
  releaseLock?(key: string, token: string): Promise<void>;
}
