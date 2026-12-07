import { createStorage, randomUUID, type RootStorage, type StorageConfig } from '@frontmcp/utils';

import { type CacheStoreInterface } from '../cache.types';

/** The stores with no conditional write, so no lock that makes calls on other instances wait. */
const WITHOUT_LOCKS: ReadonlySet<StorageConfig['type']> = new Set(['cloudflare-kv']);

export interface CacheStorageProviderOptions {
  storage: StorageConfig;
  keyPrefix?: string;
  defaultTTL?: number;
}

/**
 * A cache on a `@frontmcp/utils` store (`type: 'storage'`), such as a Cloudflare KV namespace, D1 database or
 * Durable Object. Single-flight locks need a conditional write, which Cloudflare KV lacks, so on KV only the calls of
 * one isolate wait for each other.
 */
export default class CacheStorageProvider implements CacheStoreInterface {
  private storage?: Promise<RootStorage>;
  private readonly keyPrefix: string;
  acquireLock?: (key: string, ttlMs: number) => Promise<string | undefined>;
  releaseLock?: (key: string, token: string) => Promise<void>;

  constructor(private readonly options: CacheStorageProviderOptions) {
    this.keyPrefix = options.keyPrefix ?? 'cache:';
    if (WITHOUT_LOCKS.has(options.storage.type)) return;
    this.acquireLock = async (key, ttlMs) => {
      const store = await this.store();
      const token = randomUUID();
      await store.set(this.keyOf(key), token, { ifNotExists: true, ttlSeconds: Math.max(1, Math.ceil(ttlMs / 1000)) });
      return (await store.get(this.keyOf(key))) === token ? token : undefined;
    };
    this.releaseLock = async (key, token) => {
      await (await this.store()).deleteIfEquals(this.keyOf(key), token);
    };
  }

  /** The store, connected on first use; a failed connection is tried again on the next call. */
  private store(): Promise<RootStorage> {
    this.storage ??= createStorage(this.options.storage).catch((error: unknown) => {
      this.storage = undefined;
      throw error;
    });
    return this.storage;
  }

  private keyOf(key: string): string {
    return this.keyPrefix + key;
  }

  async setValue(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    const ttl = ttlSeconds ?? this.options.defaultTTL;
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);
    await (await this.store()).set(this.keyOf(key), serialized, ttl && ttl > 0 ? { ttlSeconds: ttl } : undefined);
  }

  async getValue<T = unknown>(key: string, defaultValue?: T): Promise<T | undefined> {
    const raw = await (await this.store()).get(this.keyOf(key));
    if (raw === null) return defaultValue;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return raw as unknown as T;
    }
  }

  async delete(key: string): Promise<void> {
    await (await this.store()).delete(this.keyOf(key));
  }

  async exists(key: string): Promise<boolean> {
    return (await this.store()).exists(this.keyOf(key));
  }

  async readGenerations(generationKeys: readonly string[]): Promise<(string | null)[]> {
    return (await this.store()).mget(generationKeys.map((generationKey) => this.keyOf(generationKey)));
  }

  async renewGenerations(generationKeys: readonly string[], ttlSeconds?: number): Promise<void> {
    const store = await this.store();
    const options = ttlSeconds === undefined ? undefined : { ttlSeconds };
    await Promise.all(generationKeys.map((generationKey) => store.set(this.keyOf(generationKey), randomUUID(), options)));
  }

  async close(): Promise<void> {
    const storage = this.storage;
    this.storage = undefined;
    if (storage) await (await storage.catch(() => undefined))?.disconnect();
  }
}
