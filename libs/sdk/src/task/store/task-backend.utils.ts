import { type StorageConfig } from '@frontmcp/utils';

import { type RedisOptionsInput } from '../../common';

/** A storage config that names a backend; `{}` and `{ type: 'auto' }` defer to environment detection. */
export function isExplicitStorage(storage?: StorageConfig): storage is StorageConfig {
  return Boolean(storage?.type && storage.type !== 'auto');
}

/**
 * True when the task backend would be the `redis` option's Upstash store, which runs without pub/sub and so cannot
 * back tasks. An explicit `storage` wins: `{ type: 'upstash', upstash: { enablePubSub: true } }` does back them.
 */
export function resolvesToUpstashTaskBackend(redis?: RedisOptionsInput, storage?: StorageConfig): boolean {
  if (isExplicitStorage(storage)) return false;
  return Boolean(redis && 'provider' in redis && redis.provider === 'upstash');
}
