import { Provider, ProviderScope } from '@frontmcp/sdk';
import { assertValidPattern, createUpstashClient, type UpstashConnection } from '@frontmcp/utils';

import {
  callerKeyOf,
  DELETE_IF_READ_EQUALS_SCRIPT,
  doubledPrefixKey,
  doubledPrefixScan,
  prefixedStoreKey,
  prefixedStorePattern,
  REPLACE_IF_READ_EQUALS_SCRIPT,
  SET_IF_NEITHER_KEY_EXISTS_SCRIPT,
} from './remember-key-prefix';
import type { RememberStoreInterface } from './remember-store.interface';

/**
 * Minimal interface for Upstash client operations.
 */
interface UpstashClient {
  /** Resolves to `'OK'` on write, or `null` when `nx` was set and the key already existed. */
  set(key: string, value: string, options?: { ex?: number; nx?: boolean }): Promise<string | null>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<void>;
  exists(key: string): Promise<number>;
  keys(pattern: string): Promise<string[]>;
  scan(cursor: string | number, options?: { match?: string; count?: number }): Promise<[string | number, string[]]>;
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
}

/**
 * Options for the Upstash provider.
 */
export interface RememberUpstashProviderOptions {
  /** Upstash REST URL (defaults to UPSTASH_REDIS_REST_URL env var) */
  url?: string;
  /** Upstash REST token (defaults to UPSTASH_REDIS_REST_TOKEN env var) */
  token?: string;
  /** Key prefix for all storage keys */
  keyPrefix?: string;
  /** Default TTL in seconds */
  defaultTTL?: number;
}

/**
 * Upstash storage provider for RememberPlugin, over the Upstash REST API (`@upstash/redis`).
 * Provides serverless-compatible, edge-ready storage.
 */
@Provider({
  name: 'provider:remember:upstash',
  description: 'Upstash-based storage provider for RememberPlugin',
  scope: ProviderScope.GLOBAL,
})
export default class RememberUpstashProvider implements RememberStoreInterface {
  private readonly connection: UpstashConnection;
  private client?: Promise<UpstashClient>;
  private readonly keyPrefix: string;
  private readonly defaultTTL?: number;

  constructor(options: RememberUpstashProviderOptions = {}) {
    // Validate partial configuration
    const hasUrl = options.url !== undefined;
    const hasToken = options.token !== undefined;
    if (hasUrl !== hasToken) {
      throw new Error(
        `RememberUpstashProvider: Both 'url' and 'token' must be provided together, or neither. ` +
          `Received: url=${hasUrl ? 'provided' : 'missing'}, token=${hasToken ? 'provided' : 'missing'}`,
      );
    }

    this.connection = { url: options.url, token: options.token };
    this.keyPrefix = options.keyPrefix ?? 'remember:';
    this.defaultTTL = options.defaultTTL;
  }

  /**
   * The client, built on first use from the url and token (or UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)
   * by the shared loader, which a Cloudflare Worker can bundle (#711). Values are read back as
   * stored. A failed attempt is retried.
   */
  private kv(): Promise<UpstashClient> {
    this.client ??= createUpstashClient<UpstashClient>(this.connection).catch((error: unknown) => {
      this.client = undefined;
      throw error;
    });
    return this.client;
  }

  private prefixKey(key: string): string {
    return prefixedStoreKey(this.keyPrefix, key);
  }

  /**
   * Store a value with optional TTL.
   */
  async setValue(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    const fullKey = this.prefixKey(key);
    const strValue = JSON.stringify(value);
    const ttl = ttlSeconds ?? this.defaultTTL;
    const kv = await this.kv();

    if (ttl && ttl > 0) {
      await kv.set(fullKey, strValue, { ex: ttl });
    } else {
      await kv.set(fullKey, strValue);
    }
    await this.deleteDoubledPrefixKey(key);
  }

  /**
   * Store a value only if the key is absent, via the `nx` option.
   *
   * Resolves to `'OK'` when it created the key and `null` when the key already existed, so two
   * callers racing cannot both win. A key that releases up to 1.9.1 may hold under the doubled
   * prefix counts as present too: one script checks both keys and writes, so an entry still there
   * is never shadowed.
   */
  async setIfAbsent(key: string, value: unknown, ttlSeconds?: number): Promise<boolean> {
    const fullKey = this.prefixKey(key);
    const strValue = JSON.stringify(value);
    const ttl = ttlSeconds ?? this.defaultTTL;
    const doubledKey = doubledPrefixKey(this.keyPrefix, key);
    const kv = await this.kv();

    if (doubledKey) {
      const ttlArgument = ttl && ttl > 0 ? String(ttl) : '';
      const created = await kv.eval(SET_IF_NEITHER_KEY_EXISTS_SCRIPT, [fullKey, doubledKey], [strValue, ttlArgument]);
      return Number(created) === 1;
    }

    const result =
      ttl && ttl > 0
        ? await kv.set(fullKey, strValue, { nx: true, ex: ttl })
        : await kv.set(fullKey, strValue, { nx: true });

    return result === 'OK';
  }

  /**
   * Retrieve a value by key.
   */
  async getValue<T = unknown>(key: string, defaultValue?: T): Promise<T | undefined> {
    const kv = await this.kv();
    const raw = (await kv.get(this.prefixKey(key))) ?? (await this.readDoubledPrefixValue(key));

    if (raw === null) return defaultValue;

    try {
      return JSON.parse(raw) as T;
    } catch {
      return raw as unknown as T;
    }
  }

  /**
   * Delete a key.
   */
  async delete(key: string): Promise<void> {
    const kv = await this.kv();
    await kv.del(this.prefixKey(key));
    await this.deleteDoubledPrefixKey(key);
  }

  /**
   * Delete a key only while it holds `expected`, the value `getValue` returned: one Lua script, run by Upstash through
   * its REST API (`EVAL`), compares and deletes, so a write another instance lands meanwhile is kept.
   */
  async deleteIfEquals(key: string, expected: unknown): Promise<boolean> {
    const doubledKey = doubledPrefixKey(this.keyPrefix, key);
    const keys = doubledKey ? [this.prefixKey(key), doubledKey] : [this.prefixKey(key)];
    const kv = await this.kv();
    return Number(await kv.eval(DELETE_IF_READ_EQUALS_SCRIPT, keys, [JSON.stringify(expected)])) === 1;
  }

  /** Set a key to `value` only while it holds `expected`, compared and written by one Lua script. */
  async replaceIfEquals(key: string, expected: unknown, value: unknown, ttlSeconds?: number): Promise<boolean> {
    const doubledKey = doubledPrefixKey(this.keyPrefix, key);
    const keys = doubledKey ? [this.prefixKey(key), doubledKey] : [this.prefixKey(key)];
    const ttl = ttlSeconds ?? this.defaultTTL;
    const ttlArgument = ttl && ttl > 0 ? String(ttl) : '';
    const kv = await this.kv();
    const replaced = await kv.eval(REPLACE_IF_READ_EQUALS_SCRIPT, keys, [
      JSON.stringify(expected),
      JSON.stringify(value),
      ttlArgument,
    ]);
    return Number(replaced) === 1;
  }

  /**
   * Check if a key exists.
   */
  async exists(key: string): Promise<boolean> {
    const kv = await this.kv();
    if ((await kv.exists(this.prefixKey(key))) === 1) return true;
    const doubledKey = doubledPrefixKey(this.keyPrefix, key);
    return doubledKey !== undefined && (await kv.exists(doubledKey)) === 1;
  }

  /**
   * List keys matching a pattern.
   * Uses SCAN for efficient iteration.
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

  private async scan(match: string): Promise<string[]> {
    assertValidPattern(match);
    const found: string[] = [];
    const kv = await this.kv();
    try {
      // SCAN, else KEYS
      let cursor: string | number = 0;
      do {
        const [nextCursor, keys] = await kv.scan(cursor, { match, count: 100 });
        cursor = nextCursor;
        found.push(...keys);
      } while (String(cursor) !== '0');
    } catch {
      // KEYS when SCAN fails; when KEYS fails too, the error goes to the caller, as an empty list would read as no keys
      found.push(...(await kv.keys(match)));
    }
    return found;
  }

  /**
   * The stored text of an entry a release up to 1.9.1 wrote under the doubled key, or null. It is read
   * in place, not copied: the entry keeps its TTL, a rolled-back release still finds it, and a
   * concurrent `delete()` cannot be undone by a copy. The next write or delete of the key removes it.
   */
  private async readDoubledPrefixValue(key: string): Promise<string | null> {
    const doubledKey = doubledPrefixKey(this.keyPrefix, key);
    if (!doubledKey) return null;
    const kv = await this.kv();
    return kv.get(doubledKey);
  }

  /** Drops what releases up to 1.9.1 left under the doubled key, so it cannot come back once this key is gone. */
  private async deleteDoubledPrefixKey(key: string): Promise<void> {
    const doubledKey = doubledPrefixKey(this.keyPrefix, key);
    if (!doubledKey) return;
    const kv = await this.kv();
    await kv.del(doubledKey);
  }

  /**
   * Gracefully close the provider.
   * No-op for Upstash as it uses stateless REST API.
   */
  async close(): Promise<void> {
    // No-op: Upstash uses stateless REST API
  }
}
