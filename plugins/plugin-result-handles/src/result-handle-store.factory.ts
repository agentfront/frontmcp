import { createStorage, MemoryStorageAdapter, type StorageConfig } from '@frontmcp/utils';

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
  // The backend `auto` picked, or a fallback took: only memory holds no more than its maxEntries
  const onMemory = storage.root instanceof MemoryStorageAdapter;
  return new ResultHandleStore(storage.namespace(options.namespace), options.ttlSeconds, {
    slidingTtl,
    maxLifetimeSeconds,
    maxStoredBytes,
    maxStoredAnswers: onMemory && memoryEntries ? memoryEntries : options.maxStoredAnswers,
  });
}
