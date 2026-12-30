/**
 * Elicitation Store Factory
 *
 * Factory functions for creating elicitation stores using @frontmcp/utils storage.
 * Supports Memory, Redis, and Upstash backends with automatic detection.
 *
 * Note: on Node.js the `redis` option's Upstash store is NOT supported for elicitation: it runs without pub/sub, which
 * cross-node result routing requires. `storage: { type: 'upstash', upstash: { enablePubSub: true } }` is.
 *
 * An edge runtime needs no pub/sub: a call waits for its answer only in the Durable Object of its session, where the
 * answer arrives too. Without a store, that object's memory keeps the question.
 *
 * @module elicitation/store/elicitation-store.factory
 */

import {
  createMemoryStorage,
  createStorage,
  getDetectedStorageType,
  isProduction,
  MemoryStorageAdapter,
  type RootStorage,
  type StorageConfig,
} from '@frontmcp/utils';

import {
  isUpstashProvider,
  redisStorageConfigOf,
  type FrontMcpLogger,
  type RedisOptionsInput,
  type SqliteOptionsInput,
} from '../../common';
import { normalizeRedisOptions } from '../../common/types/options/redis/schema';
import { ElicitationNotSupportedError } from '../../errors/elicitation.error';
import { requireOptionalModule } from '../../scope/optional-dependency.util';
import { isCloudflareStorage, type CloudflareStorageType } from '../../storage/cloudflare-storage';
import { hasSqliteDriver, SQLITE_ON_EDGE_REMEDY } from '../../storage/sqlite-on-edge';
import { isElicitationEncryptionAvailable } from './elicitation-encryption';
import { type ElicitationStore } from './elicitation.store';
import { EncryptedElicitationStore } from './encrypted-elicitation.store';
import { encryptsItself, isOwnerOnlySqlite, type SqliteFile } from './sqlite-privacy';
import { StorageElicitationStore } from './storage-elicitation.store';
import { storeKeepsPlainRecords, storeNeedsSecret } from './store-secret.messages';

/**
 * Options for creating an elicitation store.
 */
export interface ElicitationStoreOptions {
  /**
   * Storage configuration for the elicitation store.
   * Uses @frontmcp/utils storage configuration format.
   *
   * @example Auto-detect
   * ```typescript
   * { type: 'auto' }
   * ```
   *
   * @example Redis
   * ```typescript
   * {
   *   type: 'redis',
   *   redis: { url: 'redis://localhost:6379' }
   * }
   * ```
   *
   * @example Upstash
   * ```typescript
   * {
   *   type: 'upstash',
   *   upstash: { enablePubSub: true }
   * }
   * ```
   */
  storage?: StorageConfig;

  /**
   * Redis configuration for distributed deployments.
   * This is a convenience option that maps to storage.redis.
   * For new code, prefer using the `storage` option directly.
   */
  redis?: RedisOptionsInput;

  /**
   * SQLite configuration for single-node persistent elicitation.
   * When set, `createSqliteElicitationStore` is used and the `storage`
   * / `redis` options are ignored. SQLite supports pub/sub via the
   * SqliteElicitationStore (in-process listeners).
   */
  sqlite?: SqliteOptionsInput;

  /**
   * Key prefix for all elicitation keys.
   * @default 'mcp:elicit:'
   */
  keyPrefix?: string;

  /**
   * Logger instance for store operations.
   */
  logger?: FrontMcpLogger;

  /**
   * Whether running in Edge runtime: pub/sub is not required there, and memory keeps no question that is answered
   * outside a session.
   * @default false
   */
  isEdgeRuntime?: boolean;

  /**
   * Whether to require pub/sub support.
   * If true, will throw if the storage backend doesn't support pub/sub, except on an Edge runtime.
   * @default true
   */
  requiresPubSub?: boolean;

  /**
   * Encryption configuration for elicitation data.
   *
   * When enabled, all elicitation data is encrypted using session-derived keys.
   * This ensures that only requests with the actual sessionId can decrypt the data.
   *
   * @example Enable encryption (auto-detect secret from env)
   * ```typescript
   * { encryption: { enabled: true } }
   * ```
   *
   * @example Explicit secret
   * ```typescript
   * { encryption: { enabled: true, secret: 'my-secret-key' } }
   * ```
   */
  encryption?: {
    /**
     * Whether encryption is enabled.
     * - true: Always encrypt (throws if no secret available)
     * - false: Never encrypt
     * - 'auto': Encrypt if a secret is available (default). Without one, a store that others could read is refused
     *   in production, and warned about in development: any but memory and an owner-only SQLite file
     * @default 'auto'
     */
    enabled?: boolean | 'auto';

    /**
     * Server secret for key derivation.
     * Falls back to MCP_ELICITATION_SECRET, MCP_SESSION_SECRET, or MCP_SERVER_SECRET env vars.
     */
    secret?: string;
  };
}

/**
 * Result of creating an elicitation store.
 */
export interface ElicitationStoreResult {
  /**
   * The created elicitation store.
   */
  store: ElicitationStore;

  /**
   * The type of storage backend used.
   */
  type: 'memory' | 'redis' | 'upstash' | 'sqlite' | CloudflareStorageType | 'auto';

  /**
   * The underlying storage instance.
   * Available for advanced use cases.
   *
   * **Undefined for SQLite-backed stores** — `better-sqlite3` doesn't
   * expose a key-value `StorageAdapter`, so this field is intentionally
   * absent on the SQLite path. Callers reading `.storage` must guard
   * for `undefined`. For Redis / Upstash / memory backends
   * the adapter is still returned (these all implement the unified
   * `StorageAdapter` contract).
   */
  storage?: RootStorage;

  /**
   * Whether encryption is enabled for the store.
   */
  encrypted: boolean;
}

/**
 * Detect storage type from environment or config.
 */
function detectStorageType(
  storage: RootStorage,
  configuredType?: StorageConfig['type'],
): 'memory' | 'redis' | 'upstash' | 'sqlite' | CloudflareStorageType | 'auto' {
  // The resolved config wins, then what was opened: a Redis from the environment may have fallen back to memory
  if (
    configuredType === 'redis' ||
    configuredType === 'upstash' ||
    configuredType === 'sqlite' ||
    configuredType === 'memory'
  ) {
    return configuredType;
  }
  if (isCloudflareStorage(configuredType)) return configuredType;
  const backend =
    (storage as unknown as { type?: string; backendName?: string }).type ??
    (storage as unknown as { backendName?: string }).backendName;
  if (backend === 'redis' || backend === 'upstash' || backend === 'memory') {
    return backend;
  }
  if (storage.root instanceof MemoryStorageAdapter) return 'memory';
  const detected = getDetectedStorageType();
  return detected === 'redis' || detected === 'upstash' ? detected : 'auto';
}

/**
 * Create an elicitation store based on configuration.
 *
 * Uses @frontmcp/utils storage abstractions for unified backend support.
 *
 * @param options - Store configuration
 * @returns The created elicitation store with type information
 *
 * @example Auto-detect (recommended)
 * ```typescript
 * const { store, type } = await createElicitationStore({
 *   keyPrefix: 'myapp:elicit:',
 *   logger,
 * });
 * ```
 *
 * @example Redis
 * ```typescript
 * const { store, type } = await createElicitationStore({
 *   storage: {
 *     type: 'redis',
 *     redis: { url: 'redis://localhost:6379' },
 *   },
 *   logger,
 * });
 * ```
 *
 * @example Memory (development)
 * ```typescript
 * const { store, type } = await createElicitationStore({
 *   storage: { type: 'memory' },
 *   logger,
 * });
 * ```
 *
 * @throws {ElicitationNotSupportedError} If the redis option names Upstash (no pub/sub there), except on an Edge runtime
 * @throws {ElicitationNotSupportedError} If pub/sub is required but not supported, except on an Edge runtime
 */
export async function createElicitationStore(options: ElicitationStoreOptions = {}): Promise<ElicitationStoreResult> {
  const {
    storage: storageConfig,
    redis,
    sqlite,
    keyPrefix = 'mcp:elicit:',
    logger,
    isEdgeRuntime = false,
    requiresPubSub = true,
    encryption,
  } = options;

  // SQLite branch (issue #401) — when a sqlite config is provided we bypass
  // the storage/redis path entirely. SqliteElicitationStore implements its
  // own in-process pub/sub so it satisfies `requiresPubSub` for single-node
  // deployments. Edge runtimes don't support better-sqlite3 → fail loud,
  // unless a driver set with useSqliteDriver() opens the database without it.
  if (sqlite) {
    if (isEdgeRuntime && !hasSqliteDriver()) {
      throw new ElicitationNotSupportedError(
        'SQLite elicitation store is not supported on Edge runtime without a SQLite driver (better-sqlite3 is a ' +
          `native module). ${SQLITE_ON_EDGE_REMEDY} Otherwise use Redis or Upstash instead.`,
      );
    }
    const sqliteStore = createSqliteElicitationStore(sqlite, { keyPrefix, logger });
    let sqliteRecords: EncryptedRecords;
    try {
      sqliteRecords = encryptRecords(sqliteStore, 'sqlite', { encryption, logger, ...(await sqlitePrivacyOf(sqlite)) });
    } catch (error) {
      await sqliteStore.destroy?.();
      throw error;
    }
    const { store, encrypted } = sqliteRecords;
    logger?.info('[ElicitationStoreFactory] Created elicitation store', {
      type: 'sqlite',
      keyPrefix,
      supportsPubSub: true,
      encrypted,
    });
    // `better-sqlite3` doesn't fit the `StorageAdapter` shape, and a
    // memory placeholder here would lie about the backend (an .storage
    // read on the result would silently act on an empty in-memory map).
    // Leave `storage` undefined — the type is now optional and callers
    // must guard.
    return { store, type: 'sqlite', encrypted };
  }

  // Build final storage config, merging redis option if provided. An edge runtime reads no store from the environment
  let finalStorageConfig: StorageConfig | undefined = storageConfig ?? (isEdgeRuntime ? { type: 'memory' } : undefined);

  if (redis && !storageConfig) {
    const redisOptions = normalizeRedisOptions(redis);
    if (typeof redisOptions === 'string') {
      throw new ElicitationNotSupportedError(`Invalid Redis configuration: ${redisOptions}`);
    }
    if (isUpstashProvider(redisOptions) && !isEdgeRuntime) {
      throw new ElicitationNotSupportedError(
        "The redis option's Upstash store is not supported for elicitation stores: it runs without pub/sub, which " +
          'cross-node result routing requires. Use Redis, or ' +
          "storage: { type: 'upstash', upstash: { enablePubSub: true } }.",
      );
    }
    finalStorageConfig = isUpstashProvider(redisOptions)
      ? { type: 'upstash', upstash: { url: redisOptions.url, token: redisOptions.token } }
      : redisStorageConfigOf(redisOptions);
    const { host, port, client } = redisOptions as { host?: string; port?: number; client?: unknown };
    logger?.debug('[ElicitationStoreFactory] Converted redis option to storage config', {
      host,
      port,
      client: client !== undefined,
    });
  }

  if (isEdgeRuntime && finalStorageConfig?.type === 'cloudflare-kv') {
    throw new ElicitationNotSupportedError(
      'Cloudflare KV is not supported for elicitation stores: it is eventually consistent, so an answer could be ' +
        "missed or count twice. Use type 'cloudflare-d1' or 'cloudflare-durable-object'.",
    );
  }

  // Create storage using utils factory
  const storage = await createStorage({
    ...finalStorageConfig,
    prefix: keyPrefix,
    fallback: isEdgeRuntime ? 'error' : 'memory',
  });

  // Verify pub/sub support if required
  if (requiresPubSub && !isEdgeRuntime && !storage.supportsPubSub()) {
    throw new ElicitationNotSupportedError(
      'Elicitation requires pub/sub support for cross-node result routing. ' +
        'The configured storage backend does not support pub/sub. ' +
        'Use Memory (single-node), Redis, or Upstash storage.',
    );
  }

  // Create the base store
  const type = detectStorageType(storage, finalStorageConfig?.type);
  const Store =
    isEdgeRuntime && type === 'memory'
      ? (await import('./isolate-elicitation.store.js')).IsolateElicitationStore
      : StorageElicitationStore;
  let records: EncryptedRecords;
  try {
    const sqliteFile = type === 'sqlite' ? finalStorageConfig?.sqlite : undefined;
    const privacy = sqliteFile && (await sqlitePrivacyOf(sqliteFile));
    records = encryptRecords(new Store(storage, logger), type, { encryption, logger, ...privacy });
  } catch (error) {
    await storage.disconnect();
    throw error;
  }
  const { store, encrypted } = records;

  logger?.info('[ElicitationStoreFactory] Created elicitation store', {
    type,
    keyPrefix,
    supportsPubSub: storage.supportsPubSub(),
    encrypted,
  });

  return { store, type, storage, encrypted };
}

/**
 * Create an in-memory elicitation store explicitly.
 * Use this when you know you want in-memory storage regardless of configuration.
 *
 * @param options - Optional configuration
 * @returns An in-memory elicitation store
 */
export function createMemoryElicitationStore(
  options: {
    keyPrefix?: string;
    logger?: FrontMcpLogger;
    encryption?: {
      enabled?: boolean | 'auto';
      secret?: string;
    };
  } = {},
): ElicitationStoreResult {
  const { keyPrefix = 'mcp:elicit:', logger, encryption } = options;

  const storage = createMemoryStorage({ prefix: keyPrefix });
  const { store, encrypted } = encryptRecords(new StorageElicitationStore(storage, logger), 'memory', {
    encryption,
    logger,
  });

  logger?.debug('[ElicitationStoreFactory] Created explicit in-memory elicitation store', { encrypted });

  return { store, type: 'memory', storage, encrypted };
}

type EncryptedRecords = Pick<ElicitationStoreResult, 'store' | 'encrypted'>;

interface RecordOptions extends Pick<ElicitationStoreOptions, 'encryption' | 'logger'> {
  /** Whether nobody but the server's user can read the store. @default true for memory */
  isPrivate?: boolean;
  /** Whether the store encrypts its values itself. */
  isEncrypted?: boolean;
}

/** Whether others can read a SQLite file, and whether it encrypts its values itself. */
async function sqlitePrivacyOf(sqlite: SqliteFile): Promise<Pick<RecordOptions, 'isPrivate' | 'isEncrypted'>> {
  return { isPrivate: await isOwnerOnlySqlite(sqlite), isEncrypted: encryptsItself(sqlite) };
}

/**
 * Encrypt the records of a store with the secret there is. Without one, `'auto'` keeps plain records only where nobody
 * else can read them: any other store it refuses in production, and warns of in development.
 */
function encryptRecords(
  store: ElicitationStore,
  type: ElicitationStoreResult['type'],
  { encryption, logger, isPrivate = type === 'memory', isEncrypted = false }: RecordOptions,
): EncryptedRecords {
  const { enabled = 'auto', secret } = encryption ?? {};
  if (enabled === false) return { store, encrypted: false };
  if (secret || isElicitationEncryptionAvailable()) {
    return { store: new EncryptedElicitationStore(store, { secret, logger }), encrypted: true };
  }
  if (isEncrypted) return { store, encrypted: true };
  if (enabled === true) throw missingEncryptionSecretError();
  if (!isPrivate) {
    const records = 'questions and answers';
    const storeName = type === 'auto' ? 'given' : type;
    if (isProduction()) {
      throw new ElicitationNotSupportedError(
        `elicitation: ${storeNeedsSecret(storeName, records)}, or keep them in memory with elicitation.store: false`,
      );
    }
    logger?.warn(`elicitation: ${storeKeepsPlainRecords(storeName, records)}`);
  }
  return { store, encrypted: false };
}

/** The error for `encryption.enabled: true` when neither the options nor the environment give a secret. */
function missingEncryptionSecretError(): ElicitationNotSupportedError {
  return new ElicitationNotSupportedError(
    'Elicitation encryption is enabled but no secret is available. ' +
      'Set MCP_ELICITATION_SECRET, MCP_SESSION_SECRET, or MCP_SERVER_SECRET environment variable, ' +
      'or provide a secret in the encryption configuration.',
  );
}

/**
 * Create an elicitation store from an existing storage instance.
 * Use this when you want to share a storage connection with other systems.
 *
 * @param storage - Existing storage instance
 * @param options - Optional configuration
 * @returns An elicitation store using the provided storage
 */
export function createElicitationStoreFromStorage(
  storage: RootStorage,
  options: {
    keyPrefix?: string;
    logger?: FrontMcpLogger;
    requiresPubSub?: boolean;
    encryption?: {
      enabled?: boolean | 'auto';
      secret?: string;
    };
  } = {},
): ElicitationStoreResult {
  const { keyPrefix = 'mcp:elicit:', logger, requiresPubSub = true, encryption } = options;

  // Verify pub/sub support if required
  if (requiresPubSub && !storage.supportsPubSub()) {
    throw new ElicitationNotSupportedError(
      'Elicitation requires pub/sub support for cross-node result routing. ' +
        'The provided storage does not support pub/sub.',
    );
  }

  // Create namespaced storage with prefix
  const namespacedStorage = storage.namespace(keyPrefix.replace(/:$/, ''));
  const type = detectStorageType(storage);
  const { store, encrypted } = encryptRecords(new StorageElicitationStore(namespacedStorage, logger), type, {
    encryption,
    logger,
  });

  logger?.debug('[ElicitationStoreFactory] Created elicitation store from existing storage', {
    type,
    keyPrefix,
    encrypted,
  });

  return { store, type, storage, encrypted };
}

/**
 * Create a SQLite-backed elicitation store for local-only deployments.
 * Uses EventEmitter for single-process pub/sub (no distributed pub/sub needed).
 *
 * @param sqliteConfig - SQLite storage configuration
 * @param storeOptions - Optional store configuration
 * @returns A SQLite-backed elicitation store
 *
 * @example
 * ```typescript
 * const store = createSqliteElicitationStore(
 *   { path: '~/.frontmcp/data/elicitation.sqlite' },
 *   { logger },
 * );
 * ```
 */
export function createSqliteElicitationStore(
  sqliteConfig: SqliteOptionsInput,
  storeOptions: {
    keyPrefix?: string;
    logger?: FrontMcpLogger;
  } = {},
): ElicitationStore {
  const { keyPrefix = 'mcp:elicit:', logger } = storeOptions;

  // Lazy require to avoid bundling @frontmcp/storage-sqlite when not used

  const { SqliteElicitationStore } = requireOptionalModule('@frontmcp/storage-sqlite', () =>
    require('@frontmcp/storage-sqlite'),
  );

  logger?.info('[ElicitationStoreFactory] Creating SQLite elicitation store', {
    path: sqliteConfig.path,
    keyPrefix,
  });

  return new SqliteElicitationStore({
    ...sqliteConfig,
    keyPrefix,
  });
}
