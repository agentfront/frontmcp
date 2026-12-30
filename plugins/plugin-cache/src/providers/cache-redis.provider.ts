import { Provider, ProviderScope } from '@frontmcp/sdk';
import { adoptRedisClient, createRedisConnection, randomUUID, type FrontMcpRedisClient } from '@frontmcp/utils';

import { type CacheStoreInterface, type RedisCacheOptions } from '../cache.types';
import { RELEASE_LOCK_SCRIPT } from './cache-lock.script';

@Provider({
  name: 'provider:cache:redis',
  description: 'Redis-based cache provider',
  scope: ProviderScope.GLOBAL,
})
export default class CacheRedisProvider implements CacheStoreInterface {
  private readonly client: FrontMcpRedisClient;
  /** Put on every key here for a client the app made; ioredis puts the `redis` type's own on its commands. */
  private readonly keyPrefix: string;

  constructor(options: RedisCacheOptions) {
    if (options.type !== 'redis' && options.type !== 'redis-client') {
      throw new Error('Invalid cache provider type');
    }

    if (options.type === 'redis-client') {
      // The app's client (ioredis or node-redis), behind a guard: close() leaves it open
      this.client = adoptRedisClient(options.client as object).client;
      this.keyPrefix = options.keyPrefix ?? '';
      return;
    }
    this.keyPrefix = '';
    // ioredis is loaded when a cache on Redis is built, so a page that never builds one does not bundle it.
    // Every config field goes to ioredis as given (a TLS object, keyPrefix); `cluster` opens a Cluster.
    const { host, port, password, db, cluster, commandTimeout, ...ioredisOptions } = options.config;
    this.client = createRedisConnection({
      host,
      port,
      password,
      db,
      cluster,
      ioredisOptions: {
        ...ioredisOptions,
        ...(commandTimeout !== undefined && { commandTimeout }),
      },
      noErrorListener: true,
    }).client;

    // TODO: migrate to the storage utils
    this.client.on('connect', () => console.log('[Redis] Connected'));
    this.client.on('error', (err) => console.error('[Redis] Error:', err.message));
  }

  /** Set a value (auto-stringifies objects) */
  async setValue(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    const strValue = typeof value === 'string' ? value : JSON.stringify(value);
    if (ttlSeconds && ttlSeconds > 0) {
      await this.client.set(this.keyPrefix + key, strValue, 'EX', ttlSeconds);
    } else {
      await this.client.set(this.keyPrefix + key, strValue);
    }
  }

  /** Get a value and automatically parse JSON if possible */
  async getValue<T = unknown>(key: string, defaultValue?: T): Promise<T | undefined> {
    const raw = await this.client.get(this.keyPrefix + key);
    if (raw === null) return defaultValue;

    try {
      return JSON.parse(raw) as T;
    } catch {
      // fallback for plain string values
      return raw as unknown as T;
    }
  }

  /** Delete a key */
  async delete(key: string): Promise<void> {
    await this.client.del(this.keyPrefix + key);
  }

  /** Check if a key exists */
  async exists(key: string): Promise<boolean> {
    return (await this.client.exists(this.keyPrefix + key)) === 1;
  }

  /** One MGET; on a cluster, whose MGET takes one slot, a GET per key sent together. */
  async readGenerations(generationKeys: readonly string[]): Promise<(string | null)[]> {
    const keys = generationKeys.map((generationKey) => this.keyPrefix + generationKey);
    if (this.client.isCluster) return Promise.all(keys.map((key) => this.client.get(key)));
    return this.client.mget(...keys);
  }

  /** A random value per key, for `ttlSeconds`, or without expiry when it is undefined. */
  async renewGenerations(generationKeys: readonly string[], ttlSeconds?: number): Promise<void> {
    const expiry = ttlSeconds === undefined ? [] : ['EX', ttlSeconds];
    await Promise.all(
      generationKeys.map((generationKey) => this.client.set(this.keyPrefix + generationKey, randomUUID(), ...expiry)),
    );
  }

  /** `SET key token PX ttlMs NX`: the token, or undefined when another call holds the lock. */
  async acquireLock(key: string, ttlMs: number): Promise<string | undefined> {
    const token = randomUUID();
    const reply = await this.client.set(this.keyPrefix + key, token, 'PX', ttlMs, 'NX');
    return reply === 'OK' ? token : undefined;
  }

  async releaseLock(key: string, token: string): Promise<void> {
    await this.client.eval(RELEASE_LOCK_SCRIPT, 1, this.keyPrefix + key, token);
  }

  /** Gracefully close the Redis connection (a client you passed in stays open: it is yours) */
  async close(): Promise<void> {
    await this.client.quit();
  }
}
