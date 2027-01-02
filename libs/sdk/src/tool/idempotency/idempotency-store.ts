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
import { serverKeyPart } from '../../common/utils/server-keys.utils';
import { isCloudflareStorage } from '../../storage/cloudflare-storage';
import { idempotencyLimitsOf } from './idempotency-bounds';
import { IdempotencyLedger } from './idempotency-ledger';

const DEFAULT_KEY_PREFIX = 'mcp:idempotency:';

/** The settings `idempotencyStorageConfig()` reads: the server's `info.name`, `idempotency`, `redis` and `sqlite`. */
export interface IdempotencyStoreSources {
  serverName?: string;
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
 * `idempotency.store: false` keeps them in memory. The default prefix names the server.
 */
export function idempotencyStorageConfig(sources: IdempotencyStoreSources): StorageConfig {
  const { serverName, idempotency, redis, sqlite } = sources;
  const store = idempotency?.store;
  const backend =
    store === false
      ? undefined
      : store && (store.type || store.redis || store.sqlite)
        ? (sharedStorageOf(store) ?? redisStorageOf(store.redis))
        : (redisStorageOf(redis) ?? sqliteStorageOf(sqlite));
  const defaultPrefix =
    serverName === undefined ? DEFAULT_KEY_PREFIX : `${DEFAULT_KEY_PREFIX}${serverKeyPart(serverName)}:`;
  const prefix = (store && store.keyPrefix) || defaultPrefix;
  return { ...(backend ?? { type: 'memory' }), prefix, fallback: 'error' };
}

/** Open the ledger of `idempotent` tools' results on its storage; `close` disconnects that storage. */
export async function openIdempotencyLedger(
  sources: IdempotencyStoreSources & { serverName: string },
): Promise<{ ledger: IdempotencyLedger; close: () => Promise<void> }> {
  const config = idempotencyStorageConfig(sources);
  const storage = await createStorage(config);
  // Only a statement looks for a Worker's binding
  if (isCloudflareStorage(config.type)) await storage.get('start');
  return {
    ledger: new IdempotencyLedger(storage, idempotencyLimitsOf(sources.idempotency, config.type === 'memory')),
    close: () => storage.disconnect(),
  };
}
