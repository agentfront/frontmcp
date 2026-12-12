import { Provider, ProviderScope } from '@frontmcp/sdk';
import {
  createStorage,
  StorageNotSupportedError,
  type NamespacedStorage,
  type RootStorage,
  type StorageConfig,
} from '@frontmcp/utils';

import type { RememberStoreInterface } from './remember-store.interface';

/** Cloudflare KV refuses an `expirationTtl` under 60 seconds. */
const CLOUDFLARE_KV_MIN_TTL_SECONDS = 60;

/** Storages whose `ifNotExists` set and `setIfEquals` run as one step; others check, then write, or have neither. */
const ONE_STEP_CONDITIONAL_WRITE_BACKENDS = new Set([
  'memory',
  'redis',
  'upstash',
  'sqlite',
  'cloudflare-d1',
  'cloudflare-durable-object',
]);

// ─────────────────────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Configuration options for RememberStorageProvider.
 */
export interface RememberStorageProviderOptions {
  /**
   * Storage configuration. If not provided, uses auto-detection.
   * @default { type: 'auto' }
   */
  storage?: StorageConfig;

  /**
   * Use an existing storage instance instead of creating a new one.
   * Takes precedence over `storage` config.
   */
  storageInstance?: RootStorage | NamespacedStorage;

  /**
   * Namespace prefix for remember keys; `''` keeps the keys as given.
   * @default 'remember'
   */
  namespace?: string;

  /**
   * Default TTL in seconds for values without explicit TTL.
   * @default undefined (no default TTL)
   */
  defaultTTLSeconds?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// RememberStorageProvider Implementation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Storage-backed implementation of the RememberStoreInterface.
 * Works with any storage backend (memory, Redis, Upstash).
 *
 * @example Memory storage (development)
 * ```typescript
 * const provider = new RememberStorageProvider();
 * await provider.initialize();
 * await provider.setValue('key', { data: 'value' });
 * ```
 *
 * @example Redis storage (production)
 * ```typescript
 * const provider = new RememberStorageProvider({
 *   storage: { type: 'redis', redis: { url: 'redis://localhost:6379' } }
 * });
 * await provider.initialize();
 * ```
 *
 * @example Auto-detection from environment
 * ```typescript
 * // Will use Redis if REDIS_URL is set, otherwise memory
 * const provider = new RememberStorageProvider({ storage: { type: 'auto' } });
 * await provider.initialize();
 * ```
 *
 * @example With existing storage instance
 * ```typescript
 * const rootStorage = await createStorage({ type: 'redis' });
 * const provider = new RememberStorageProvider({
 *   storageInstance: rootStorage.namespace('myapp')
 * });
 * await provider.initialize();
 * ```
 */
@Provider({
  name: 'provider:remember:storage',
  description: 'Storage-backed provider for RememberPlugin (supports Memory, Redis, Upstash)',
  scope: ProviderScope.GLOBAL,
})
export class RememberStorageProvider implements RememberStoreInterface {
  private storage!: NamespacedStorage;
  private readonly options: Required<Omit<RememberStorageProviderOptions, 'storageInstance' | 'defaultTTLSeconds'>> & {
    storageInstance?: RootStorage | NamespacedStorage;
    defaultTTLSeconds?: number;
  };
  private initialized = false;
  private ownedStorage = false;
  private minTtlSeconds = 1;
  private hasCompareAndDelete = true;
  private hasOneStepConditionalWrites = false;

  constructor(options: RememberStorageProviderOptions = {}) {
    this.options = {
      storage: options.storage ?? { type: 'auto' },
      storageInstance: options.storageInstance,
      namespace: options.namespace ?? 'remember',
      defaultTTLSeconds: options.defaultTTLSeconds,
    };
  }

  /**
   * Initialize the storage connection.
   * Must be called before using the provider.
   */
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    // Use provided storage instance or create new one
    const { namespace } = this.options;
    if (this.options.storageInstance) {
      const instance = this.options.storageInstance;
      this.storage = namespace ? instance.namespace(namespace) : instance;
      this.ownedStorage = false;
    } else {
      const rootStorage = await createStorage(this.options.storage);
      this.storage = namespace ? rootStorage.namespace(namespace) : rootStorage;
      this.ownedStorage = true;
    }
    const backend = (this.storage.root as { backendName?: string } | undefined)?.backendName;
    this.minTtlSeconds = backend === 'cloudflare-kv' ? CLOUDFLARE_KV_MIN_TTL_SECONDS : 1;
    this.hasOneStepConditionalWrites = ONE_STEP_CONDITIONAL_WRITE_BACKENDS.has(backend ?? '');

    this.initialized = true;
  }

  /** Whether the provider is initialized and not yet closed. */
  get isOpen(): boolean {
    return this.initialized;
  }

  /**
   * Ensure initialization before operations.
   */
  private ensureInitialized(): void {
    if (!this.initialized) {
      throw new Error('RememberStorageProvider not initialized. Call initialize() first.');
    }
  }

  /**
   * Store a value with optional TTL.
   * @param key - Storage key
   * @param value - Value to store (will be JSON serialized)
   * @param ttlSeconds - Optional time-to-live in seconds
   */
  async setValue(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    this.ensureInitialized();

    // Validate value is not undefined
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

    // JSON serialize the value
    const strValue = JSON.stringify(value);

    await this.storage.set(key, strValue, { ttlSeconds: this.storageTtl(ttlSeconds) });
  }

  /** Inserts only where the key is absent, on a storage that does so in one step; the key is read back to tell. */
  get setIfAbsent(): RememberStoreInterface['setIfAbsent'] {
    return this.hasOneStepConditionalWrites ? (key, value, ttl) => this.insertIfAbsent(key, value, ttl) : undefined;
  }

  private async insertIfAbsent(key: string, value: unknown, ttlSeconds?: number): Promise<boolean> {
    this.ensureInitialized();
    const stored = JSON.stringify(value);
    await this.storage.set(key, stored, { ifNotExists: true, ttlSeconds: this.storageTtl(ttlSeconds) });
    return (await this.storage.get(key)) === stored;
  }

  /** The storage's own compare-and-set, on the storages `setIfAbsent` names; undefined on others. */
  get replaceIfEquals(): RememberStoreInterface['replaceIfEquals'] {
    return this.hasOneStepConditionalWrites
      ? (key, expected, value, ttl) => this.replaceIfStillEquals(key, expected, value, ttl)
      : undefined;
  }

  private async replaceIfStillEquals(key: string, expected: unknown, value: unknown, ttlSeconds?: number) {
    this.ensureInitialized();
    const ttl = this.storageTtl(ttlSeconds);
    return this.storage.setIfEquals(
      key,
      JSON.stringify(expected),
      JSON.stringify(value),
      ttl === undefined ? undefined : { ttlSeconds: ttl },
    );
  }

  /** The TTL given, else the default; Cloudflare KV keeps 60 seconds or more, the accessor its own deadline. */
  private storageTtl(ttlSeconds: number | undefined): number | undefined {
    const effectiveTTL = ttlSeconds ?? this.options.defaultTTLSeconds;
    return effectiveTTL === undefined ? undefined : Math.max(effectiveTTL, this.minTtlSeconds);
  }

  /**
   * Retrieve a value by key.
   * @param key - Storage key
   * @param defaultValue - Value to return if key doesn't exist
   * @returns The stored value or defaultValue
   */
  async getValue<T = unknown>(key: string, defaultValue?: T): Promise<T | undefined> {
    this.ensureInitialized();

    const raw = await this.storage.get(key);

    if (raw === null) return defaultValue;

    try {
      return JSON.parse(raw) as T;
    } catch {
      // Return defaultValue for malformed data
      return defaultValue;
    }
  }

  /**
   * Delete a value by key.
   * @param key - Storage key to delete
   */
  async delete(key: string): Promise<void> {
    this.ensureInitialized();
    await this.storage.delete(key);
  }

  /**
   * The storage's own compare-and-delete (memory, Redis, Upstash, SQLite, Cloudflare D1 and Durable Objects), or
   * undefined once the storage refused it as unsupported (Cloudflare KV, filesystem, browser stores): callers then take
   * their read-then-delete path, where a write landing between the read and the delete can be lost.
   */
  get deleteIfEquals(): RememberStoreInterface['deleteIfEquals'] {
    return this.hasCompareAndDelete ? (key, expected) => this.deleteIfStillEquals(key, expected) : undefined;
  }

  /** Deletes `key` while it holds `expected`; the one call that finds the storage has no compare-and-delete reads, then deletes. */
  private async deleteIfStillEquals(key: string, expected: unknown): Promise<boolean> {
    this.ensureInitialized();
    const stored = JSON.stringify(expected);
    try {
      return await this.storage.deleteIfEquals(key, stored);
    } catch (error) {
      if (!(error instanceof StorageNotSupportedError)) throw error;
      this.hasCompareAndDelete = false;
    }
    if ((await this.storage.get(key)) !== stored) return false;
    await this.storage.delete(key);
    return true;
  }

  /**
   * Check if a key exists.
   * @param key - Storage key to check
   * @returns true if key exists
   */
  async exists(key: string): Promise<boolean> {
    this.ensureInitialized();
    return await this.storage.exists(key);
  }

  /**
   * List keys matching a pattern.
   * @param pattern - Glob-style pattern (e.g., "user:*")
   * @returns Array of matching keys
   */
  async keys(pattern?: string): Promise<string[]> {
    this.ensureInitialized();
    return await this.storage.keys(pattern ?? '*');
  }

  /**
   * Gracefully close the storage connection.
   */
  async close(): Promise<void> {
    // Only disconnect if we own the storage
    if (this.ownedStorage && this.storage) {
      await this.storage.root.disconnect();
    }

    this.initialized = false;
  }

  /** The server stopped: a storage this provider opened is disconnected. */
  async onShutdown(): Promise<void> {
    await this.close();
  }
}

/**
 * The storage the servers of one `RememberPlugin.init({ type: 'storage' })` share. Each server's store is a lease of
 * it: the first lease connects it, and it is disconnected once every lease was released. A lease taken while the last
 * one is being released waits for that disconnection, then connects a new storage.
 */
export class SharedRememberStorage {
  private opened?: Promise<RememberStorageProvider>;
  private leases = 0;
  private closing: Promise<void> = Promise.resolve();

  constructor(private readonly options: RememberStorageProviderOptions) {}

  async lease(): Promise<RememberStorageLease> {
    await this.closing;
    this.leases++;
    const opened = (this.opened ??= this.open());
    try {
      return new RememberStorageLease(await opened, () => this.release());
    } catch (error) {
      this.leases--;
      if (this.opened === opened) this.opened = undefined;
      throw error;
    }
  }

  private async open(): Promise<RememberStorageProvider> {
    const provider = new RememberStorageProvider(this.options);
    await provider.initialize();
    return provider;
  }

  private release(): Promise<void> {
    if (--this.leases > 0) return Promise.resolve();
    const opened = this.opened;
    this.opened = undefined;
    const closed = (async () => (await opened)?.close())();
    this.closing = closed.catch(() => undefined);
    return closed;
  }
}

/**
 * One server's store over a {@link SharedRememberStorage}: its own `onShutdown()`, which the server's lifecycle runs once
 * it stops, releases it once.
 */
export class RememberStorageLease implements RememberStoreInterface {
  private released = false;

  constructor(
    private readonly provider: RememberStorageProvider,
    private readonly releaseStorage: () => Promise<void>,
  ) {}

  /** Whether this lease is still held and its storage open. */
  get isOpen(): boolean {
    return !this.released && this.provider.isOpen;
  }

  setValue(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    return this.provider.setValue(key, value, ttlSeconds);
  }

  getValue<T = unknown>(key: string, defaultValue?: T): Promise<T | undefined> {
    return this.provider.getValue(key, defaultValue);
  }

  delete(key: string): Promise<void> {
    return this.provider.delete(key);
  }

  get deleteIfEquals(): RememberStoreInterface['deleteIfEquals'] {
    return this.provider.deleteIfEquals;
  }

  get setIfAbsent(): RememberStoreInterface['setIfAbsent'] {
    return this.provider.setIfAbsent;
  }

  get replaceIfEquals(): RememberStoreInterface['replaceIfEquals'] {
    return this.provider.replaceIfEquals;
  }

  exists(key: string): Promise<boolean> {
    return this.provider.exists(key);
  }

  keys(pattern?: string): Promise<string[]> {
    return this.provider.keys(pattern);
  }

  /** Releases the lease, once: the storage is disconnected when no other lease holds it. */
  async close(): Promise<void> {
    if (this.released) return;
    this.released = true;
    await this.releaseStorage();
  }

  onShutdown(): Promise<void> {
    return this.close();
  }
}

/**
 * Create a RememberStorageProvider with synchronous memory storage.
 * Convenience function for simple use cases.
 *
 * @example
 * ```typescript
 * const provider = createRememberMemoryProvider();
 * await provider.initialize(); // Required before use
 * await provider.setValue('key', { data: 'value' });
 * ```
 */
export function createRememberMemoryProvider(
  options: Omit<RememberStorageProviderOptions, 'storage' | 'storageInstance'> = {},
): RememberStorageProvider {
  return new RememberStorageProvider({
    ...options,
    storage: { type: 'memory' },
  });
}
