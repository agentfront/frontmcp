/**
 * Unified Storage Abstraction Types
 *
 * Provides a common interface for key-value storage backends.
 * Supports Memory (dev), Redis (prod), and Upstash (edge + pub/sub).
 */

import type { EarlierValues } from './earlier-values';
import type { RedisClusterConfig, RedisClusterNode, RedisClusterOption } from './redis-client/types';

// ============================================
// Core Types
// ============================================

/**
 * Options for set operations.
 */
export interface SetOptions {
  /**
   * Time-to-live in seconds.
   * Must be a positive integer if provided.
   */
  ttlSeconds?: number;

  /**
   * Only set if key doesn't exist (NX in Redis). Of several callers, in any process on the store, one sets the key.
   * Mutually exclusive with `ifExists`.
   */
  ifNotExists?: boolean;

  /**
   * Only set if key already exists (XX in Redis).
   * Mutually exclusive with `ifNotExists`.
   */
  ifExists?: boolean;
}

/** Options of `setIfEquals`. */
export interface CompareAndSetOptions {
  /** How long the new value lives, in seconds; unset, it keeps no expiry. */
  ttlSeconds?: number;
}

/** Options of `addToSet`. */
export interface SetMemberOptions {
  /** How long the members added live at least, in seconds; unset, the set keeps no expiry. */
  ttlSeconds?: number;
}

/**
 * Entry for batch set operations.
 */
export interface SetEntry {
  key: string;
  value: string;
  options?: SetOptions;
}

/**
 * Message handler for pub/sub subscriptions.
 */
export type MessageHandler = (message: string, channel: string) => void;

/**
 * Unsubscribe function returned by subscribe().
 */
export type Unsubscribe = () => Promise<void>;

// ============================================
// Storage Adapter Interface
// ============================================

/**
 * Unified storage adapter interface.
 *
 * All values are stored as strings - callers handle serialization.
 * This matches Redis behavior and provides consistent semantics across backends.
 *
 * @example
 * ```typescript
 * const adapter = new MemoryStorageAdapter();
 * await adapter.connect();
 *
 * // Store JSON data
 * await adapter.set('user:123', JSON.stringify({ name: 'John' }), { ttlSeconds: 3600 });
 *
 * // Retrieve and parse
 * const raw = await adapter.get('user:123');
 * const user = raw ? JSON.parse(raw) : null;
 *
 * await adapter.disconnect();
 * ```
 */
export interface StorageAdapter {
  /**
   * True when values are written as clear text into browser storage that the page's own scripts can read, such as
   * a `LocalStorageAdapter` or `IndexedDBStorageAdapter` without an encryption key. Callers that store secrets check it.
   */
  readonly writesPlaintext?: boolean;

  // ============================================
  // Connection Lifecycle
  // ============================================

  /**
   * Initialize the storage connection.
   * For memory adapter, this is a no-op.
   * For Redis/Upstash, this establishes the connection.
   *
   * @throws StorageConnectionError if connection fails
   */
  connect(): Promise<void>;

  /**
   * Gracefully close the storage connection.
   * For memory adapter, clears data and stops timers.
   * For Redis, closes the connection (if owned by this adapter).
   */
  disconnect(): Promise<void>;

  /**
   * Check if storage is connected and healthy.
   *
   * @returns true if connected and responsive
   */
  ping(): Promise<boolean>;

  // ============================================
  // Core Operations
  // ============================================

  /**
   * Get a value by key.
   *
   * @param key - Storage key
   * @returns The value as string, or null if not found or expired
   */
  get(key: string): Promise<string | null>;

  /**
   * Set a value with optional TTL.
   *
   * @param key - Storage key
   * @param value - String value to store
   * @param options - Optional TTL and conditional flags
   * @throws StorageOperationError if operation fails
   */
  set(key: string, value: string, options?: SetOptions): Promise<void>;

  /**
   * Delete a key.
   *
   * @param key - Storage key
   * @returns true if key existed and was deleted, false otherwise
   */
  delete(key: string): Promise<boolean>;

  /**
   * Check if a key exists (and is not expired).
   *
   * @param key - Storage key
   * @returns true if key exists
   */
  exists(key: string): Promise<boolean>;

  // ============================================
  // Batch Operations
  // ============================================

  /**
   * Get multiple values.
   * Maintains order - returns null for missing keys.
   *
   * @param keys - Array of storage keys
   * @returns Array of values (null for missing keys)
   */
  mget(keys: string[]): Promise<(string | null)[]>;

  /**
   * Set multiple values atomically (where supported).
   * For memory adapter, operations are sequential.
   * For Redis, uses MSET/pipeline for atomicity.
   *
   * @param entries - Array of key-value-options entries
   */
  mset(entries: SetEntry[]): Promise<void>;

  /**
   * Delete multiple keys.
   *
   * @param keys - Array of storage keys
   * @returns Number of keys actually deleted
   */
  mdelete(keys: string[]): Promise<number>;

  // ============================================
  // TTL Operations
  // ============================================

  /**
   * Update TTL on an existing key.
   *
   * @param key - Storage key
   * @param ttlSeconds - New TTL in seconds (must be positive integer)
   * @returns true if key exists and TTL was set, false if key doesn't exist
   */
  expire(key: string, ttlSeconds: number): Promise<boolean>;

  /**
   * Give a key at least `ttlSeconds` to live: set its TTL when it has none or a shorter one, never shortening it.
   * Atomic where the backend can check and set in one step (memory, Redis, Upstash); elsewhere a read of the
   * TTL then `expire`, which never lowers the TTL it read.
   *
   * @returns true if this call set the TTL, false if the key was missing or already lived as long
   */
  extendTtl?(key: string, ttlSeconds: number): Promise<boolean>;

  /**
   * Get remaining TTL for a key.
   *
   * @param key - Storage key
   * @returns TTL in seconds, -1 if no TTL, or null if key doesn't exist
   */
  ttl(key: string): Promise<number | null>;

  // ============================================
  // Key Enumeration
  // ============================================

  /**
   * List keys matching a pattern.
   * Pattern supports glob-style wildcards:
   * - `*` matches any sequence of characters
   * - `?` matches a single character
   *
   * @param pattern - Glob pattern (default: '*' for all keys)
   * @returns Array of matching keys
   *
   * @example
   * ```typescript
   * // Find all session keys
   * const sessionKeys = await adapter.keys('session:*');
   *
   * // Find keys with specific format
   * const userKeys = await adapter.keys('user:???:profile');
   * ```
   */
  keys(pattern?: string): Promise<string[]>;

  /**
   * Count keys matching a pattern.
   * More efficient than keys().length for large datasets.
   *
   * @param pattern - Glob pattern (default: '*' for all keys)
   * @returns Number of matching keys
   */
  count(pattern?: string): Promise<number>;

  // ============================================
  // Atomic Operations
  // ============================================

  /**
   * Atomically increment a numeric value.
   * Creates key with value 1 if it doesn't exist.
   *
   * @param key - Storage key
   * @returns New value after increment
   * @throws StorageOperationError if value is not a valid integer
   */
  incr(key: string): Promise<number>;

  /**
   * Atomically decrement a numeric value.
   * Creates key with value -1 if it doesn't exist.
   *
   * @param key - Storage key
   * @returns New value after decrement
   * @throws StorageOperationError if value is not a valid integer
   */
  decr(key: string): Promise<number>;

  /**
   * Atomically increment by a specific amount.
   * Creates key with value `amount` if it doesn't exist.
   *
   * @param key - Storage key
   * @param amount - Amount to increment (can be negative)
   * @returns New value after increment
   * @throws StorageOperationError if value is not a valid integer
   */
  incrBy(key: string, amount: number): Promise<number>;

  /**
   * Atomically delete a key only while it still holds `expectedValue` (compare-and-delete).
   *
   * @param key - Storage key
   * @param expectedValue - The exact value the key must hold
   * @returns true if this call deleted the key, false if it was missing or held another value
   * @throws StorageNotSupportedError if the backend has no atomic compare-and-delete
   */
  deleteIfEquals?(key: string, expectedValue: string): Promise<boolean>;

  /**
   * Atomically set a key's TTL only while it still holds `expectedValue` (compare-and-expire).
   *
   * @param key - Storage key
   * @param expectedValue - The exact value the key must hold
   * @param ttlSeconds - The new time to live, in seconds
   * @returns true if this call set the TTL, false if the key was missing or held another value
   * @throws StorageNotSupportedError if the backend has no atomic compare-and-expire
   */
  expireIfEquals?(key: string, expectedValue: string, ttlSeconds: number): Promise<boolean>;

  /**
   * Atomically replace a key's value only while it still holds `expectedValue` (compare-and-set).
   * With `options.ttlSeconds` the new value expires after that many seconds, set in the same step; without, the key
   * has no TTL afterwards, like a plain `set(key, value)`.
   *
   * @param key - Storage key
   * @param expectedValue - The exact value the key must hold
   * @param value - The value to store
   * @param options - The TTL the new value takes
   * @returns true if this call stored `value`, false if the key was missing or held another value
   * @throws StorageNotSupportedError if the backend has no atomic compare-and-set
   */
  setIfEquals?(key: string, expectedValue: string, value: string, options?: CompareAndSetOptions): Promise<boolean>;

  /**
   * Atomically store `value` only where `key` is absent or expired (insert-if-absent), and say whether this call did.
   * Only adapters whose insert is one step have it (memory, Redis, Upstash, SQLite, Cloudflare D1, Durable Objects).
   *
   * @returns true if this call stored `value`, false if the key already held a live value
   */
  setIfAbsent?(key: string, value: string, options?: CompareAndSetOptions): Promise<boolean>;

  /**
   * Atomically add members to the set at `key`, creating it. The set lives at least as long as each member added: with
   * `ttlSeconds` its TTL is raised to that (never lowered, and never added to a set that has no expiry); without, the
   * set keeps no expiry. One key per call, so it runs on a Redis Cluster too (memory, Redis, Upstash, SQLite).
   *
   * @throws StorageNotSupportedError if the backend has no sets
   */
  addToSet?(key: string, members: string[], options?: SetMemberOptions): Promise<void>;

  /**
   * Atomically remove members from the set at `key`; a set left empty is deleted.
   *
   * @throws StorageNotSupportedError if the backend has no sets
   */
  removeFromSet?(key: string, members: string[]): Promise<void>;

  /**
   * The members of the set at `key`, in no particular order; none when it is missing.
   *
   * @throws StorageNotSupportedError if the backend has no sets
   */
  setMembers?(key: string): Promise<string[]>;

  /**
   * A number that changes whenever another connection commits a write (SQLite's `PRAGMA data_version`),
   * so a change feed can tell cheaply that another process wrote. Only the SQLite adapter has it.
   */
  dataVersion?(): Promise<number>;

  // ============================================
  // Pub/Sub (Optional)
  // ============================================

  /**
   * Publish a message to a channel.
   * Not all adapters support pub/sub (e.g., Cloudflare KV doesn't).
   *
   * @param channel - Channel name
   * @param message - Message string
   * @returns Number of subscribers that received the message
   * @throws StorageNotSupportedError if adapter doesn't support pub/sub
   */
  publish(channel: string, message: string): Promise<number>;

  /**
   * Subscribe to a channel.
   * Not all adapters support pub/sub (e.g., Cloudflare KV doesn't).
   *
   * @param channel - Channel name
   * @param handler - Function called when message is received
   * @returns Unsubscribe function
   * @throws StorageNotSupportedError if adapter doesn't support pub/sub
   */
  subscribe(channel: string, handler: MessageHandler): Promise<Unsubscribe>;

  /**
   * Call `listener` each time the pub/sub connection is back after it was lost. The messages published while it
   * was down were missed, so a subscriber that must not miss a change re-reads the state. Only Redis has it.
   *
   * @returns The function that stops calling `listener`
   */
  onPubSubReconnect?(listener: () => void): () => void;

  /**
   * Check if this adapter supports pub/sub.
   *
   * @returns true if publish/subscribe are supported
   */
  supportsPubSub(): boolean;
}

// ============================================
// Namespaced Storage Interface
// ============================================

/**
 * A namespaced view of a storage adapter.
 * Automatically prefixes all keys with the namespace path.
 *
 * @example
 * ```typescript
 * const store = createStorage({ type: 'memory' });
 * await store.connect();
 *
 * // Create nested namespaces
 * const session = store.namespace('session', 'abc123');
 * // prefix: "session:abc123:"
 *
 * const user = session.namespace('user', '456');
 * // prefix: "session:abc123:user:456:"
 *
 * await user.set('theme', 'dark');
 * // Actual key: "session:abc123:user:456:theme"
 * ```
 */
export interface NamespacedStorage extends StorageAdapter {
  /**
   * The full namespace prefix (e.g., "session:abc123:user:456:").
   * Empty string for root storage.
   */
  readonly prefix: string;

  /**
   * Create a child namespace.
   * Keys become: {parentPrefix}{name}:{id}:{key}
   *
   * @param name - Namespace name (e.g., 'session', 'user')
   * @param id - Optional identifier (e.g., session ID, user ID)
   * @returns A new NamespacedStorage with extended prefix
   */
  namespace(name: string, id?: string): NamespacedStorage;

  /** {@link StorageAdapter.deleteIfEquals}; throws StorageNotSupportedError when the adapter has none. */
  deleteIfEquals(key: string, expectedValue: string): Promise<boolean>;

  /** {@link StorageAdapter.expireIfEquals}; throws StorageNotSupportedError when the adapter has none. */
  expireIfEquals(key: string, expectedValue: string, ttlSeconds: number): Promise<boolean>;

  /** {@link StorageAdapter.extendTtl}; a read of the TTL then `expire` where the adapter has none. */
  extendTtl(key: string, ttlSeconds: number): Promise<boolean>;

  /** {@link StorageAdapter.setIfEquals}; throws StorageNotSupportedError when the adapter has none. */
  setIfEquals(key: string, expectedValue: string, value: string, options?: CompareAndSetOptions): Promise<boolean>;

  /** {@link StorageAdapter.setIfAbsent}; throws StorageNotSupportedError when the adapter has none. */
  setIfAbsent(key: string, value: string, options?: CompareAndSetOptions): Promise<boolean>;

  /** {@link StorageAdapter.addToSet}; throws StorageNotSupportedError when the adapter has none. */
  addToSet(key: string, members: string[], options?: SetMemberOptions): Promise<void>;

  /** {@link StorageAdapter.removeFromSet}; throws StorageNotSupportedError when the adapter has none. */
  removeFromSet(key: string, members: string[]): Promise<void>;

  /** {@link StorageAdapter.setMembers}; throws StorageNotSupportedError when the adapter has none. */
  setMembers(key: string): Promise<string[]>;

  /**
   * Get the underlying root adapter (for advanced use).
   * Use with caution - operations bypass namespace prefixing.
   */
  readonly root: StorageAdapter;
}

/**
 * Root storage with namespace capability.
 * The root itself has an empty prefix.
 */
export type RootStorage = NamespacedStorage;

// ============================================
// Adapter Options
// ============================================

/**
 * Options for memory storage adapter.
 */
export interface MemoryAdapterOptions {
  /**
   * Enable periodic sweeping of expired entries.
   * @default true
   */
  enableSweeper?: boolean;

  /**
   * Sweep interval in seconds.
   * @default 60
   */
  sweepIntervalSeconds?: number;

  /**
   * Maximum number of entries (LRU eviction when exceeded).
   * @default unlimited (0)
   */
  maxEntries?: number;
}

/**
 * Redis connection by host.
 */
export interface RedisHostConnectionConfig {
  host: string;
  port?: number;
  password?: string;
  db?: number;
  tls?: boolean;
  /**
   * The host (or url) is a Redis Cluster endpoint, such as an AWS ElastiCache configuration
   * endpoint: `true`, or `{ nodes, options }` to name the seed nodes or tune the ioredis Cluster.
   */
  cluster?: RedisClusterOption;
  /** Unset for a host config (a config built from optional settings may carry `url: undefined`). */
  url?: undefined;
}

/**
 * A Redis Cluster reached through the seed nodes it names: no `host` needed.
 */
export interface RedisClusterConnectionConfig extends Partial<Omit<RedisHostConnectionConfig, 'url' | 'cluster'>> {
  cluster: RedisClusterConfig & { nodes: RedisClusterNode[] };
  url?: undefined;
}

/**
 * Redis connection by URL (`redis://` / `rediss://`).
 */
export interface RedisUrlConnectionConfig extends Partial<Omit<RedisHostConnectionConfig, 'url'>> {
  url: string;
}

/**
 * Fields beside a top-level `url` (`{ url, config: { password } }`) that fill in what the URL
 * leaves out. Without a `url` the adapter needs a `host` and rejects this shape.
 */
export interface RedisUrlFillInConfig extends Partial<Omit<RedisHostConnectionConfig, 'url'>> {
  url?: undefined;
}

/**
 * Options for Redis storage adapter.
 */
export interface RedisAdapterOptions {
  /**
   * Use an existing Redis client (we won't close it): an ioredis `Redis` or `Cluster`, a node-redis
   * client or cluster (`createClient()` / `createCluster()`), or a `FrontMcpRedisClient`.
   * Mutually exclusive with `config` and `url`.
   */
  client?: unknown; // a RedisClientInput

  /**
   * Redis connection configuration — `host`, or a `url` like the top-level
   * `redis` option. Beside a URL, the other fields only fill in what the URL
   * leaves out; a contradicting field is rejected.
   * Mutually exclusive with `client`.
   */
  config?: RedisHostConnectionConfig | RedisUrlConnectionConfig | RedisUrlFillInConfig | RedisClusterConnectionConfig;

  /**
   * Redis connection URI.
   * e.g., "redis://user:pass@host:6379/0". Fields in `config` fill in what it
   * leaves out (port, password, db, tls).
   * Mutually exclusive with `client`.
   */
  url?: string;

  /**
   * Key prefix applied to all keys.
   * @default ''
   */
  keyPrefix?: string;
}

/**
 * Options for Upstash Redis storage adapter.
 * Upstash supports pub/sub via REST API.
 */
export interface UpstashAdapterOptions {
  /**
   * Upstash Redis REST URL.
   * @default process.env.UPSTASH_REDIS_REST_URL
   */
  url?: string;

  /**
   * Upstash Redis REST Token.
   * @default process.env.UPSTASH_REDIS_REST_TOKEN
   */
  token?: string;

  /**
   * Key prefix applied to all keys.
   * @default ''
   */
  keyPrefix?: string;

  /**
   * Enable pub/sub support.
   * When enabled, creates additional connections for subscriptions.
   * @default false
   */
  enablePubSub?: boolean;
}

/**
 * Minimal structural subset of the Cloudflare `KVNamespace` binding the
 * `cloudflare-kv` adapter uses. Declared here rather than importing
 * `@cloudflare/workers-types` so any runtime exposing this shape works.
 */
export interface CloudflareKvNamespace {
  get(key: string, type?: 'text'): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ keys: { name: string }[]; list_complete: boolean; cursor?: string }>;
}

/**
 * Cloudflare Workers KV adapter options (when type='cloudflare-kv'). The bound
 * KV namespace is supplied explicitly (resolved from the Worker `env`), since
 * bindings don't exist as env vars and can't be auto-detected.
 */
export interface CloudflareKvAdapterOptions {
  /** The bound KV namespace. Without it, the namespace is the Worker's binding `binding`. */
  namespace?: CloudflareKvNamespace;
  /** The Worker binding of the KV namespace, read when the store is first used. @default 'FRONTMCP_KV' */
  binding?: string;
  /** Key prefix applied to all keys. @default '' */
  keyPrefix?: string;
}

/** The result of a D1 statement's `run()`: how many rows it changed. */
export interface CloudflareD1RunResult {
  meta: { changes?: number };
}

/** Minimal structural subset of a Cloudflare `D1PreparedStatement` the `cloudflare-d1` adapter uses. */
export interface CloudflareD1PreparedStatement {
  bind(...values: unknown[]): CloudflareD1PreparedStatement;
  first<Row = Record<string, unknown>>(): Promise<Row | null>;
  all<Row = Record<string, unknown>>(): Promise<{ results: Row[] }>;
  run(): Promise<CloudflareD1RunResult>;
}

/** Minimal structural subset of a Cloudflare `D1Database` binding the `cloudflare-d1` adapter uses. */
export interface CloudflareD1Database {
  prepare(query: string): CloudflareD1PreparedStatement;
  batch(statements: CloudflareD1PreparedStatement[]): Promise<unknown[]>;
}

/** Cloudflare D1 adapter options (when type='cloudflare-d1'): one table of keys, values and expiry times. */
export interface CloudflareD1AdapterOptions {
  /** The bound D1 database. Without it, the database is the Worker's binding `binding`. */
  database?: CloudflareD1Database;
  /** The Worker binding of the D1 database, read when the store is first used. @default 'FRONTMCP_DB' */
  binding?: string;
  /** The table the keys are kept in, created when missing. @default 'frontmcp_kv' */
  table?: string;
  /** Key prefix applied to all keys. @default '' */
  keyPrefix?: string;
}

/** Minimal structural subset of a Cloudflare `DurableObjectNamespace` binding. */
export interface CloudflareDurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

/**
 * Cloudflare Durable Object adapter options (when type='cloudflare-durable-object'): every call runs in one Durable
 * Object instance, so reads see every write and compare-and-set is atomic. The class is `@frontmcp/edge`'s
 * `StorageDurableObject`.
 */
export interface CloudflareDurableObjectAdapterOptions {
  /** The bound Durable Object namespace. Without it, the namespace is the Worker's binding `binding`. */
  namespace?: CloudflareDurableObjectNamespace;
  /** The Worker binding of the Durable Object namespace. @default 'FRONTMCP_STORE' */
  binding?: string;
  /** The name of the instance every call goes to; stores with other names keep apart. @default 'frontmcp-store' */
  name?: string;
}

/** SQLite adapter options (type 'sqlite', from `@frontmcp/storage-sqlite`): processes on one file share its keys. */
export interface SqliteAdapterOptions {
  /** Path to the database file; its directory is created if missing. */
  path: string;
  /** Write-ahead log: readers don't wait for the writer. Needs a local filesystem. @default true */
  walMode?: boolean;
  /** How long an operation waits for another process's lock before failing with `SQLITE_BUSY`. @default 5000 */
  busyTimeoutMs?: number;
  /** How often expired keys are purged, in milliseconds; 0 turns the sweep off. @default 60000 */
  ttlCleanupIntervalMs?: number;
  /**
   * Encrypt values at rest with AES-256-GCM, from a key derived with HKDF-SHA256. `earlierValues: 'rewrite'` binds the
   * values that a version before 2.0.0 wrote to their rows when the file is opened; without it they do not open.
   */
  encryption?: { secret: string; earlierValues?: EarlierValues };
}

// ============================================
// Factory Types
// ============================================

/**
 * Storage backend type.
 */
export type StorageType =
  'memory' | 'redis' | 'upstash' | 'cloudflare-kv' | 'cloudflare-d1' | 'cloudflare-durable-object' | 'sqlite' | 'auto';

/**
 * Configuration for createStorage factory.
 */
export interface StorageConfig {
  /**
   * Storage backend type.
   * - 'memory': In-memory (development/testing)
   * - 'redis': Redis (production)
   * - 'upstash': Upstash Redis (edge deployment, with pub/sub)
   * - 'sqlite': A local SQLite file, shared by the processes on one machine (no pub/sub)
   * - 'cloudflare-kv': A Cloudflare KV namespace (eventually consistent: no counters or compare-and-set)
   * - 'cloudflare-d1': A Cloudflare D1 database (strongly consistent, compare-and-set)
   * - 'cloudflare-durable-object': One Cloudflare Durable Object (strongly consistent, compare-and-set)
   * - 'auto': Auto-detect based on environment variables
   * @default 'auto'
   */
  type?: StorageType;

  /**
   * Memory adapter options (when type='memory').
   */
  memory?: MemoryAdapterOptions;

  /**
   * Redis adapter options (when type='redis').
   */
  redis?: RedisAdapterOptions;

  /**
   * Cloudflare KV adapter options (when type='cloudflare-kv').
   */
  cloudflareKv?: CloudflareKvAdapterOptions;

  /**
   * Cloudflare D1 adapter options (when type='cloudflare-d1').
   */
  cloudflareD1?: CloudflareD1AdapterOptions;

  /**
   * Cloudflare Durable Object adapter options (when type='cloudflare-durable-object').
   */
  cloudflareDurableObject?: CloudflareDurableObjectAdapterOptions;

  /**
   * Upstash adapter options (when type='upstash').
   */
  upstash?: UpstashAdapterOptions;

  /**
   * SQLite adapter options (when type='sqlite').
   */
  sqlite?: SqliteAdapterOptions;

  /**
   * Root namespace prefix for all keys.
   * Applied on top of any adapter-specific prefix.
   * @default ''
   */
  prefix?: string;

  /**
   * Fallback behavior when preferred backend is unavailable.
   * - 'error': Throw error (default for production)
   * - 'memory': Fall back to memory with warning
   * @default 'error' in production (NODE_ENV=production), 'memory' otherwise
   */
  fallback?: 'error' | 'memory';
}
