/**
 * Storage Adapters
 *
 * Export all storage adapter implementations.
 */

export { BaseStorageAdapter } from './base';
export { MemoryStorageAdapter } from './memory';
export { RedisStorageAdapter, createRedisClient } from './redis';
export type { CreateRedisClientOptions } from './redis';
export { UpstashStorageAdapter, createUpstashClient, type UpstashConnection } from './upstash';
export { CloudflareKvStorageAdapter } from './cloudflare-kv';
export { CloudflareD1StorageAdapter } from './cloudflare-d1';
export {
  CloudflareDurableObjectStorageAdapter,
  DEFAULT_DURABLE_OBJECT_STORE_NAME,
  DURABLE_OBJECT_STORE_OPERATIONS,
  DurableObjectStorageAdapter,
  DurableObjectStoreCallError,
  serveDurableObjectStorageCall,
} from './cloudflare-durable-object';
export type { DurableObjectKeyValueStorage } from './cloudflare-durable-object';
export {
  DEFAULT_D1_BINDING,
  DEFAULT_DURABLE_OBJECT_STORE_BINDING,
  DEFAULT_KV_BINDING,
  setWorkerBindings,
  workerBinding,
} from './cloudflare-bindings';
export { FileSystemStorageAdapter } from './filesystem';
export type { FileSystemAdapterOptions } from './filesystem';
export { LocalStorageAdapter } from './localstorage';
export type { LocalStorageAdapterOptions } from './localstorage';
export { IndexedDBStorageAdapter } from './indexeddb';
export type { IndexedDBAdapterOptions } from './indexeddb';
