import type { Redis as RedisClient, RedisOptions } from 'ioredis';

import type { RedisClientInput, RedisClusterOption } from '@frontmcp/utils';

declare global {
  interface ExtendFrontMcpToolMetadata {
    cache?: CachePluginToolOptions | true;
  }
}

export interface CachePluginToolOptions {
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
}

export interface BaseCachePluginOptions {
  /**
   * Default time to live in seconds. Default is 1 day (86400 seconds).
   */
  defaultTTL?: number;

  /**
   * Tool names or glob patterns to cache.
   * Supports exact names ('tool-name') and wildcards ('namespace:*').
   * Tools matching these patterns use defaultTTL unless they have custom cache metadata.
   *
   * @example
   * ```typescript
   * toolPatterns: ['mintlify:*', 'local:ping', 'api:get-*']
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
   * Most bytes (UTF-8 length of keys and values) the store keeps. When a new entry goes past it,
   * the least recently used entries are removed; a single entry larger than this is not stored.
   * `0` keeps any size.
   * @default 67108864 (64 MiB)
   */
  maxBytes?: number;
};

/**
 * Use global store configuration from @FrontMcp decorator.
 * Requires `redis` to be configured in the main FrontMcp options.
 * Supports both Redis and Vercel KV global configurations.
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
}

export type RedisCacheOptions = RedisClientCachePluginOptions | RedisCachePluginOptions;

export type CachePluginOptions = MemoryCachePluginOptions | RedisCacheOptions | GlobalStoreCachePluginOptions;

export interface CacheStoreInterface {
  setValue(key: string, value: unknown, ttlSeconds?: number): Promise<void>;

  getValue<T = unknown>(key: string, defaultValue?: T): Promise<T | undefined>;

  delete(key: string): Promise<void>;

  exists(key: string): Promise<boolean>;

  close(): Promise<void>;
}
