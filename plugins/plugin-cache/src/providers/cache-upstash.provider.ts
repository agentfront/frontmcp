import { Provider, ProviderScope } from '@frontmcp/sdk';
import { createUpstashClient, randomUUID, type UpstashConnection } from '@frontmcp/utils';

import { type CacheStoreInterface } from '../cache.types';
import { RELEASE_LOCK_SCRIPT } from './cache-lock.script';

export interface CacheUpstashProviderOptions {
  url?: string;
  token?: string;
  keyPrefix?: string;
  defaultTTL?: number;
}

/** Minimal interface for Upstash client operations used by the cache provider */
interface UpstashClient {
  set(key: string, value: string, options?: { ex?: number; px?: number; nx?: boolean }): Promise<unknown>;
  get(key: string): Promise<unknown>;
  del(key: string): Promise<void>;
  exists(key: string): Promise<number>;
  mget(...keys: string[]): Promise<unknown[]>;
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
}

@Provider({
  name: 'provider:cache:upstash',
  description: 'Upstash-based cache provider',
  scope: ProviderScope.GLOBAL,
})
export default class CacheUpstashProvider implements CacheStoreInterface {
  private readonly connection: UpstashConnection;
  private client?: Promise<UpstashClient>;
  private readonly keyPrefix: string;
  private readonly defaultTTL: number;

  constructor(options: CacheUpstashProviderOptions = {}) {
    // Validate partial configuration - both url and token must be provided together, or neither
    const hasUrl = options.url !== undefined;
    const hasToken = options.token !== undefined;
    if (hasUrl !== hasToken) {
      throw new Error(
        `CacheUpstashProvider: Both 'url' and 'token' must be provided together, or neither. ` +
          `Received: url=${hasUrl ? 'provided' : 'missing'}, token=${hasToken ? 'provided' : 'missing'}`,
      );
    }

    this.connection = { url: options.url, token: options.token };
    this.keyPrefix = options.keyPrefix ?? 'cache:';
    this.defaultTTL = options.defaultTTL ?? 60 * 60 * 24; // 1 day default
  }

  /**
   * The client, built on first use from the url and token (or UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)
   * by the shared loader, which a Cloudflare Worker can bundle (#711). A failed attempt is retried.
   */
  private kv(): Promise<UpstashClient> {
    this.client ??= createUpstashClient<UpstashClient>(this.connection).catch((error: unknown) => {
      this.client = undefined;
      throw error;
    });
    return this.client;
  }

  private prefixKey(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  /** Set a value, JSON-encoded so a string, object or JSON primitive reads back with its type */
  async setValue(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    const strValue = JSON.stringify(value);
    const ttl = ttlSeconds ?? this.defaultTTL;
    const kv = await this.kv();

    if (ttl > 0) {
      await kv.set(this.prefixKey(key), strValue, { ex: ttl });
    } else {
      await kv.set(this.prefixKey(key), strValue);
    }
  }

  /** Get a value and automatically parse JSON if possible */
  async getValue<T = unknown>(key: string, defaultValue?: T): Promise<T | undefined> {
    const kv = await this.kv();
    const raw = await kv.get(this.prefixKey(key));
    if (raw === null || raw === undefined) return defaultValue;

    // Values come back exactly as stored; parse JSON when the value is JSON
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw) as T;
      } catch {
        return raw as unknown as T;
      }
    }

    return raw as T;
  }

  /** Delete a key */
  async delete(key: string): Promise<void> {
    const kv = await this.kv();
    await kv.del(this.prefixKey(key));
  }

  /** Check if a key exists */
  async exists(key: string): Promise<boolean> {
    const kv = await this.kv();
    return (await kv.exists(this.prefixKey(key))) === 1;
  }

  /** One MGET request. */
  async readGenerations(generationKeys: readonly string[]): Promise<(string | null)[]> {
    const kv = await this.kv();
    const values = await kv.mget(...generationKeys.map((generationKey) => this.prefixKey(generationKey)));
    return values.map((value) => (typeof value === 'string' ? value : null));
  }

  /** A random value per key, for `ttlSeconds`, or without expiry when it is undefined. */
  async renewGenerations(generationKeys: readonly string[], ttlSeconds?: number): Promise<void> {
    const kv = await this.kv();
    const options = ttlSeconds === undefined ? undefined : { ex: ttlSeconds };
    await Promise.all(
      generationKeys.map((generationKey) => kv.set(this.prefixKey(generationKey), randomUUID(), options)),
    );
  }

  /** Takes the lock unless another call holds it: the token, or undefined. */
  async acquireLock(key: string, ttlMs: number): Promise<string | undefined> {
    const kv = await this.kv();
    const token = randomUUID();
    const lock = this.prefixKey(key);
    if ((await kv.set(lock, token, { px: ttlMs, nx: true })) === 'OK') return token;
    // The client sends a request again after a network failure, and then finds the lock it took itself
    return (await kv.get(lock)) === token ? token : undefined;
  }

  async releaseLock(key: string, token: string): Promise<void> {
    const kv = await this.kv();
    await kv.eval(RELEASE_LOCK_SCRIPT, [this.prefixKey(key)], [token]);
  }

  /** Gracefully close the provider (no-op for Upstash - stateless REST API) */
  async close(): Promise<void> {
    // No-op: Upstash uses stateless REST API, no connection to close
  }
}
