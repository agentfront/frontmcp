import {
  createStorage,
  DEFAULT_D1_BINDING,
  DEFAULT_DURABLE_OBJECT_STORE_BINDING,
  secretFromEnv,
  workerBinding,
  type RootStorage,
  type SqliteAdapterOptions,
  type StorageConfig,
} from '@frontmcp/utils';

import { isRedisConnectionOptions, redisStorageConfigOf, type FrontMcpLogger, type RedisOptions } from '../../common';
import { sharedStorageOf, type CloudflareStoreOptions } from '../../common/metadata/shared-store.metadata';
import { EventSubscriptionStoreError } from '../../errors';
import { StorageEventSubscriptionStore, type EventSubscriptionStore } from './event-subscription.store';

export type EventSubscriptionStoreType = 'memory' | NonNullable<CloudflareStoreOptions['type']>;

/** `events.store`, with its defaults applied, and what the server adds. */
export interface EventSubscriptionStoreOptions extends CloudflareStoreOptions {
  /** `events.store.redis`. */
  redis?: RedisOptions;
  /** `events.store.sqlite`. */
  sqlite?: SqliteAdapterOptions;
  /** @default 'mcp:events:' */
  keyPrefix?: string;
  /** Encrypts stored subscriptions. By default `MCP_EVENTS_SECRET`, else `MCP_SESSION_SECRET`, else `MCP_SERVER_SECRET`. */
  secret?: string;
  logger?: FrontMcpLogger;
}

export interface EventSubscriptionStoreResult {
  store: EventSubscriptionStore;
  type: EventSubscriptionStoreType;
  /** Whether subscriptions outlive the process: all but memory do. */
  durable: boolean;
  encrypted: boolean;
  /** The storage the store owns; the outbox keeps its records in it too. */
  storage: RootStorage;
  /** The secret records are encrypted with, for the outbox to encrypt its own. Never log it. */
  secret?: string;
}

/** The secret stored subscriptions are encrypted with, from the environment. */
function eventsSecretFromEnv(): string | undefined {
  return (
    secretFromEnv('MCP_EVENTS_SECRET') ?? secretFromEnv('MCP_SESSION_SECRET') ?? secretFromEnv('MCP_SERVER_SECRET')
  );
}

/** The storage config of the backend the options name; memory for none. */
function storageConfigOf(options: EventSubscriptionStoreOptions): StorageConfig & { type: EventSubscriptionStoreType } {
  const { redis } = options;
  const shared = sharedStorageOf(options);
  if (shared) return shared;
  if (!redis) return { type: 'memory' };
  if (!isRedisConnectionOptions(redis)) {
    throw new EventSubscriptionStoreError(
      'Upstash has no atomic compare-and-set here, which subscription updates need. ' +
        'Use a Redis server in events.store.redis, or events.store.sqlite. On Cloudflare Workers use events.store: ' +
        "{ type: 'cloudflare-d1' } or { type: 'cloudflare-durable-object' }.",
    );
  }
  return redisStorageConfigOf(redis);
}

/** Refuse a Cloudflare store whose binding the Worker lacks at the start: the store reads it on its first use only. */
function assertWorkerBinding({ type, cloudflareD1, cloudflareDurableObject }: StorageConfig): void {
  const isD1 = type === 'cloudflare-d1';
  if (!isD1 && type !== 'cloudflare-durable-object') return;
  if (isD1 ? cloudflareD1?.database : cloudflareDurableObject?.namespace) return;
  const binding = isD1
    ? (cloudflareD1?.binding ?? DEFAULT_D1_BINDING)
    : (cloudflareDurableObject?.binding ?? DEFAULT_DURABLE_OBJECT_STORE_BINDING);
  if (workerBinding(binding) !== undefined) return;
  const [section, buildOption] = isD1 ? ['[[d1_databases]]', 'd1'] : ['[[durable_objects.bindings]]', 'durableObject'];
  throw new EventSubscriptionStoreError(
    `events.store.type is '${type}', but the Worker has no binding "${binding}". Declare it in wrangler.toml ` +
      `(${section}), or set deployments[].storage.${buildOption} in frontmcp.config so ` +
      '`frontmcp build --target cloudflare` writes it.',
  );
}

/** Open the storage of one backend under a key prefix. */
async function openStorage(config: ReturnType<typeof storageConfigOf>, keyPrefix: string): Promise<RootStorage> {
  assertWorkerBinding(config);
  try {
    return await createStorage({ ...config, prefix: keyPrefix, fallback: 'error' });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new EventSubscriptionStoreError(`the ${config.type} store cannot be opened: ${reason}`);
  }
}

/** Open the storage `events.store` names without a subscription store on it, for a server that keeps none. */
export function openEventStorage(
  options: Omit<EventSubscriptionStoreOptions, 'secret' | 'logger'> = {},
): Promise<RootStorage> {
  return openStorage(storageConfigOf(options), options.keyPrefix ?? 'mcp:events:');
}

/** Open the subscription store: memory by default, else what `events.store` names. */
export async function createEventSubscriptionStore(
  options: EventSubscriptionStoreOptions = {},
): Promise<EventSubscriptionStoreResult> {
  const { keyPrefix = 'mcp:events:', logger } = options;
  const config = storageConfigOf(options);
  const durable = config.type !== 'memory';
  const secret = options.secret ?? eventsSecretFromEnv();
  if (durable && !secret) {
    throw new EventSubscriptionStoreError(
      `the ${config.type} store keeps webhook signing secrets, so it needs a secret to encrypt them with: ` +
        'set MCP_EVENTS_SECRET (or MCP_SESSION_SECRET / MCP_SERVER_SECRET).',
    );
  }

  const storage = await openStorage(config, keyPrefix);

  logger?.info('Event subscriptions are stored', { type: config.type, encrypted: secret !== undefined });
  return {
    store: new StorageEventSubscriptionStore({ storage, secret }),
    type: config.type,
    durable,
    encrypted: secret !== undefined,
    storage,
    secret,
  };
}
