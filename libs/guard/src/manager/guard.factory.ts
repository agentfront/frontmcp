/**
 * Guard Factory
 *
 * SDK-agnostic factory for creating GuardManager instances.
 * Accepts a StorageConfig from @frontmcp/utils.
 */

import { createMemoryStorage, createStorage, isProduction, type RootStorage } from '@frontmcp/utils';

import { DistributedSemaphore } from '../concurrency/semaphore';
import { GuardError, GuardStorageUnavailableError } from '../errors';
import { GuardManager } from './guard.manager';
import type { CreateGuardManagerArgs } from './types';

/**
 * Create and initialize a GuardManager with the appropriate storage backend.
 *
 * If config.storage is set, uses that directly.
 * Otherwise falls back to in-memory storage.
 *
 * A configured backend that cannot be reached rejects with
 * {@link GuardStorageUnavailableError}: rate limits fail closed unless
 * `storage.fallback: 'memory'` allows per-instance counters. The same policy
 * applies if the backend stops answering later, while the server runs.
 */
/**
 * `prefix` without its trailing colons. A scan, not `/:+$/`, which backtracks
 * quadratically on a long run of colons that doesn't end the string.
 */
function withoutTrailingColons(prefix: string): string {
  let end = prefix.length;
  while (end > 0 && prefix.charCodeAt(end - 1) === 58 /* ':' */) end--;
  return prefix.slice(0, end);
}

/** The keys of a `StorageConfig` that `createStorage` reads. */
const STORAGE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'type',
  'memory',
  'redis',
  'cloudflareKv',
  'cloudflareD1',
  'cloudflareDurableObject',
  'upstash',
  'sqlite',
  'prefix',
  'fallback',
]);

/**
 * Refuse a `throttle.storage` whose keys the storage factory does not read (BC2-016). The schema takes any object
 * there, so `{ provider: 'redis', host }` would build the storage from none of its keys: auto-detected, which
 * without `REDIS_URL` is per-instance memory.
 */
function checkStorageKeys(args: CreateGuardManagerArgs): void {
  const { storage } = args.config;
  if (!storage) return;
  const unknown = Object.keys(storage).filter((key) => !STORAGE_CONFIG_KEYS.has(key));
  if (unknown.length === 0) return;
  throw new GuardError(
    `throttle.storage has keys it does not read (${unknown.join(', ')}); it takes ` +
      `${[...STORAGE_CONFIG_KEYS].join(', ')}, as in { type: 'redis', redis: { config: { host } } }.`,
    'GUARD_STORAGE_UNKNOWN_KEYS',
    500,
  );
}

export async function createGuardManager(args: CreateGuardManagerArgs): Promise<GuardManager> {
  const { config, logger } = args;
  const keyPrefix = config.keyPrefix ?? 'mcp:guard:';

  checkStorageKeys(args);

  if ((config.storage?.memory?.maxEntries ?? 0) > 0) {
    throw new GuardError(
      'throttle.storage.memory.maxEntries lets the store evict entries, which frees concurrency slots still in use ' +
        'and resets rate-limit counters. Remove maxEntries: guard entries expire on their own.',
      'GUARD_STORAGE_EVICTS',
      500,
    );
  }

  let storage: RootStorage;

  if (config.storage) {
    try {
      storage = await createStorage(config.storage);
      await storage.connect();
    } catch (error) {
      throw new GuardStorageUnavailableError(config.storage.type ?? 'auto', error);
    }
  } else {
    logger?.warn(
      'GuardManager: No storage config provided, using in-memory storage (not suitable for distributed deployments)',
    );
    storage = createMemoryStorage();
    await storage.connect();
  }

  // `namespace()` appends its own separator, so a trailing one here would write
  // `mcp:guard::<entity>:…`.
  const namespacedStorage = storage.namespace(withoutTrailingColons(keyPrefix));

  logger?.info('GuardManager initialized', {
    keyPrefix,
    hasGlobalRateLimit: !!config.global,
    hasGlobalConcurrency: !!config.globalConcurrency,
    hasDefaultRateLimit: !!config.defaultRateLimit,
    hasDefaultConcurrency: !!config.defaultConcurrency,
    hasDefaultTimeout: !!config.defaultTimeout,
    hasIpFilter: !!config.ipFilter,
  });

  const { allowList, defaultAction } = config.ipFilter ?? {};
  if (allowList?.length && defaultAction !== 'deny') {
    logger?.warn(
      "GuardManager: ipFilter.allowList refuses no address without defaultAction: 'deny': one on neither list is allowed. " +
        "Set ipFilter.defaultAction: 'deny' to allow the listed addresses only. A list that only your own code reads, with isIpAllowListed(), can stay.",
    );
  }

  if (config.globalConcurrency || config.defaultConcurrency) {
    // Refuse a storage that can't hold concurrency slots now, not on the first call.
    await new DistributedSemaphore(namespacedStorage).verifyAtomicSlots();
  }

  return new GuardManager(namespacedStorage, config, {
    storageType: config.storage?.type ?? (config.storage ? 'auto' : 'memory'),
    // Same default as `createStorage`: fail closed in production, per-instance counters otherwise.
    fallback: config.storage?.fallback ?? (isProduction() ? 'error' : 'memory'),
    logger,
  });
}
