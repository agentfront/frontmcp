import { Provider, ProviderScope, type FrontMcpLogger } from '@frontmcp/sdk';
import { adoptRedisClient, createRedisConnection, randomUUID, type FrontMcpRedisClient } from '@frontmcp/utils';

import { OutageLog } from '../cache.store-outage';
import { type CacheStoreInterface, type RedisCacheOptions } from '../cache.types';
import { RELEASE_LOCK_SCRIPT } from './cache-lock.script';

/** How long a command waits for Redis when the config gives no `commandTimeout`. */
const COMMAND_TIMEOUT_MS = 2_000;

@Provider({
  name: 'provider:cache:redis',
  description: 'Redis-based cache provider',
  scope: ProviderScope.GLOBAL,
})
export default class CacheRedisProvider implements CacheStoreInterface {
  private readonly client: FrontMcpRedisClient;
  /** Put on every key here for a client the app made; ioredis puts the `redis` type's own on its commands. */
  private readonly keyPrefix: string;

  /** @param logger - Told when the connection opens and when it fails; the calls of the store reject either way */
  constructor(options: RedisCacheOptions, logger?: Pick<FrontMcpLogger, 'info' | 'error'>) {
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
    const {
      host,
      port,
      password,
      db,
      cluster,
      commandTimeout = COMMAND_TIMEOUT_MS,
      ...ioredisOptions
    } = options.config;
    this.client = createRedisConnection({
      host,
      port,
      password,
      db,
      cluster,
      ioredisOptions: {
        // Redis can have carried out a command whose answer a lost connection cut off. Sent again, it finds its own lock
        // taken, or puts a generation back that another server has renewed since; so it fails. An ioredis Cluster does not
        // read this option, and sends such a command again.
        autoResendUnfulfilledCommands: false,
        ...ioredisOptions,
        commandTimeout,
        // A command that waits for a cluster to come back has the same limit
        ...(cluster && { commandTimeoutIncludesOfflineQueue: true }),
      },
      noErrorListener: true,
    }).client;

    // ioredis reports each failed try to connect, and goes on trying as long as the outage lasts
    const failures = new OutageLog<'connection'>();
    this.client.on('connect', () => {
      failures.worked('connection');
      logger?.info('CachePlugin is connected to Redis');
    });
    this.client.on('error', (error) =>
      failures.failed('connection', () => logger?.error('CachePlugin has a Redis connection error', error)),
    );
  }

  /** Set a value, JSON-encoded so a string, object or JSON primitive reads back with its type */
  async setValue(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    const expiry = ttlSeconds && ttlSeconds > 0 ? ['EX', ttlSeconds] : [];
    try {
      await this.client.set(this.keyPrefix + key, JSON.stringify(value), ...expiry);
    } catch (error) {
      // Redis can still store the value of a command that gave up, late and for its full TTL. When Redis refused it,
      // the entry from before stays.
      if (!isRefusal(error)) this.delete(key).catch(() => undefined);
      throw error;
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

  /**
   * A random value per key, for `ttlSeconds`, or without expiry when it is undefined. One that Redis stores after its
   * command gave up hides entries as any other does. It is not deleted: without a generation, the entries from before
   * the first invalidation would be found again.
   */
  async renewGenerations(generationKeys: readonly string[], ttlSeconds?: number): Promise<void> {
    const expiry = ttlSeconds === undefined ? [] : ['EX', ttlSeconds];
    await Promise.all(
      generationKeys.map((generationKey) => this.client.set(this.keyPrefix + generationKey, randomUUID(), ...expiry)),
    );
  }

  /** `SET key token PX ttlMs NX`: the token, or undefined when another call holds the lock. */
  async acquireLock(key: string, ttlMs: number): Promise<string | undefined> {
    const token = randomUUID();
    const lock = this.keyPrefix + key;
    try {
      if ((await this.client.set(lock, token, 'PX', ttlMs, 'NX')) === 'OK') return token;
      // A client that sends a command again after a lost connection, as a Cluster does, finds the lock it took itself
      return (await this.client.get(lock)) === token ? token : undefined;
    } catch (error) {
      // Redis can still grant the lock, and nobody would hold it. The release leaves the lock of another call alone.
      this.releaseLock(key, token).catch(() => undefined);
      throw error;
    }
  }

  async releaseLock(key: string, token: string): Promise<void> {
    await this.client.eval(RELEASE_LOCK_SCRIPT, 1, this.keyPrefix + key, token);
  }

  /** Gracefully close the Redis connection (a client you passed in stays open: it is yours) */
  async close(): Promise<void> {
    await this.client.quit();
  }
}

/** Whether Redis answered with an error, which starts with a code in capitals (`OOM`, `READONLY`) in every client. */
function isRefusal(error: unknown): boolean {
  return error instanceof Error && /^[A-Z]{2,} /.test(error.message);
}
