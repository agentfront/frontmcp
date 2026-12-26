/**
 * Upstash Redis Storage Adapter
 *
 * Upstash Redis (REST-based) storage implementation for edge deployment.
 * Supports pub/sub via Upstash's REST API with polling mechanism.
 */

import { runSharedWork } from '../../async-context';
import { StorageConfigError, StorageConnectionError } from '../errors';
import type {
  CompareAndSetOptions,
  MessageHandler,
  SetMemberOptions,
  SetOptions,
  Unsubscribe,
  UpstashAdapterOptions,
} from '../types';
import {
  ADD_TO_SET_SCRIPT,
  COMPARE_AND_DELETE_SCRIPT,
  COMPARE_AND_EXPIRE_SCRIPT,
  COMPARE_AND_SET_SCRIPT,
  EXTEND_TTL_SCRIPT,
  REMOVE_FROM_SET_SCRIPT,
  SET_MEMBERS_SCRIPT,
} from '../utils/compare-and-delete';
import { assertValidPattern } from '../utils/pattern';
import { validateOptionalTTL, validateTTL } from '../utils/ttl';
import { BaseStorageAdapter } from './base';

// Type for @upstash/redis client
type UpstashRedis = {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string, options?: { ex?: number; nx?: boolean; xx?: boolean }) => Promise<string | null>;
  del: (...keys: string[]) => Promise<number>;
  exists: (...keys: string[]) => Promise<number>;
  mget: (...keys: string[]) => Promise<(string | null)[]>;
  expire: (key: string, seconds: number) => Promise<number>;
  ttl: (key: string) => Promise<number>;
  incr: (key: string) => Promise<number>;
  decr: (key: string) => Promise<number>;
  incrby: (key: string, increment: number) => Promise<number>;
  eval: (script: string, keys: string[], args: string[]) => Promise<unknown>;
  scan: (cursor: number, options?: { match?: string; count?: number }) => Promise<[string, string[]]>;
  publish: (channel: string, message: string) => Promise<number>;
  lpush: (key: string, ...values: string[]) => Promise<number>;
  brpop: (key: string, timeout: number) => Promise<[string, string] | null>;
  rpop: (key: string) => Promise<string | null>;
};

/** The part of `@upstash/redis` the adapter uses. */
interface UpstashRedisModule {
  Redis: new (config: { url: string; token: string; automaticDeserialization: boolean }) => UpstashRedis;
}

/**
 * Load `@upstash/redis` when the adapter connects, so a server that never uses it does not need it
 * installed. A literal dynamic `import()`, not `require()`: in this package's ESM build a lazy
 * `require()` is a `createRequire` call that wrangler cannot bundle, so the module was missing on
 * Cloudflare Workers even when installed (#711). Wrangler resolves the import to the package's
 * `workerd` build.
 */
async function loadUpstashRedis(): Promise<UpstashRedisModule> {
  try {
    const mod = (await import('@upstash/redis')) as unknown as Partial<UpstashRedisModule> & {
      default?: UpstashRedisModule;
    };
    // Node's ESM view of the CommonJS build exposes the exports on `default` too.
    const resolved = typeof mod.Redis === 'function' ? mod : mod.default;
    if (!resolved || typeof resolved.Redis !== 'function') throw new Error('Redis missing');
    return resolved as UpstashRedisModule;
  } catch {
    throw new Error(
      '@upstash/redis is required for Upstash storage adapter. Install it with: npm install @upstash/redis',
    );
  }
}

/** A failure of `@upstash/redis` without what the client writes after the reason: the command, or the answer it got. */
function reasonOf(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const reason = error.message
    .replace(/, command was: [^]*$/, '')
    .replace(/^(Unable to parse response body): [^]*$/, '$1');
  if (reason === error.message) return error;
  const cut = new Error(reason);
  cut.name = error.name;
  return cut;
}

/** The client, or what it makes (a pipeline, a script, `json`), with failures that give their reason alone. */
function withReasonsAlone<Client extends object>(client: Client): Client {
  const covered = (value: unknown): unknown => {
    if (value instanceof Promise) {
      return value.catch((error: unknown) => {
        throw reasonOf(error);
      });
    }
    return typeof value === 'object' && value !== null ? withReasonsAlone(value) : value;
  };
  return new Proxy(client, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name, target);
      if (typeof member !== 'function') return covered(member);
      return (...args: unknown[]) => covered(Reflect.apply(member, target, args));
    },
  });
}

/** Where an Upstash client connects; both default to `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`. */
export interface UpstashConnection {
  url?: string;
  token?: string;
}

/**
 * Build an `@upstash/redis` REST client that reads values back exactly as stored, for a store that
 * talks to Upstash directly rather than through {@link UpstashStorageAdapter}. A command that fails rejects with the
 * reason alone.
 *
 * @param connection - URL and token; each falls back to its environment variable
 * @returns The client, typed as the subset of it the caller uses
 */
export async function createUpstashClient<TClient = UpstashRedis>(
  connection: UpstashConnection = {},
): Promise<TClient> {
  const url = connection.url ?? process.env['UPSTASH_REDIS_REST_URL'];
  const token = connection.token ?? process.env['UPSTASH_REDIS_REST_TOKEN'];
  if (!url || !token) {
    throw new StorageConfigError(
      'upstash',
      'Pass url and token, or set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.',
    );
  }
  const { Redis } = await loadUpstashRedis();
  return withReasonsAlone(new Redis({ url, token, automaticDeserialization: false })) as unknown as TClient;
}

/**
 * Polling interval for pub/sub in milliseconds.
 */
const PUBSUB_POLL_INTERVAL_MS = 100;

/**
 * Upstash Redis storage adapter.
 *
 * Features:
 * - REST-based storage for edge deployment
 * - Native TTL support
 * - Pub/sub support via list-based polling
 *
 * @example
 * ```typescript
 * const adapter = new UpstashStorageAdapter({
 *   url: process.env.UPSTASH_REDIS_REST_URL,
 *   token: process.env.UPSTASH_REDIS_REST_TOKEN,
 *   enablePubSub: true,
 * });
 *
 * await adapter.connect();
 * await adapter.set('key', 'value', { ttlSeconds: 300 });
 * const value = await adapter.get('key');
 *
 * // Pub/sub
 * const unsubscribe = await adapter.subscribe('channel', (msg) => console.log(msg));
 * await adapter.publish('channel', 'hello');
 *
 * await adapter.disconnect();
 * ```
 */
export class UpstashStorageAdapter extends BaseStorageAdapter {
  protected readonly backendName = 'upstash';

  private client?: UpstashRedis;
  private readonly options: UpstashAdapterOptions;
  private readonly keyPrefix: string;
  private readonly pubSubEnabled: boolean;

  // Pub/sub state
  private readonly subscriptionHandlers = new Map<string, Set<MessageHandler>>();
  private readonly pollingIntervals = new Map<string, ReturnType<typeof setInterval>>();

  constructor(options: UpstashAdapterOptions = {}) {
    super();

    // Get URL and token from options or environment
    const url = options.url ?? process.env['UPSTASH_REDIS_REST_URL'];
    const token = options.token ?? process.env['UPSTASH_REDIS_REST_TOKEN'];

    if (!url || !token) {
      throw new StorageConfigError(
        'upstash',
        'UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be provided via options or environment variables.',
      );
    }

    this.options = { ...options, url, token };
    this.keyPrefix = options.keyPrefix ?? '';
    this.pubSubEnabled = options.enablePubSub ?? false;
  }

  // ============================================
  // Connection Lifecycle
  // ============================================

  async connect(): Promise<void> {
    if (this.connected) return;

    try {
      const { Redis } = await loadUpstashRedis();
      const url = this.options.url;
      const token = this.options.token;
      if (!url || !token) {
        throw new StorageConfigError('upstash', 'URL and token are required');
      }
      // Read values back exactly as stored; @upstash/redis would otherwise JSON-parse them.
      this.client = withReasonsAlone(new Redis({ url, token, automaticDeserialization: false }));

      // Test connection
      await this.client.exists('__healthcheck__');
      this.connected = true;
    } catch (e) {
      throw new StorageConnectionError(
        'Failed to connect to Upstash Redis',
        e instanceof Error ? e : undefined,
        'upstash',
      );
    }
  }

  async disconnect(): Promise<void> {
    if (!this.connected) return;

    // Stop all polling intervals
    for (const interval of this.pollingIntervals.values()) {
      clearInterval(interval);
    }
    this.pollingIntervals.clear();
    this.subscriptionHandlers.clear();

    this.client = undefined;
    this.connected = false;
  }

  async ping(): Promise<boolean> {
    if (!this.client) return false;
    try {
      await this.client.exists('__healthcheck__');
      return true;
    } catch {
      return false;
    }
  }

  // ============================================
  // Connection Helpers
  // ============================================

  /**
   * Get the connected Upstash client, throwing if not connected.
   */
  private getConnectedClient(): UpstashRedis {
    this.ensureConnected();
    if (!this.client) {
      throw new StorageConnectionError('Upstash client not connected', undefined, 'upstash');
    }
    return this.client;
  }

  // ============================================
  // Core Operations
  // ============================================

  async get(key: string): Promise<string | null> {
    return this.getConnectedClient().get(this.prefixKey(key));
  }

  protected async doSet(key: string, value: string, options?: SetOptions): Promise<void> {
    const client = this.getConnectedClient();
    const prefixedKey = this.prefixKey(key);
    const setOptions: { ex?: number; nx?: boolean; xx?: boolean } = {};

    if (options?.ttlSeconds) {
      setOptions.ex = options.ttlSeconds;
    }
    if (options?.ifNotExists) {
      setOptions.nx = true;
    } else if (options?.ifExists) {
      setOptions.xx = true;
    }

    await client.set(prefixedKey, value, Object.keys(setOptions).length > 0 ? setOptions : undefined);
  }

  async delete(key: string): Promise<boolean> {
    const result = await this.getConnectedClient().del(this.prefixKey(key));
    return result > 0;
  }

  override async deleteIfEquals(key: string, expectedValue: string): Promise<boolean> {
    const deleted = await this.getConnectedClient().eval(
      COMPARE_AND_DELETE_SCRIPT,
      [this.prefixKey(key)],
      [expectedValue],
    );
    return deleted === 1;
  }

  override async extendTtl(key: string, ttlSeconds: number): Promise<boolean> {
    validateTTL(ttlSeconds);
    const extended = await this.getConnectedClient().eval(
      EXTEND_TTL_SCRIPT,
      [this.prefixKey(key)],
      [String(ttlSeconds)],
    );
    return extended === 1;
  }

  override async expireIfEquals(key: string, expectedValue: string, ttlSeconds: number): Promise<boolean> {
    validateTTL(ttlSeconds);
    const extended = await this.getConnectedClient().eval(
      COMPARE_AND_EXPIRE_SCRIPT,
      [this.prefixKey(key)],
      [expectedValue, String(ttlSeconds)],
    );
    return extended === 1;
  }

  override async setIfEquals(
    key: string,
    expectedValue: string,
    value: string,
    options?: CompareAndSetOptions,
  ): Promise<boolean> {
    validateOptionalTTL(options?.ttlSeconds);
    const ttl = options?.ttlSeconds === undefined ? [] : [String(options.ttlSeconds)];
    const stored = await this.getConnectedClient().eval(
      COMPARE_AND_SET_SCRIPT,
      [this.prefixKey(key)],
      [expectedValue, value, ...ttl],
    );
    return stored === 1;
  }

  async setIfAbsent(key: string, value: string, options?: CompareAndSetOptions): Promise<boolean> {
    validateOptionalTTL(options?.ttlSeconds);
    const ttl = options?.ttlSeconds === undefined ? {} : { ex: options.ttlSeconds };
    return (await this.getConnectedClient().set(this.prefixKey(key), value, { nx: true, ...ttl })) === 'OK';
  }

  override async addToSet(key: string, members: string[], options?: SetMemberOptions): Promise<void> {
    validateOptionalTTL(options?.ttlSeconds);
    if (members.length === 0) return;
    const ttl = String(options?.ttlSeconds ?? 0);
    await this.getConnectedClient().eval(ADD_TO_SET_SCRIPT, [this.prefixKey(key)], [ttl, ...members]);
  }

  override async removeFromSet(key: string, members: string[]): Promise<void> {
    if (members.length === 0) return;
    await this.getConnectedClient().eval(REMOVE_FROM_SET_SCRIPT, [this.prefixKey(key)], members);
  }

  override async setMembers(key: string): Promise<string[]> {
    return ((await this.getConnectedClient().eval(SET_MEMBERS_SCRIPT, [this.prefixKey(key)], [])) ?? []) as string[];
  }

  async exists(key: string): Promise<boolean> {
    const result = await this.getConnectedClient().exists(this.prefixKey(key));
    return result > 0;
  }

  // ============================================
  // Batch Operations
  // ============================================

  override async mget(keys: string[]): Promise<(string | null)[]> {
    if (keys.length === 0) return [];
    const prefixedKeys = keys.map((k) => this.prefixKey(k));
    return this.getConnectedClient().mget(...prefixedKeys);
  }

  override async mdelete(keys: string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const prefixedKeys = keys.map((k) => this.prefixKey(k));
    return this.getConnectedClient().del(...prefixedKeys);
  }

  // ============================================
  // TTL Operations
  // ============================================

  async expire(key: string, ttlSeconds: number): Promise<boolean> {
    validateTTL(ttlSeconds);
    const result = await this.getConnectedClient().expire(this.prefixKey(key), ttlSeconds);
    return result === 1;
  }

  async ttl(key: string): Promise<number | null> {
    const result = await this.getConnectedClient().ttl(this.prefixKey(key));
    if (result === -2) return null;
    return result;
  }

  // ============================================
  // Key Enumeration
  // ============================================

  async keys(pattern = '*'): Promise<string[]> {
    const client = this.getConnectedClient();
    const prefixedPattern = this.prefixKey(pattern);
    assertValidPattern(prefixedPattern);
    const result: string[] = [];
    let cursor = 0;

    do {
      const [nextCursor, keys] = await client.scan(cursor, {
        match: prefixedPattern,
        count: 100,
      });
      const parsedCursor = typeof nextCursor === 'string' ? parseInt(nextCursor, 10) : nextCursor;
      cursor = Number.isNaN(parsedCursor) ? 0 : parsedCursor;

      for (const key of keys) {
        result.push(this.unprefixKey(key));
      }
    } while (cursor !== 0);

    return result;
  }

  // ============================================
  // Atomic Operations
  // ============================================

  async incr(key: string): Promise<number> {
    return this.getConnectedClient().incr(this.prefixKey(key));
  }

  async decr(key: string): Promise<number> {
    return this.getConnectedClient().decr(this.prefixKey(key));
  }

  async incrBy(key: string, amount: number): Promise<number> {
    return this.getConnectedClient().incrby(this.prefixKey(key), amount);
  }

  // ============================================
  // Pub/Sub (via list-based polling)
  // ============================================

  override supportsPubSub(): boolean {
    return this.pubSubEnabled;
  }

  override async publish(channel: string, message: string): Promise<number> {
    if (!this.pubSubEnabled) {
      return super.publish(channel, message); // Throws not supported error
    }

    // Use list-based approach to match the polling subscriber
    // Native PUBLISH won't work because subscribe() polls a queue, not native pub/sub
    const prefixedChannel = this.prefixKey(`__pubsub__:${channel}`);
    const listKey = `${prefixedChannel}:queue`;
    await this.getConnectedClient().lpush(listKey, message);
    return 1; // Return 1 to indicate message was published
  }

  override async subscribe(channel: string, handler: MessageHandler): Promise<Unsubscribe> {
    const client = this.getConnectedClient();

    if (!this.pubSubEnabled) {
      return super.subscribe(channel, handler); // Throws not supported error
    }

    const prefixedChannel = this.prefixKey(`__pubsub__:${channel}`);

    // Track handlers
    if (!this.subscriptionHandlers.has(prefixedChannel)) {
      this.subscriptionHandlers.set(prefixedChannel, new Set());

      // Start polling for this channel
      // Note: Upstash REST API doesn't support true pub/sub
      // This uses a list-based approach as a workaround
      const listKey = `${prefixedChannel}:queue`;
      const poll = async () => {
        try {
          // Pop messages from the list
          const message = await client.rpop(listKey);
          if (message) {
            const handlers = this.subscriptionHandlers.get(prefixedChannel);
            if (handlers) {
              for (const h of handlers) {
                try {
                  h(message, channel);
                } catch {
                  // Ignore handler errors
                }
              }
            }
          }
        } catch {
          // Ignore polling errors
        }
      };
      // Every handler of the channel shares the interval, so it belongs to no request
      const interval = runSharedWork(() => setInterval(poll, PUBSUB_POLL_INTERVAL_MS));

      // Unref to allow process exit
      if (interval.unref) {
        interval.unref();
      }

      this.pollingIntervals.set(prefixedChannel, interval);
    }

    const handlers = this.subscriptionHandlers.get(prefixedChannel);
    if (handlers) {
      handlers.add(handler);
    }

    // Return unsubscribe function
    return async () => {
      const handlers = this.subscriptionHandlers.get(prefixedChannel);
      if (handlers) {
        handlers.delete(handler);
        if (handlers.size === 0) {
          this.subscriptionHandlers.delete(prefixedChannel);
          const interval = this.pollingIntervals.get(prefixedChannel);
          if (interval) {
            clearInterval(interval);
            this.pollingIntervals.delete(prefixedChannel);
          }
        }
      }
    };
  }

  /**
   * Publish using list-based approach (for polling subscribers).
   * This is an alternative to native PUBLISH when subscribers are polling.
   */
  async publishToQueue(channel: string, message: string): Promise<void> {
    const prefixedChannel = this.prefixKey(`__pubsub__:${channel}`);
    const listKey = `${prefixedChannel}:queue`;
    await this.getConnectedClient().lpush(listKey, message);
  }

  protected override getPubSubSuggestion(): string {
    return 'Enable pub/sub by setting enablePubSub: true in the adapter options.';
  }

  // ============================================
  // Internal Helpers
  // ============================================

  /**
   * Add prefix to a key.
   */
  private prefixKey(key: string): string {
    return this.keyPrefix + key;
  }

  /**
   * Remove prefix from a key.
   */
  private unprefixKey(key: string): string {
    if (this.keyPrefix && key.startsWith(this.keyPrefix)) {
      return key.slice(this.keyPrefix.length);
    }
    return key;
  }
}
