import { createStorage, type StorageConfig } from '@frontmcp/utils';

import {
  isRedisConnectionOptions,
  isUpstashProvider,
  redisOptionsSchema,
  redisStorageConfigOf,
  type IdempotencyOptions,
  type SqliteOptionsInput,
} from '../../common';
import { sharedStorageOf } from '../../common/metadata/shared-store.metadata';
import { IdempotencyLedger } from './idempotency-ledger';

const DEFAULT_KEY_PREFIX = 'mcp:idempotency:';

/** The settings `idempotencyStorageConfig()` reads: the server's `idempotency`, `redis` and `sqlite`. */
export interface IdempotencyStoreSources {
  idempotency?: IdempotencyOptions;
  redis?: unknown;
  sqlite?: SqliteOptionsInput;
}

function redisStorageOf(redis: unknown): StorageConfig | undefined {
  const parsed = redis === undefined ? undefined : redisOptionsSchema.safeParse(redis);
  if (!parsed?.success) return undefined;
  if (isUpstashProvider(parsed.data)) {
    const { url, token } = parsed.data;
    return { type: 'upstash', upstash: { url, token } };
  }
  return isRedisConnectionOptions(parsed.data) ? redisStorageConfigOf(parsed.data) : undefined;
}

function sqliteStorageOf(sqlite: SqliteOptionsInput | undefined): StorageConfig | undefined {
  return sqlite?.path ? { type: 'sqlite', sqlite: { ...sqlite, path: sqlite.path } } : undefined;
}

/**
 * Where idempotent results are kept: `idempotency.store`, else the server's `redis`, else its `sqlite`, else memory.
 * `idempotency.store: false` keeps them in memory.
 */
export function idempotencyStorageConfig({ idempotency, redis, sqlite }: IdempotencyStoreSources): StorageConfig {
  const store = idempotency?.store;
  const prefix = (store && store.keyPrefix) || DEFAULT_KEY_PREFIX;
  const backend =
    store === false
      ? undefined
      : store && (store.type || store.redis || store.sqlite)
        ? (sharedStorageOf(store) ?? redisStorageOf(store.redis))
        : (redisStorageOf(redis) ?? sqliteStorageOf(sqlite));
  return { ...(backend ?? { type: 'memory' }), prefix, fallback: 'error' };
}

/** Open the ledger of `idempotent` tools' results on its storage; `close` disconnects that storage. */
export async function openIdempotencyLedger(
  sources: IdempotencyStoreSources,
): Promise<{ ledger: IdempotencyLedger; close: () => Promise<void> }> {
  const config = idempotencyStorageConfig(sources);
  const storage = await createStorage(config);
  // Only a statement looks for a Worker's binding
  if (config.type?.startsWith('cloudflare-')) await storage.get('start');
  return { ledger: new IdempotencyLedger(storage), close: () => storage.disconnect() };
}
