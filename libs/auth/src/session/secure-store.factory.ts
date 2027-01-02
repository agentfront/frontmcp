/**
 * Secure-store backend factory (#470).
 *
 * Builds a {@link SecureStoreBackend} from an `auth.secureStore`
 * {@link SecureStoreConfig}, mirroring {@link createTokenStorageAdapter}'s
 * selection pattern:
 *
 * - `'memory'` / object-without-backing → in-memory `StorageAdapter` wrapped in
 *   the AES-256-GCM-encrypted {@link EncryptedStorageSecureStoreBackend}.
 * - `{ sqlite }` / `{ redis }` → persistent `StorageAdapter` (via
 *   {@link createTokenStorageAdapter}) wrapped in the same encrypted backend.
 * - `{ backend }` → the user-supplied custom backing is used AS-IS (e.g. an OS
 *   keychain). The framework bundles NO native dependency for this path.
 *
 * The dependency direction matches the CLAUDE.md storage-factory pattern: SQLite
 * is reached lazily through `createTokenStorageAdapter`, so `better-sqlite3` /
 * `ioredis` stay out of bundles that don't use them.
 */

import { MemoryStorageAdapter, type StorageAdapter } from '@frontmcp/utils';

import { type AuthLogger } from '../common/auth-logger.interface';
import { SecureStoreConfigError } from '../errors/auth-internal.errors';
import {
  type SecureStoreConfig,
  type SecureStoreEncryptionConfig,
  type TokenStorageConfig,
  type TokenStorageSqliteConfig,
} from '../options/interfaces';
import { secureStoreConfigSchema } from '../options/shared.schemas';
import { type SecureStoreBackend, type SecureStoreScope } from './secure-store';
import {
  EncryptedStorageSecureStoreBackend,
  type EncryptedStorageSecureStoreBackendOptions,
} from './secure-store-backends';
import { createTokenStorageAdapter } from './token-storage.factory';
import { type RedisConfig } from './transport-session.types';

/** The backing kind a {@link SecureStoreConfig} resolves to. */
export type SecureStoreBackendKind = 'memory' | 'sqlite' | 'redis' | 'custom';

/**
 * Resolved view of a {@link SecureStoreConfig}: the constructed backend, the
 * namespace scope, the default TTL, and the backing kind (for diagnostics).
 */
export interface ResolvedSecureStore {
  backend: SecureStoreBackend;
  scope: SecureStoreScope;
  ttlMs?: number;
  kind: SecureStoreBackendKind;
  /** Closes the storage the factory opened for the backing; absent for a custom backend or a passed `storage`. */
  close?: () => Promise<void>;
}

/**
 * Options for {@link createSecureStore}.
 */
export interface CreateSecureStoreOptions {
  /** The `auth.secureStore` config. `undefined` → in-memory default. */
  config: SecureStoreConfig | undefined;
  /**
   * Master pepper for the built-in encrypted backings. Used when the config
   * does not carry an explicit `encryption.pepper`. Typically the server
   * JWT/VAULT secret. A sqlite or redis backing needs one; the memory backing
   * without one uses a random pepper.
   */
  pepper?: string;
  /**
   * Optionally reuse an already-connected adapter for the built-in encrypted
   * backing instead of building one from the config. When provided, the
   * sqlite/redis selection is NOT used to build an adapter (it still informs the
   * reported `kind`). Ignored for the `{ backend }` (custom) path.
   */
  storage?: StorageAdapter;
  /** The prefixes of the built-in backings where the config sets no `keyPrefix`. */
  defaultKeys?: Pick<EncryptedStorageSecureStoreBackendOptions, 'keyPrefix' | 'earlierKeyPrefix'>;
  /** Scoped logger. */
  logger?: AuthLogger;
}

/** Narrow a {@link SecureStoreConfig} to its custom-backend variant. */
function isCustomBackendConfig(
  config: SecureStoreConfig | undefined,
): config is { backend: SecureStoreBackend } & { scope?: SecureStoreScope; ttlMs?: number } {
  return typeof config === 'object' && config !== null && 'backend' in config && !!config.backend;
}

/** Narrow a {@link SecureStoreConfig} to its SQLite variant. */
function isSqliteConfig(
  config: SecureStoreConfig | undefined,
): config is { sqlite: TokenStorageSqliteConfig } & { scope?: SecureStoreScope; ttlMs?: number } {
  return typeof config === 'object' && config !== null && 'sqlite' in config && !!config.sqlite;
}

/** Narrow a {@link SecureStoreConfig} to its Redis variant. */
function isRedisConfig(
  config: SecureStoreConfig | undefined,
): config is { redis: RedisConfig } & { scope?: SecureStoreScope; ttlMs?: number } {
  return typeof config === 'object' && config !== null && 'redis' in config && !!config.redis;
}

/** Read the namespace scope off a config (object forms only), defaulting to `user`. */
function readScope(config: SecureStoreConfig | undefined): SecureStoreScope {
  if (typeof config === 'object' && config !== null && 'scope' in config && config.scope) {
    return config.scope;
  }
  return 'user';
}

/** Read the default TTL off a config (object forms only). */
function readTtlMs(config: SecureStoreConfig | undefined): number | undefined {
  if (typeof config === 'object' && config !== null && 'ttlMs' in config) {
    return config.ttlMs;
  }
  return undefined;
}

/** The prefixes of the built-in backings: the config's `keyPrefix` alone, else the defaults. */
function keysOf({ config, defaultKeys }: CreateSecureStoreOptions): CreateSecureStoreOptions['defaultKeys'] {
  if (typeof config === 'object' && config !== null && config.keyPrefix) return { keyPrefix: config.keyPrefix };
  return defaultKeys;
}

/** Read a config's `encryption` block (object forms only). */
function readEncryption(config: SecureStoreConfig | undefined): SecureStoreEncryptionConfig {
  return typeof config === 'object' && config !== null && 'encryption' in config ? (config.encryption ?? {}) : {};
}

/**
 * Map a {@link SecureStoreConfig} onto a {@link TokenStorageConfig} so the
 * shared {@link createTokenStorageAdapter} can build the backing adapter for the
 * built-in encrypted backings.
 */
function toTokenStorageConfig(config: SecureStoreConfig | undefined): TokenStorageConfig {
  if (isSqliteConfig(config)) {
    return { sqlite: config.sqlite };
  }
  if (isRedisConfig(config)) {
    return { redis: config.redis };
  }
  return 'memory';
}

/** A config the schema refuses would keep the secrets in memory, or open a store that cannot hold them. */
function refuseUnusableConfig(config: SecureStoreConfig | undefined): void {
  if (config === undefined) return;
  const issue = secureStoreConfigSchema.safeParse(config).error?.issues[0];
  if (!issue) return;
  const where = issue.path.length > 0 ? `secureStore.${issue.path.map(String).join('.')}: ` : '';
  throw new SecureStoreConfigError(`${where}${issue.message}`);
}

/**
 * Create a {@link SecureStoreBackend} (plus resolved scope/ttl/kind) for the
 * given `auth.secureStore` config.
 */
export async function createSecureStore(options: CreateSecureStoreOptions): Promise<ResolvedSecureStore> {
  const { config, pepper, storage, logger } = options;
  refuseUnusableConfig(config);
  const scope = readScope(config);
  const ttlMs = readTtlMs(config);

  // Custom backing (e.g. OS keychain): use as-is, no adapter, no framework crypto.
  if (isCustomBackendConfig(config)) {
    return { backend: config.backend, scope, ttlMs, kind: 'custom' };
  }

  // Built-in encrypted backing over a StorageAdapter (memory / sqlite / redis).
  const kind: SecureStoreBackendKind = isSqliteConfig(config) ? 'sqlite' : isRedisConfig(config) ? 'redis' : 'memory';
  const effectivePepper = readEncryption(config).pepper ?? pepper;
  if (kind !== 'memory' && !effectivePepper?.trim()) {
    throw new SecureStoreConfigError(
      `the ${kind} backing encrypts the secrets with a pepper, and none was given. Set VAULT_SECRET or JWT_SECRET ` +
        '(or pass pepper to createSecureStore()), or set secureStore.encryption.pepper.',
    );
  }

  let adapter: StorageAdapter;
  if (storage) {
    adapter = storage;
  } else if (kind === 'memory') {
    adapter = new MemoryStorageAdapter();
    await adapter.connect();
  } else {
    adapter = await createTokenStorageAdapter(toTokenStorageConfig(config));
  }

  const backend = new EncryptedStorageSecureStoreBackend({
    storage: adapter,
    pepper: effectivePepper,
    earlierValues: readEncryption(config).earlierValues,
    ...keysOf(options),
    logger,
  });

  return { backend, scope, ttlMs, kind, ...(storage ? {} : { close: () => adapter.disconnect() }) };
}
