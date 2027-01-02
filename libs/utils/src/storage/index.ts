/**
 * @frontmcp/utils - Storage Module
 *
 * Unified storage abstraction with pluggable backends.
 * Supports Memory (dev), Redis (prod), and Upstash (edge + pub/sub).
 */

// Core types
export type {
  StorageAdapter,
  NamespacedStorage,
  RootStorage,
  SetOptions,
  SetMemberOptions,
  CompareAndSetOptions,
  SetEntry,
  MessageHandler,
  Unsubscribe,
  MemoryAdapterOptions,
  RedisAdapterOptions,
  RedisHostConnectionConfig,
  RedisUrlConnectionConfig,
  RedisUrlFillInConfig,
  RedisClusterConnectionConfig,
  UpstashAdapterOptions,
  SqliteAdapterOptions,
  CloudflareKvNamespace,
  CloudflareKvAdapterOptions,
  CloudflareD1Database,
  CloudflareD1PreparedStatement,
  CloudflareD1RunResult,
  CloudflareD1AdapterOptions,
  CloudflareDurableObjectNamespace,
  CloudflareDurableObjectAdapterOptions,
  StorageType,
  StorageConfig,
} from './types';

// Factory
export { acknowledgeMemoryStorage, createStorage, createMemoryStorage, getDetectedStorageType } from './factory';

// Change feed
export { createChangeFeed, DEFAULT_CHANGE_FEED_COALESCE_MS, DEFAULT_CHANGE_FEED_POLL_INTERVAL_MS } from './change-feed';
export type { ChangeFeed, ChangeFeedKind, ChangeFeedOptions, PublishOptions } from './change-feed';

// Redis client helpers
export { attachRedisErrorListener, DEFAULT_REDIS_ERROR_LOG_INTERVAL_MS } from './redis-error-listener';
export type { RedisErrorListenerOptions, ErrorEmitterClient } from './redis-error-listener';

export { mergeRedisUrlFields, describeRedisUrlConflicts } from './redis-url';
export type { RedisUrlConnection, RedisUrlMerge, RedisUrlSiblingFields } from './redis-url';

// The Redis connection factory: single node, Redis Cluster, or a client you made (#1503)
export {
  createRedisConnection,
  isRedisConnection,
  redisConnectionOf,
  redisAdapterOptionsOf,
  hasRedisClusterNodes,
  adoptRedisClient,
  wantsRedisCluster,
  detectRedisClientKind,
  isRedisClientInput,
  missingRedisClientMethods,
  redisClientProblem,
  REQUIRED_REDIS_CLIENT_METHODS,
  UNSUPPORTED_REDIS_CLIENT_MESSAGE,
  borrowRedisClient,
  isBorrowedRedisClient,
  NodeRedisClientAdapter,
  isRedisClusterClient,
  redisMasterNodes,
  scanRedisKeys,
  publishRedisMessage,
  countRedisSubscribers,
  deleteRedisKeys,
  getRedisKeys,
} from './redis-client';
export type {
  CreateRedisConnectionOptions,
  FrontMcpRedisClient,
  FrontMcpRedisPipeline,
  RedisArgument,
  RedisClientInput,
  RedisClientKind,
  RedisClusterConfig,
  RedisClusterNode,
  RedisClusterOption,
  RedisConnection,
  RedisConnectionConfig,
  RedisConnectionSettings,
  RedisEventListener,
  RedisMessageListener,
  RedisPipelineResult,
  NodeRedisClientAdapterOptions,
  NodeRedisLike,
  RedisScanClient,
} from './redis-client';

// Namespace utilities
export {
  NamespacedStorageImpl,
  createRootStorage,
  createNamespacedStorage,
  buildPrefix,
  NAMESPACE_SEPARATOR,
} from './namespace';

// Error classes
export {
  StorageError,
  StorageConnectionError,
  StorageOperationError,
  StorageNotSupportedError,
  StorageConfigError,
  StorageTTLError,
  StoragePatternError,
  StorageNotConnectedError,
  EncryptedStorageError,
  VercelKvRemovedError,
  vercelKvRemovedMessage,
} from './errors';

// TypedStorage
export { TypedStorage } from './typed-storage';
export type { TypedStorageOptions, TypedSetOptions, TypedSetEntry } from './typed-storage.types';

// Encrypted values that an earlier version wrote
export { DEFAULT_EARLIER_VALUES, EarlierValuesPolicy } from './earlier-values';
export type { EarlierValues, EarlierValuesLogger, RewritableStorage } from './earlier-values';

// EncryptedTypedStorage
export { EncryptedTypedStorage } from './encrypted-typed-storage';
export type {
  EncryptedTypedStorageOptions,
  EncryptedSetOptions,
  EncryptedSetEntry,
  EncryptionKey,
  StoredEncryptedBlob,
  ClientKeyBinding,
} from './encrypted-typed-storage.types';

// Adapters (for direct instantiation if needed)
export {
  BaseStorageAdapter,
  MemoryStorageAdapter,
  RedisStorageAdapter,
  UpstashStorageAdapter,
  createUpstashClient,
  FileSystemStorageAdapter,
  LocalStorageAdapter,
  IndexedDBStorageAdapter,
  CloudflareKvStorageAdapter,
  CloudflareD1StorageAdapter,
  CloudflareDurableObjectStorageAdapter,
  DEFAULT_DURABLE_OBJECT_STORE_NAME,
  DURABLE_OBJECT_STORE_OPERATIONS,
  DurableObjectStorageAdapter,
  DurableObjectStoreCallError,
  serveDurableObjectStorageCall,
  DEFAULT_D1_BINDING,
  DEFAULT_DURABLE_OBJECT_STORE_BINDING,
  DEFAULT_KV_BINDING,
  setWorkerBindings,
  workerBinding,
} from './adapters';
export type {
  DurableObjectKeyValueStorage,
  UpstashConnection,
  FileSystemAdapterOptions,
  LocalStorageAdapterOptions,
  IndexedDBAdapterOptions,
} from './adapters';

// Utilities (for advanced use)
export {
  createGlobMatcher,
  globToRegex,
  matchesPattern,
  validatePattern,
  assertValidPattern,
  escapeGlob,
} from './utils/pattern';
export {
  MAX_TTL_SECONDS,
  validateTTL,
  validateOptionalTTL,
  ttlToExpiresAt,
  expiresAtToTTL,
  isExpired,
  normalizeTTL,
} from './utils/ttl';
export { parseStoredSet, serializeStoredSet, storedSetTtlMs } from './utils/stored-set';
