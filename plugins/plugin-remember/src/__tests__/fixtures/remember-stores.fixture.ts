import type { Redis as RedisClient } from 'ioredis';

import {
  DELETE_IF_READ_EQUALS_SCRIPT,
  REPLACE_IF_READ_EQUALS_SCRIPT,
  SET_IF_NEITHER_KEY_EXISTS_SCRIPT,
} from '../../providers/remember-key-prefix';
import RememberMemoryProvider from '../../providers/remember-memory.provider';
import RememberRedisProvider from '../../providers/remember-redis.provider';
import { RememberStorageProvider } from '../../providers/remember-storage.provider';
import type { RememberStoreInterface } from '../../providers/remember-store.interface';
import RememberUpstashProvider from '../../providers/remember-upstash.provider';

/** A Redis server in memory that honours `EX`, for the Redis-backed store. */
export class ExpiringRedisServer {
  private readonly entries = new Map<string, { value: string; expiresAt?: number }>();

  async get(key: string): Promise<string | null> {
    return this.liveEntry(key)?.value ?? null;
  }

  async set(key: string, value: string, ...flags: Array<string | number>): Promise<string | null> {
    if (flags.includes('NX') && this.liveEntry(key)) return null;
    const expiryFlagIndex = flags.indexOf('EX');
    const expirySeconds = expiryFlagIndex >= 0 ? Number(flags[expiryFlagIndex + 1]) : undefined;
    const expiresAt = expirySeconds === undefined ? undefined : Date.now() + expirySeconds * 1000;
    this.entries.set(key, { value, expiresAt });
    return 'OK';
  }

  async del(key: string): Promise<number> {
    return this.entries.delete(key) ? 1 : 0;
  }

  async exists(key: string): Promise<number> {
    return this.liveEntry(key) ? 1 : 0;
  }

  /** Runs the store's compare-and-delete, compare-and-replace and set-if-absent scripts, the only scripts it knows. */
  async eval(script: string, keyCount: number, ...keysAndArgs: string[]): Promise<number> {
    const [key, other] = keysAndArgs;
    if (script === SET_IF_NEITHER_KEY_EXISTS_SCRIPT && keyCount === 2) {
      if (this.liveEntry(key) || this.liveEntry(other)) return 0;
      const [, , value, ttl] = keysAndArgs;
      await (ttl ? this.set(key, value, 'EX', Number(ttl)) : this.set(key, value));
      return 1;
    }
    const deletes = script.startsWith("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL'");
    const replaces = script.trimStart().startsWith("if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end");
    if (!deletes && !replaces) throw new Error(`ExpiringRedisServer cannot run: ${script}`);
    if (this.liveEntry(key)?.value !== other) return 0;
    if (deletes) this.entries.delete(key);
    else {
      const [, , value, ttl] = keysAndArgs;
      await this.set(key, value, ...(ttl ? ['EX', ttl] : []));
    }
    return 1;
  }

  async scan(_cursor: string, _match: string, pattern: string): Promise<[string, string[]]> {
    const prefix = pattern.replace(/\*$/, '');
    const liveKeys = [...this.entries.keys()].filter((key) => key.startsWith(prefix) && this.liveEntry(key));
    return ['0', liveKeys];
  }

  private liveEntry(key: string): { value: string; expiresAt?: number } | undefined {
    const entry = this.entries.get(key);
    if (entry?.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }
}

/**
 * The Upstash REST API in memory, as `@upstash/redis` calls it: `eval(script, keys, args)` runs the scripts the
 * Upstash store sends, each as one step, as Upstash runs a script. `ttls` records the TTL each key was last set with.
 */
export class InMemoryUpstash {
  readonly entries = new Map<string, string>();
  readonly ttls = new Map<string, number | undefined>();
  readonly scripts: Array<{ script: string; keys: string[]; args: string[] }> = [];

  async get(key: string): Promise<string | null> {
    return this.entries.get(key) ?? null;
  }

  async set(key: string, value: string, options?: { ex?: number; nx?: boolean }): Promise<string | null> {
    if (options?.nx && this.entries.has(key)) return null;
    this.entries.set(key, value);
    this.ttls.set(key, options?.ex);
    return 'OK';
  }

  async del(...keys: string[]): Promise<number> {
    for (const key of keys) this.ttls.delete(key);
    return keys.filter((key) => this.entries.delete(key)).length;
  }

  async exists(key: string): Promise<number> {
    return this.entries.has(key) ? 1 : 0;
  }

  async keys(pattern: string): Promise<string[]> {
    const prefix = pattern.replace(/\*$/, '');
    return [...this.entries.keys()].filter((key) => key.startsWith(prefix));
  }

  async scan(_cursor: string | number, { match = '*' }: { match?: string } = {}): Promise<[string, string[]]> {
    return ['0', await this.keys(match)];
  }

  async eval(script: string, keys: string[], args: string[]): Promise<number> {
    this.scripts.push({ script, keys, args });
    const [key, doubled] = keys;
    if (script === DELETE_IF_READ_EQUALS_SCRIPT) {
      const current = this.entries.get(key);
      if (current !== undefined) {
        if (current !== args[0]) return 0;
        await this.del(...keys);
        return 1;
      }
      return doubled !== undefined && this.entries.get(doubled) === args[0] ? this.del(doubled) : 0;
    }
    if (script === SET_IF_NEITHER_KEY_EXISTS_SCRIPT) {
      if (this.entries.has(key) || this.entries.has(doubled)) return 0;
      await this.set(key, args[0], { ex: args[1] ? Number(args[1]) : undefined });
      return 1;
    }
    if (script === REPLACE_IF_READ_EQUALS_SCRIPT) {
      const [expected, value, ttl] = args;
      if ((this.entries.get(key) ?? this.entries.get(doubled)) !== expected) return 0;
      await this.set(key, value, { ex: ttl ? Number(ttl) : undefined });
      if (doubled !== undefined) await this.del(doubled);
      return 1;
    }
    throw new Error(`InMemoryUpstash cannot run: ${script}`);
  }
}

/** An Upstash store over `server`, in place of the client it would build from its url and token. */
export function upstashStoreOn(server: InMemoryUpstash, keyPrefix?: string): RememberUpstashProvider {
  const store = new RememberUpstashProvider({ url: 'https://upstash.test', token: 'test-token', keyPrefix });
  Object.assign(store, { client: Promise.resolve(server) });
  return store;
}

export type StoreKind = 'memory' | 'redis' | 'upstash' | 'storage';

export async function createStore(kind: StoreKind, defaultTTL?: number): Promise<RememberStoreInterface> {
  switch (kind) {
    case 'memory':
      return new RememberMemoryProvider(undefined, defaultTTL);
    case 'redis':
      return new RememberRedisProvider({
        type: 'redis-client',
        client: new ExpiringRedisServer() as unknown as RedisClient,
        defaultTTL: defaultTTL,
      });
    case 'upstash':
      return upstashStoreOn(new InMemoryUpstash());
    case 'storage': {
      const storageStore = new RememberStorageProvider({
        storage: { type: 'memory' },
        defaultTTLSeconds: defaultTTL,
      });
      await storageStore.initialize();
      return storageStore;
    }
  }
}
