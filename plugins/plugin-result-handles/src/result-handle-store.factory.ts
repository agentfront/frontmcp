import { createStorage, type StorageConfig } from '@frontmcp/utils';

import { ResultHandleStore, type ResultHandleRetention } from './result-handle.store';

export interface ResultHandleStoreOptions extends ResultHandleRetention {
  /** Passed to `createStorage()`: memory, Redis, Vercel KV, Upstash or SQLite. */
  storage: StorageConfig;
  /** The key prefix of folded answers. */
  namespace: string;
  ttlSeconds: number;
}

/** A connected {@link ResultHandleStore}; on memory it keeps no more answers than the storage holds, so it picks which go. */
export async function createResultHandleStore(options: ResultHandleStoreOptions): Promise<ResultHandleStore> {
  const storage = await createStorage(options.storage);
  const { slidingTtl, maxLifetimeSeconds, maxStoredBytes } = options;
  const memoryEntries = options.storage.memory?.maxEntries;
  const type = options.storage.type ?? 'auto';
  const mayBeMemory = type === 'memory' || type === 'auto';
  return new ResultHandleStore(storage.namespace(options.namespace), options.ttlSeconds, {
    slidingTtl,
    maxLifetimeSeconds,
    maxStoredBytes,
    maxStoredAnswers: mayBeMemory && memoryEntries ? memoryEntries : options.maxStoredAnswers,
  });
}
