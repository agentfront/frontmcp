/**
 * Storage Factory
 *
 * Factory function to create storage adapters with auto-detection.
 */

import { z } from '@frontmcp/lazy-zod';

import { getEnv, isProduction } from '#env';
import { getRuntimeContext } from '#runtime-context';

import { requireOptionalModule } from '../optional-module';
import { MemoryStorageAdapter } from './adapters/memory';
import { StorageConfigError, VercelKvRemovedError } from './errors';
import { createNamespacedStorage, createRootStorage } from './namespace';
import type { RootStorage, SqliteAdapterOptions, StorageAdapter, StorageConfig, StorageType } from './types';

/** Required through a variable: it depends on this package, so a literal would make bundlers and Nx see a cycle. */
const SQLITE_STORAGE_PACKAGE = '@frontmcp/storage-sqlite';

interface SqliteStorageModule {
  SqliteStorageAdapter: new (options: SqliteAdapterOptions) => StorageAdapter;
}

const PATH_REQUIRED = { error: 'is required (the path of the database file)' };

const sqliteAdapterOptionsSchema = z.object({
  path: z.string(PATH_REQUIRED).min(1, PATH_REQUIRED),
  walMode: z.boolean().optional(),
  busyTimeoutMs: z.number().int().nonnegative().optional(),
  ttlCleanupIntervalMs: z.number().int().nonnegative().optional(),
  encryption: z
    .object({ secret: z.string().min(1), earlierValues: z.enum(['refuse', 'rewrite']).optional() })
    .optional(),
});

/** The `sqlite` block of a config, validated; a mistake in it is the caller's to fix, so no fallback hides it. */
function parseSqliteOptions(options: SqliteAdapterOptions | undefined): SqliteAdapterOptions {
  const result = sqliteAdapterOptionsSchema.safeParse(options ?? {});
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) => `sqlite.${issue.path.join('.')}: ${issue.message}`);
  throw new StorageConfigError('sqlite', problems.join('; '));
}

/** The SQLite package: the copy a bundle registered with `registerOptionalModule()`, else required. */
function loadSqliteStorage(): SqliteStorageModule {
  try {
    return requireOptionalModule(SQLITE_STORAGE_PACKAGE, () => require(SQLITE_STORAGE_PACKAGE) as SqliteStorageModule);
  } catch (error) {
    const missing = (error as { code?: unknown }).code === 'MODULE_NOT_FOUND';
    if (!missing || !String((error as Error).message).includes(SQLITE_STORAGE_PACKAGE)) throw error;
    throw new StorageConfigError(
      'sqlite',
      `the sqlite type needs ${SQLITE_STORAGE_PACKAGE}. Install it with: npm install ${SQLITE_STORAGE_PACKAGE}`,
    );
  }
}

/** Whether this process already printed the no-distributed-storage warning. */
let noDistributedStorageWarned = false;

/** Warn once per process that production runs on in-memory storage; a page has no backend to configure. */
function warnNoDistributedStorage(): void {
  if (noDistributedStorageWarned || getRuntimeContext().runtime === 'browser') return;
  noDistributedStorageWarned = true;
  console.warn(
    '[storage] Warning: No distributed storage backend detected in production. ' +
      'Using in-memory storage. Set REDIS_URL, or UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.',
  );
}

/** For a server told that memory is fine: from now on this process does not warn that auto-detection found none. */
export function acknowledgeMemoryStorage(): void {
  noDistributedStorageWarned = true;
}

/** Whether this process already said that the Vercel KV variables are no longer read. */
let vercelKvVariablesWarned = false;

/** Whether both variables 1.x auto-detected Vercel KV from are set. */
function hasVercelKvVariables(): boolean {
  return !!getEnv('KV_REST_API_URL') && !!getEnv('KV_REST_API_TOKEN');
}

/** Warn once that auto-detection no longer reads KV_REST_API_URL / KV_REST_API_TOKEN (BC2-052). */
function warnVercelKvVariablesIgnored(): void {
  if (vercelKvVariablesWarned || !hasVercelKvVariables()) return;
  vercelKvVariablesWarned = true;
  console.warn(
    '[storage] Warning: KV_REST_API_URL and KV_REST_API_TOKEN are no longer read (BC2-052): FrontMCP 2.0 has no ' +
      'Vercel KV storage. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN to the same values and install ' +
      '@upstash/redis to keep the store.',
  );
}

/** Whether this process already said that auto-detection passed over Redis. */
let redisPassedOverWarned = false;

/** Warn once that auto-detection passes over Redis in the browser build, which Vercel's edge runtime gets too. */
function warnRedisPassedOver(variable: string): void {
  if (redisPassedOverWarned) return;
  redisPassedOverWarned = true;
  console.warn(
    `[storage] Warning: ${variable} is not used, as this runtime cannot open the TCP connection Redis needs: ` +
      'stores are in the memory of each instance. For Upstash over HTTP, set UPSTASH_REDIS_REST_URL and ' +
      'UPSTASH_REDIS_REST_TOKEN and install @upstash/redis.',
  );
}

/** A config that still names Vercel KV fails, whatever its fallback (BC2-052). */
function refuseVercelKv(config: StorageConfig): void {
  const legacy = config as { type?: unknown; vercelKv?: unknown };
  if (legacy.type === 'vercel-kv') throw new VercelKvRemovedError("storage type 'vercel-kv'", "type: 'upstash'");
  if (legacy.vercelKv !== undefined) throw new VercelKvRemovedError('storage vercelKv', 'upstash: { url, token }');
}

/**
 * Detect the best available storage type based on environment.
 *
 * Detection order:
 * 1. Upstash (UPSTASH_REDIS_REST_URL)
 * 2. Redis (REDIS_URL or REDIS_HOST), except in the browser build
 * 3. Memory (fallback)
 */
function detectStorageType(): StorageType {
  // Check for Upstash
  if (getEnv('UPSTASH_REDIS_REST_URL') && getEnv('UPSTASH_REDIS_REST_TOKEN')) {
    return 'upstash';
  }
  warnVercelKvVariablesIgnored();

  // Check for Redis
  const redisVariable = ['REDIS_URL', 'REDIS_HOST'].find((name) => getEnv(name));
  if (redisVariable) {
    if (getRuntimeContext().runtime !== 'browser') return 'redis';
    warnRedisPassedOver(redisVariable);
  }

  // Default to memory
  return 'memory';
}

/**
 * Create a storage adapter based on type.
 */
async function createAdapter(type: StorageType, config: StorageConfig): Promise<StorageAdapter> {
  switch (type) {
    case 'memory': {
      return new MemoryStorageAdapter(config.memory);
    }

    case 'redis': {
      // Dynamic import to avoid bundling ioredis
      const { RedisStorageAdapter } = await import('./adapters/redis.js');
      return new RedisStorageAdapter(config.redis);
    }

    case 'upstash': {
      // Dynamic import to avoid bundling @upstash/redis
      const { UpstashStorageAdapter } = await import('./adapters/upstash.js');
      return new UpstashStorageAdapter(config.upstash);
    }

    case 'sqlite': {
      const { SqliteStorageAdapter } = loadSqliteStorage();
      return new SqliteStorageAdapter(parseSqliteOptions(config.sqlite));
    }

    case 'cloudflare-kv': {
      const { CloudflareKvStorageAdapter } = await import('./adapters/cloudflare-kv.js');
      return new CloudflareKvStorageAdapter(config.cloudflareKv);
    }

    case 'cloudflare-d1': {
      const { CloudflareD1StorageAdapter } = await import('./adapters/cloudflare-d1.js');
      return new CloudflareD1StorageAdapter(config.cloudflareD1);
    }

    case 'cloudflare-durable-object': {
      const { CloudflareDurableObjectStorageAdapter } = await import('./adapters/cloudflare-durable-object.js');
      return new CloudflareDurableObjectStorageAdapter(config.cloudflareDurableObject);
    }

    case 'auto':
      throw new StorageConfigError('auto', 'Auto type should be resolved before calling createAdapter');

    default:
      throw new StorageConfigError('unknown', `Unknown storage type: ${type}`);
  }
}

/**
 * Create a storage instance.
 *
 * @param config - Storage configuration
 * @returns Promise<RootStorage> - Namespaced storage instance
 * @throws VercelKvRemovedError for a config that names Vercel KV, and in production when auto-detection finds only
 *   `KV_REST_API_URL` and `KV_REST_API_TOKEN` (BC2-052): install `@upstash/redis` and set `type: 'upstash'`, with the
 *   values copied to `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` or passed as `upstash: { url, token }`
 *   (the Upstash adapter does not read the `KV_REST_API_*` variables); or `type: 'memory'` / `fallback: 'memory'`
 *
 * @example Basic usage with auto-detection
 * ```typescript
 * const store = await createStorage();
 * await store.set('key', 'value');
 * ```
 *
 * @example Explicit type
 * ```typescript
 * const store = await createStorage({ type: 'redis', redis: { url: 'redis://localhost:6379' } });
 * await store.connect();
 * ```
 *
 * @example A SQLite file shared by the processes on one machine (needs `@frontmcp/storage-sqlite`)
 * ```typescript
 * const store = await createStorage({ type: 'sqlite', sqlite: { path: '/var/lib/my-app/state.sqlite' } });
 * await store.incr('runs');
 * ```
 *
 * @example With namespaces
 * ```typescript
 * const store = await createStorage({ type: 'memory' });
 * const session = store.namespace('session', sessionId);
 * await session.set('user', JSON.stringify(user));
 * // Key: session:{sessionId}:user
 * ```
 *
 * @example With root prefix
 * ```typescript
 * const store = await createStorage({
 *   type: 'redis',
 *   prefix: 'myapp:',
 *   redis: { host: 'localhost' }
 * });
 * // All keys will be prefixed with 'myapp:'
 * ```
 */
export async function createStorage(config: StorageConfig = {}): Promise<RootStorage> {
  refuseVercelKv(config);
  let type = config.type ?? 'auto';
  const fallback = config.fallback ?? (isProduction() ? 'error' : 'memory');

  // Resolve 'auto' type
  if (type === 'auto') {
    type = detectStorageType();

    if (type === 'memory' && isProduction()) {
      if (fallback === 'error' && hasVercelKvVariables()) {
        throw new VercelKvRemovedError(
          'Detecting Vercel KV from KV_REST_API_URL and KV_REST_API_TOKEN',
          "type: 'upstash' (or type: 'memory' or fallback: 'memory' to keep this store in the process)",
        );
      }
      warnNoDistributedStorage();
    }
  }

  if (type === 'sqlite') parseSqliteOptions(config.sqlite);

  let adapter: StorageAdapter;

  try {
    adapter = await createAdapter(type, config);
  } catch (e) {
    // Handle fallback
    if (fallback === 'memory' && type !== 'memory') {
      console.warn(
        `[storage] Warning: Failed to create ${type} adapter, falling back to memory. ` +
          `Error: ${e instanceof Error ? e.message : String(e)}`,
      );
      adapter = new MemoryStorageAdapter(config.memory);
    } else {
      throw e;
    }
  }

  // Connect the adapter
  try {
    await adapter.connect();
  } catch (e) {
    // Handle connection failure with fallback
    if (fallback === 'memory' && type !== 'memory') {
      console.warn(
        `[storage] Warning: Failed to connect to ${type}, falling back to memory. ` +
          `Error: ${e instanceof Error ? e.message : String(e)}`,
      );
      adapter = new MemoryStorageAdapter(config.memory);
      await adapter.connect();
    } else {
      throw e;
    }
  }

  // Wrap with namespace if prefix is provided
  if (config.prefix) {
    return createNamespacedStorage(adapter, config.prefix);
  }

  return createRootStorage(adapter);
}

/**
 * Create a storage instance synchronously (memory only).
 *
 * Use this when you need synchronous creation and are okay with memory storage.
 * For distributed storage, use the async `createStorage` function instead.
 *
 * @param config - Memory adapter options
 * @returns RootStorage - Namespaced storage instance
 *
 * @example
 * ```typescript
 * const store = createMemoryStorage({ maxEntries: 1000 });
 * store.connect().then(() => {
 *   store.set('key', 'value');
 * });
 * ```
 */
export function createMemoryStorage(
  config: import('./types').MemoryAdapterOptions & { prefix?: string } = {},
): RootStorage {
  const adapter = new MemoryStorageAdapter(config);

  if (config.prefix) {
    return createNamespacedStorage(adapter, config.prefix);
  }

  return createRootStorage(adapter);
}

/**
 * Get the detected storage type without creating an adapter.
 * Useful for logging or conditional logic.
 *
 * @returns The detected storage type
 */
export function getDetectedStorageType(): StorageType {
  return detectStorageType();
}
