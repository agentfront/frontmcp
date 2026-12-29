import {
  createRedisConnection,
  createStorage,
  redisConnectionOf,
  StorageConfigError,
  type RedisClientInput,
  type RedisClusterOption,
  type RedisConnectionConfig,
  type SqliteAdapterOptions,
} from '@frontmcp/utils';

import { type FrontMcpLogger } from '../../common/interfaces/logger.interface';
import { sharedStorageOf, type CloudflareStoreOptions } from '../../common/metadata/shared-store.metadata';
import { type JobDefinitionStore } from './job-definition.interface';
import { refuseUpstashJobStore } from './job-state-store.factory';
import { MemoryJobDefinitionStore } from './memory-job-definition.store';
import { RedisJobDefinitionStore, type RedisDefinitionStoreLike } from './redis-job-definition.store';
import { StorageJobDefinitionStore } from './storage-job-definition.store';

/* istanbul ignore next -- no-op fallback used only when caller omits logger */
const noopFn = () => {};
const noopLogger = {
  child: () => noopLogger,
  get verbose() {
    return noopFn;
  },
  get debug() {
    return noopFn;
  },
  get info() {
    return noopFn;
  },
  get warn() {
    return noopFn;
  },
  get error() {
    return noopFn;
  },
} as unknown as FrontMcpLogger;

export interface JobDefinitionStoreOptions extends CloudflareStoreOptions {
  redis?: {
    provider?: string;
    host?: string;
    port?: number;
    url?: string;
    password?: string;
    db?: number;
    tls?: boolean;
    /** The host (or url) is a Redis Cluster endpoint, or `{ nodes, options }`. */
    cluster?: RedisClusterOption;
    /** A Redis client you made, in place of the connection fields; never closed by the store. */
    client?: RedisClientInput;
  };
  /** A SQLite file the processes on one machine share; takes precedence over `redis`. */
  sqlite?: SqliteAdapterOptions;
  keyPrefix?: string;
}

export interface JobDefinitionStoreResult {
  store: JobDefinitionStore;
  type: 'memory' | NonNullable<CloudflareStoreOptions['type']>;
}

/**
 * Factory function to create a JobDefinitionStore: Cloudflare D1 or a Durable Object when `type` names it, or SQLite
 * when `sqlite` is set (a mistake in either fails, with no fallback), then Redis, falling back to memory when the
 * Redis client cannot be created.
 */
export async function createJobDefinitionStore(
  options?: JobDefinitionStoreOptions,
  logger?: FrontMcpLogger,
): Promise<JobDefinitionStoreResult> {
  const keyPrefix = options?.keyPrefix ?? 'mcp:jobs:def:';
  const effectiveLogger = logger ?? noopLogger;

  const sharedStorage = options && sharedStorageOf(options);
  if (sharedStorage) {
    const storage = await createStorage({ ...sharedStorage, prefix: keyPrefix, fallback: 'error' });
    return { store: new StorageJobDefinitionStore(storage), type: sharedStorage.type };
  }

  if (options?.redis) {
    refuseUpstashJobStore(options.redis);
    try {
      const { client, owned } = createRedisConnection({
        ...redisConnectionOf(options.redis as RedisConnectionConfig),
        label: 'JobDefinitionStore',
        logger: effectiveLogger,
      });
      return {
        // A client the factory opened is bound to the store, which closes it on dispose();
        // the app's own client is not.
        store: new RedisJobDefinitionStore(client as unknown as RedisDefinitionStoreLike, effectiveLogger, keyPrefix, {
          ownsClient: owned,
        }),
        type: 'redis',
      };
    } catch (err) {
      // A url and a field that contradict each other stop startup, as in every other redis option
      if (err instanceof StorageConfigError) throw err;
      effectiveLogger.warn(`Failed to create Redis job definition store, falling back to memory: ${err}`);
    }
  }

  return {
    store: new MemoryJobDefinitionStore(),
    type: 'memory',
  };
}
