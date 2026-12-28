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
import { JobStoreNotSupportedError } from '../../errors/job.errors';
import { type JobStateStore } from './job-state.interface';
import { MemoryJobStateStore } from './memory-job-state.store';
import { RedisJobStateStore, type RedisStateStoreLike } from './redis-job-state.store';
import { StorageJobStateStore } from './storage-job-state.store';
import { WorkerJobStateStore } from './worker-job-state.store';

export interface JobStateStoreOptions extends CloudflareStoreOptions {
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
  ttlSeconds?: number;
}

export interface JobStateStoreResult {
  store: JobStateStore;
  type: 'memory' | NonNullable<CloudflareStoreOptions['type']>;
}

/** Whether the isolates of a Cloudflare Worker share this job store. */
export function isWorkerJobStore(type: JobStateStoreResult['type']): boolean {
  return type === 'cloudflare-d1' || type === 'cloudflare-durable-object';
}

/** The job stores connect to `jobs.store.redis` over the Redis protocol, which Upstash's REST API does not serve. */
export function refuseUpstashJobStore(redis: JobStateStoreOptions['redis']): void {
  if (redis?.provider !== 'upstash') return;
  throw new JobStoreNotSupportedError(
    'Upstash is not supported for job stores: jobs.store.redis is opened over the Redis protocol, which the Upstash ' +
      'REST API does not serve. Use a Redis server (Upstash also serves rediss://), jobs.store.sqlite, on Cloudflare ' +
      "Workers jobs.store: { type: 'cloudflare-d1' } or { type: 'cloudflare-durable-object' }, or jobs.store: false.",
  );
}

/**
 * Factory function to create a JobStateStore: Cloudflare D1 or a Durable Object when `type` names it, or SQLite when
 * `sqlite` is set (a mistake in either fails, with no fallback), then Redis, falling back to memory when the Redis
 * client cannot be created.
 */
export async function createJobStateStore(
  options?: JobStateStoreOptions,
  logger?: FrontMcpLogger,
): Promise<JobStateStoreResult> {
  const keyPrefix = options?.keyPrefix ?? 'mcp:jobs:';
  const ttlSeconds = options?.ttlSeconds ?? 86400;

  const sharedStorage = options && sharedStorageOf(options);
  if (sharedStorage) {
    const storage = await createStorage({ ...sharedStorage, prefix: keyPrefix, fallback: 'error' });
    const Store = isWorkerJobStore(sharedStorage.type) ? WorkerJobStateStore : StorageJobStateStore;
    return { store: new Store(storage, ttlSeconds), type: sharedStorage.type };
  }

  if (options?.redis) {
    refuseUpstashJobStore(options.redis);
    try {
      const { client, owned } = createRedisConnection({
        ...redisConnectionOf(options.redis as RedisConnectionConfig),
        label: 'JobStateStore',
        logger,
      });
      return {
        // A client the store opened is closed on dispose(); the app's own client is not
        store: new RedisJobStateStore(client as unknown as RedisStateStoreLike, logger, keyPrefix, ttlSeconds, {
          ownsClient: owned,
        }),
        type: 'redis',
      };
    } catch (err) {
      // A url and a field that contradict each other stop startup, as in every other redis option
      if (err instanceof StorageConfigError) throw err;
      logger?.warn?.(`Failed to create Redis job state store, falling back to memory: ${err}`);
    }
  }

  return {
    store: new MemoryJobStateStore({ ttlSeconds }),
    type: 'memory',
  };
}
