import type { Redis as RedisClient } from 'ioredis';

import RememberMemoryProvider from '../../providers/remember-memory.provider';
import RememberRedisProvider from '../../providers/remember-redis.provider';
import { RememberStorageProvider } from '../../providers/remember-storage.provider';
import type { RememberStoreInterface } from '../../providers/remember-store.interface';

/** A Redis server in memory that honours `EX`, for the Redis-backed store. */
export class ExpiringRedisServer {
  private readonly entries = new Map<string, { value: string; expiresAt?: number }>();

  async get(key: string): Promise<string | null> {
    return this.liveEntry(key)?.value ?? null;
  }

  async set(key: string, value: string, ...flags: Array<string | number>): Promise<string> {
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

export type StoreKind = 'memory' | 'redis' | 'storage';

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
