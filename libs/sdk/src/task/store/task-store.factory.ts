/**
 * TaskStore factory — mirrors the elicitation-store factory pattern.
 *
 * Auto-detects the storage backend from config / env. Memory is the default
 * for single-node / development; Redis or Upstash is required for multi-node
 * deployments (both support pub/sub for cross-node terminal/cancel routing).
 *
 * The top-level `redis: { provider: 'upstash' }` runs without pub/sub, so it does not back tasks, matching the
 * elicitation store; `storage: { type: 'upstash', upstash: { enablePubSub: true } }` does.
 * Cloudflare KV is not supported (no compare-and-set); Cloudflare D1 and Durable Object stores are: without
 * pub/sub, waiting callers poll, and a running task polls its record for a cancel made on another instance.
 *
 * @module task/store/task-store.factory
 */

import { createMemoryStorage, createStorage, getEnv, type RootStorage, type StorageConfig } from '@frontmcp/utils';

import { isUpstashProvider, redisStorageConfigOf, type FrontMcpLogger, type RedisOptionsInput } from '../../common';
import { normalizeRedisOptions } from '../../common/types/options/redis/schema';
import { requireOptionalModule } from '../../scope/optional-dependency.util';
import { hasSqliteDriver, SQLITE_ON_EDGE_REMEDY } from '../../storage/sqlite-on-edge';
import { type TaskListSource } from '../task.types';
import { CANCEL_POLL_INTERVAL_MS, StorageTaskStore } from './storage-task.store';
import { isExplicitStorage } from './task-backend.utils';
import { type TaskStore } from './task.store';

export class TaskStoreNotSupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskStoreNotSupportedError';
  }
}

export interface TaskStoreOptions {
  /** Storage config (@frontmcp/utils shape). */
  storage?: StorageConfig;
  /** Convenience: legacy redis option, mapped into `storage` when `storage` is absent. */
  redis?: RedisOptionsInput;
  /** Key prefix for all task keys. Default `mcp:task:`. */
  keyPrefix?: string;
  /** Logger. */
  logger?: FrontMcpLogger;
  /** Edge runtime mode — requires distributed storage. */
  isEdgeRuntime?: boolean;
  /** Where `tasks/list` reads a session's tasks (not the SQLite store, which queries by session). Default `'index'`. */
  listFrom?: TaskListSource;
  /** The longest a task lives (`tasks.maxTtlMs`), which the session index keeps its count for. */
  maxTtlMs?: number;
  /**
   * SQLite backend options. When provided, the factory returns a
   * `SqliteTaskStore` instead of the utils-backed implementation.
   * Required for cross-invocation persistence in CLI mode.
   */
  sqlite?: {
    path: string;
    encryption?: { secret: string };
    walMode?: boolean;
    ttlCleanupIntervalMs?: number;
    busyTimeoutMs?: number;
  };
}

/** The strongly consistent Cloudflare stores, which compare-and-set a task's status in one step. */
const CLOUDFLARE_TASK_STORAGE = ['cloudflare-d1', 'cloudflare-durable-object'] as const;

type CloudflareTaskStorage = (typeof CLOUDFLARE_TASK_STORAGE)[number];

export interface TaskStoreResult {
  store: TaskStore;
  type: 'memory' | 'redis' | 'upstash' | 'sqlite' | CloudflareTaskStorage | 'auto';
  /**
   * Underlying storage instance (not populated for the SQLite backend, which
   * manages its own Database connection internally).
   */
  storage?: RootStorage;
}

/**
 * Report the actual backend of a resolved storage. The explicit config wins —
 * env-var probing is only a last-ditch guess when neither the config nor the
 * storage object carries a discriminator (e.g. an auto-detecting storage).
 */
function detectStorageType(
  storage: RootStorage,
  configuredType?: StorageConfig['type'],
): 'memory' | 'redis' | 'upstash' | 'sqlite' | CloudflareTaskStorage | 'auto' {
  // A store that fell back to memory, or `auto` that found nothing, is memory whatever the config named
  const adapterBackend = (storage as unknown as { root?: { backendName?: string } }).root?.backendName;
  if (
    adapterBackend === 'memory' ||
    adapterBackend === 'redis' ||
    adapterBackend === 'upstash' ||
    adapterBackend === 'sqlite'
  ) {
    return adapterBackend;
  }
  if (configuredType === 'redis') return 'redis';
  if (configuredType === 'upstash') return 'upstash';
  if (configuredType === 'sqlite') return 'sqlite';
  if (configuredType === 'memory') return 'memory';
  if (CLOUDFLARE_TASK_STORAGE.includes(configuredType as CloudflareTaskStorage)) {
    return configuredType as CloudflareTaskStorage;
  }
  const storageBackend =
    (storage as unknown as { type?: string; backendName?: string }).type ??
    (storage as unknown as { backendName?: string }).backendName;
  if (storageBackend === 'redis' || storageBackend === 'upstash' || storageBackend === 'memory') {
    return storageBackend;
  }
  if (getEnv('UPSTASH_REDIS_REST_URL')) return 'upstash';
  if (getEnv('REDIS_URL') || getEnv('REDIS_HOST')) return 'redis';
  return 'memory';
}

export { resolvesToUpstashTaskBackend } from './task-backend.utils';

export async function createTaskStore(options: TaskStoreOptions = {}): Promise<TaskStoreResult> {
  const { storage: storageConfig, redis, keyPrefix = 'mcp:task:', logger, isEdgeRuntime = false, sqlite } = options;

  // Edge-runtime guard runs FIRST so SQLite (better-sqlite3 is a native module
  // and can't be loaded on Workers/Edge anyway) doesn't silently slip through.
  // A driver set with useSqliteDriver() opens the database without it.
  if (isEdgeRuntime && sqlite && !hasSqliteDriver()) {
    throw new TaskStoreNotSupportedError(
      'SQLite task store is not supported on Edge runtime without a SQLite driver (better-sqlite3 is a native ' +
        `module). ${SQLITE_ON_EDGE_REMEDY} Otherwise use Redis or Upstash.`,
    );
  }

  // SQLite takes priority when configured — same pattern as the elicitation store.
  if (sqlite) {
    // Lazy-require so we don't bundle @frontmcp/storage-sqlite (and better-sqlite3)
    // for users that never enable the SQLite backend.
    const { SqliteTaskStore } = requireOptionalModule(
      '@frontmcp/storage-sqlite',
      () => require('@frontmcp/storage-sqlite') as typeof import('@frontmcp/storage-sqlite'),
    );
    const store = new SqliteTaskStore({
      path: sqlite.path,
      encryption: sqlite.encryption,
      walMode: sqlite.walMode ?? true,
      ttlCleanupIntervalMs: sqlite.ttlCleanupIntervalMs ?? 60_000,
      busyTimeoutMs: sqlite.busyTimeoutMs,
      logger: logger
        ? {
            debug: (m, meta) => logger.debug(m, meta),
            warn: (m, meta) => logger.warn(m, meta),
            error: (m, meta) => logger.error(m, meta),
          }
        : undefined,
    });
    logger?.info('[TaskStoreFactory] Created SQLite task store', { path: sqlite.path, keyPrefix });
    return { store: store as unknown as TaskStore, type: 'sqlite' };
  }

  let finalStorageConfig: StorageConfig | undefined = storageConfig;

  if (redis && !isExplicitStorage(storageConfig)) {
    const redisOptions = normalizeRedisOptions(redis);
    if (typeof redisOptions === 'string') {
      throw new TaskStoreNotSupportedError(`Invalid Redis configuration: ${redisOptions}`);
    }
    if (isUpstashProvider(redisOptions)) {
      throw new TaskStoreNotSupportedError(
        "The redis option's Upstash store runs without pub/sub, which task result blocking and cancel signalling " +
          "require. Use Redis, or tasks.storage: { type: 'upstash', upstash: { enablePubSub: true } }.",
      );
    }
    finalStorageConfig = redisStorageConfigOf(redisOptions);
  }

  if (finalStorageConfig?.type === 'cloudflare-kv') {
    throw new TaskStoreNotSupportedError(
      'Cloudflare KV is not supported for task stores: it is eventually consistent and has no compare-and-set. ' +
        "Use tasks.storage: { type: 'cloudflare-d1' } or { type: 'cloudflare-durable-object' }.",
    );
  }

  if (isEdgeRuntime && (!finalStorageConfig || finalStorageConfig.type === 'memory')) {
    throw new TaskStoreNotSupportedError(
      'Tasks require distributed storage on Edge runtime. Configure Redis or Upstash, or on Cloudflare Workers ' +
        "tasks.storage: { type: 'cloudflare-d1' } or { type: 'cloudflare-durable-object' }.",
    );
  }

  const storage = await createStorage({
    ...finalStorageConfig,
    prefix: keyPrefix,
    fallback: isEdgeRuntime ? 'error' : (finalStorageConfig?.fallback ?? 'memory'),
  });

  const type = detectStorageType(storage, finalStorageConfig?.type);
  const sharedWithoutPubSub = type !== 'memory' && !storage.supportsPubSub();
  const store: TaskStore = new StorageTaskStore(storage, logger, {
    listFrom: options.listFrom,
    maxTtlMs: options.maxTtlMs,
    cancelPollIntervalMs: sharedWithoutPubSub ? CANCEL_POLL_INTERVAL_MS : undefined,
  });

  logger?.info('[TaskStoreFactory] Created task store', {
    type,
    keyPrefix,
    supportsPubSub: storage.supportsPubSub(),
  });

  return { store, type, storage };
}

/** Synchronous memory-backed factory, primarily for tests. */
export function createMemoryTaskStore(options: { keyPrefix?: string; logger?: FrontMcpLogger } = {}): TaskStoreResult {
  const { keyPrefix = 'mcp:task:', logger } = options;
  const storage = createMemoryStorage({ prefix: keyPrefix });
  return { store: new StorageTaskStore(storage, logger), type: 'memory', storage };
}
