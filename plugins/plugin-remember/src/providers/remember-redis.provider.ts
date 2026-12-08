import { Provider, ProviderScope } from '@frontmcp/sdk';
import {
  adoptRedisClient,
  createRedisConnection,
  isRedisClusterClient,
  scanRedisKeys,
  type FrontMcpRedisClient,
} from '@frontmcp/utils';

import type { RedisClientRememberPluginOptions, RedisRememberPluginOptions } from '../remember.types';
import {
  callerKeyOf,
  doubledPrefixKey,
  doubledPrefixScan,
  prefixedStoreKey,
  prefixedStorePattern,
  SET_IF_NEITHER_KEY_EXISTS_SCRIPT,
} from './remember-key-prefix';
import type { RememberStoreInterface } from './remember-store.interface';

/** Deletes KEYS[1] only while it holds ARGV[1]. */
const DELETE_IF_EQUALS_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

/** Sets KEYS[1] to ARGV[2], with ARGV[3] seconds of TTL when it is not empty, only while it holds ARGV[1]. */
const REPLACE_IF_EQUALS_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[3] ~= '' then redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]) else redis.call('SET', KEYS[1], ARGV[2]) end
return 1
`;

/**
 * Combined options type for Redis provider.
 */
export type RedisRememberOptions = RedisRememberPluginOptions | RedisClientRememberPluginOptions;

/**
 * Redis storage provider for RememberPlugin.
 * Provides persistent, distributed storage with native TTL support.
 */
@Provider({
  name: 'provider:remember:redis',
  description: 'Redis-based storage provider for RememberPlugin',
  scope: ProviderScope.GLOBAL,
})
export default class RememberRedisProvider implements RememberStoreInterface {
  private readonly client: FrontMcpRedisClient;
  /**
   * Prefix prepended to Redis keys that don't already start with it.
   * Include any separator (e.g., "myapp:" or "user:123:") as part of the prefix.
   */
  private readonly keyPrefix: string;
  /** TTL in seconds for values stored without one. */
  private readonly defaultTTL?: number;
  /** True if this provider created the client (and should close it), false if externally provided */
  private readonly ownsClient: boolean;

  constructor(options: RedisRememberOptions) {
    this.keyPrefix = options.keyPrefix ?? '';
    this.defaultTTL = options.defaultTTL;

    if (options.type === 'redis-client') {
      // The app's client (ioredis or node-redis), behind a guard that never closes it
      this.client = adoptRedisClient(options.client as object).client;
      this.ownsClient = false;
      return;
    }

    this.ownsClient = true;

    // ioredis is loaded when a store on Redis is built, so a page that never builds one does not bundle it.
    // Every config field goes to ioredis as given (a TLS object); `cluster` opens a Cluster.
    const { host, port, password, db, cluster, ...ioredisOptions } = options.config;
    this.client = createRedisConnection({
      host,
      port,
      password,
      db,
      cluster,
      ioredisOptions,
      noErrorListener: true,
    }).client;

    this.client.on('connect', () => {
      // Silent connect - log only in debug mode (strict check for 'true')
      if (process.env['DEBUG'] === 'true') {
        console.log('[RememberPlugin:Redis] Connected');
      }
    });

    this.client.on('error', (err) => {
      console.error('[RememberPlugin:Redis] Error:', err.message);
    });
  }

  /**
   * Store a value with optional TTL.
   *
   * @param key - The key to store under
   * @param value - The value to store (must not be undefined)
   * @param ttlSeconds - Optional TTL in seconds (must be positive integer if provided)
   * @throws Error if value is undefined or ttlSeconds is invalid
   */
  async setValue(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    // Validate value is not undefined (JSON.stringify(undefined) returns undefined, not a string)
    if (value === undefined) {
      throw new Error('Cannot store undefined value. Use null or delete the key instead.');
    }

    // Validate ttlSeconds if provided
    if (ttlSeconds !== undefined) {
      if (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds)) {
        throw new Error(`Invalid TTL: expected a number, got ${typeof ttlSeconds}`);
      }
      if (ttlSeconds <= 0) {
        throw new Error(`Invalid TTL: must be positive, got ${ttlSeconds}`);
      }
      if (!Number.isInteger(ttlSeconds)) {
        throw new Error(`Invalid TTL: must be an integer, got ${ttlSeconds}`);
      }
    }

    const fullKey = prefixedStoreKey(this.keyPrefix, key);
    const strValue = JSON.stringify(value);
    const ttl = ttlSeconds ?? this.defaultTTL;

    if (ttl !== undefined && ttl > 0) {
      await this.client.set(fullKey, strValue, 'EX', ttl);
    } else {
      await this.client.set(fullKey, strValue);
    }
    await this.deleteDoubledPrefixKey(key);
  }

  /**
   * Store a value only if the key is absent, via Redis `SET ... NX`.
   *
   * `set` resolves to `'OK'` when it created the key and `null` when the key already existed,
   * so the whole check-and-write is one round trip and two callers racing cannot both win.
   * A key that releases up to 1.9.1 may hold under the doubled prefix counts as present too: one
   * script checks both keys and writes, so an entry still there is never shadowed.
   */
  async setIfAbsent(key: string, value: unknown, ttlSeconds?: number): Promise<boolean> {
    const fullKey = prefixedStoreKey(this.keyPrefix, key);
    const strValue = JSON.stringify(value);
    const ttl = ttlSeconds ?? this.defaultTTL;
    const hasTtl = ttl !== undefined && ttl > 0;
    const doubledKey = doubledPrefixKey(this.keyPrefix, key);

    // On a cluster the doubled key lives in another hash slot, so one script can't check both: the
    // legacy key is checked first, then the key is set if absent. A legacy entry still there wins,
    // as it does in the script.
    if (doubledKey && isRedisClusterClient(this.client)) {
      if ((await this.client.exists(doubledKey)) === 1) return false;
    } else if (doubledKey) {
      const ttlArgument = hasTtl ? String(ttl) : '';
      const created = await this.client.eval(
        SET_IF_NEITHER_KEY_EXISTS_SCRIPT,
        2,
        fullKey,
        doubledKey,
        strValue,
        ttlArgument,
      );
      return created === 1;
    }

    const result = hasTtl
      ? await this.client.set(fullKey, strValue, 'EX', ttl, 'NX')
      : await this.client.set(fullKey, strValue, 'NX');

    return result === 'OK';
  }

  /**
   * Retrieve a value by key.
   *
   * Returns the parsed JSON value if successful, or `defaultValue` if:
   * - The key does not exist
   * - The stored value is not valid JSON (malformed or legacy data)
   *
   * @param key - The key to retrieve
   * @param defaultValue - Value to return if key doesn't exist or parsing fails
   * @returns The parsed value as T, or defaultValue/undefined
   */
  async getValue<T = unknown>(key: string, defaultValue?: T): Promise<T | undefined> {
    const raw =
      (await this.client.get(prefixedStoreKey(this.keyPrefix, key))) ?? (await this.readDoubledPrefixValue(key));

    if (raw === null) return defaultValue;

    try {
      return JSON.parse(raw) as T;
    } catch {
      // Return defaultValue for malformed/legacy data rather than unsafe cast
      return defaultValue;
    }
  }

  /**
   * Delete a key.
   */
  async delete(key: string): Promise<void> {
    await this.client.del(prefixedStoreKey(this.keyPrefix, key));
    await this.deleteDoubledPrefixKey(key);
  }

  /** Delete a key only while it holds `expected`, compared and deleted by one script. */
  async deleteIfEquals(key: string, expected: unknown): Promise<boolean> {
    const fullKey = prefixedStoreKey(this.keyPrefix, key);
    return Number(await this.client.eval(DELETE_IF_EQUALS_SCRIPT, 1, fullKey, JSON.stringify(expected))) === 1;
  }

  /** Set a key to `value` only while it holds `expected`, compared and written by one script. */
  async replaceIfEquals(key: string, expected: unknown, value: unknown, ttlSeconds?: number): Promise<boolean> {
    const fullKey = prefixedStoreKey(this.keyPrefix, key);
    const ttl = ttlSeconds ?? this.defaultTTL;
    const ttlArgument = ttl !== undefined && ttl > 0 ? String(ttl) : '';
    const replaced = await this.client.eval(
      REPLACE_IF_EQUALS_SCRIPT,
      1,
      fullKey,
      JSON.stringify(expected),
      JSON.stringify(value),
      ttlArgument,
    );
    return Number(replaced) === 1;
  }

  /**
   * Check if a key exists.
   */
  async exists(key: string): Promise<boolean> {
    if ((await this.client.exists(prefixedStoreKey(this.keyPrefix, key))) === 1) return true;
    const doubledKey = doubledPrefixKey(this.keyPrefix, key);
    return doubledKey !== undefined && (await this.client.exists(doubledKey)) === 1;
  }

  /**
   * List keys matching a pattern.
   * Uses Redis SCAN for efficient iteration.
   */
  async keys(pattern = '*'): Promise<string[]> {
    const result = new Set<string>();
    for (const key of await this.scan(prefixedStorePattern(this.keyPrefix, pattern))) {
      result.add(callerKeyOf(this.keyPrefix, pattern, key));
    }
    const doubled = doubledPrefixScan(this.keyPrefix, pattern);
    if (doubled) {
      for (const key of await this.scan(doubled.match)) {
        if (doubled.matches(key)) result.add(key.slice(this.keyPrefix.length));
      }
    }
    return [...result];
  }

  /** SCAN for `match`: on a single node as before, on every master of a cluster. */
  private async scan(match: string): Promise<string[]> {
    return scanRedisKeys(this.client, match, 100);
  }

  /**
   * The stored text of an entry a release up to 1.9.1 wrote under the doubled key, or null. It is read
   * in place, not copied: the entry keeps its TTL, a rolled-back release still finds it, and a
   * concurrent `delete()` cannot be undone by a copy. The next write or delete of the key removes it.
   */
  private async readDoubledPrefixValue(key: string): Promise<string | null> {
    const doubledKey = doubledPrefixKey(this.keyPrefix, key);
    return doubledKey ? this.client.get(doubledKey) : null;
  }

  /** Drops what releases up to 1.9.1 left under the doubled key, so it cannot come back once this key is gone. */
  private async deleteDoubledPrefixKey(key: string): Promise<void> {
    const doubledKey = doubledPrefixKey(this.keyPrefix, key);
    if (doubledKey) await this.client.del(doubledKey);
  }

  /**
   * Gracefully close the Redis connection.
   * Only closes if this provider owns the client (created it internally).
   * Externally-provided clients are left open for the caller to manage.
   */
  async close(): Promise<void> {
    if (this.ownsClient) {
      await this.client.quit();
    }
  }
}
