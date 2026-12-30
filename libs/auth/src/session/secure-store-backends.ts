/**
 * Built-in {@link SecureStoreBackend} implementations for the session-scoped
 * secure-secret store (#470).
 *
 * Both built-ins REUSE existing infra rather than re-implementing crypto:
 * - {@link EncryptedStorageSecureStoreBackend} wraps any `StorageAdapter`
 *   (memory / sqlite / redis — built via {@link createTokenStorageAdapter}) and
 *   encrypts every value at rest with the shared {@link VaultEncryption}
 *   primitive (AES-256-GCM, HKDF-SHA256). The in-memory backing is simply this
 *   backend over a `MemoryStorageAdapter`, so even the `'memory'` backing keeps
 *   secrets encrypted in the process heap (closing the in-memory side of #464).
 *
 * A backend keys solely on the `(namespace, key)` pair it is handed; the
 * accessor resolves `namespace` from the request scope before calling in.
 */

import {
  base64urlEncode,
  randomBytes,
  StorageNotSupportedError,
  type SetOptions,
  type StorageAdapter,
} from '@frontmcp/utils';

import { noopAuthLogger, type AuthLogger } from '../common/auth-logger.interface';
import { type SecureStoreBackend } from './secure-store';
import { VaultEncryption, type EncryptedData } from './vault-encryption';

/** Default key prefix for all secure-store keys. */
const DEFAULT_KEY_PREFIX = 'mcp:secret:';

/** Internal: the encrypted record stored per secret. */
interface EncryptedSecretRecord {
  /** AES-256-GCM envelope of the plaintext value. */
  enc: EncryptedData;
}

/**
 * Options for {@link EncryptedStorageSecureStoreBackend}.
 */
export interface EncryptedStorageSecureStoreBackendOptions {
  /** Connected storage adapter backing the store (memory / sqlite / redis). */
  storage: StorageAdapter;
  /**
   * Master pepper for key derivation: without it, the stored ciphertext cannot be decrypted. When omitted or
   * blank, a random pepper is generated for this instance, so another instance or a restart cannot read its
   * values; pass one (LocalPrimaryAuth passes the server JWT/VAULT secret) for a storage that outlives the process.
   */
  pepper?: string;
  /** Key prefix for all stored keys. @default 'mcp:secret:' */
  keyPrefix?: string;
  /**
   * A prefix earlier values are under: one is read while its key has none under `keyPrefix`, and was neither set nor
   * deleted there since. It is never written or deleted.
   */
  earlierKeyPrefix?: string;
  /** Scoped logger. @default noop */
  logger?: AuthLogger;
}

/**
 * `StorageAdapter`-backed secure-store backend with AES-256-GCM at-rest
 * encryption via {@link VaultEncryption}.
 *
 * Storage key layout (no PII; the namespace is an opaque hash/identity handed in
 * by the accessor):
 * - `secret:keys:<namespace>` → JSON array of key names (the key SET).
 * - `secret:data:<namespace>:<key>` → encrypted {@link EncryptedSecretRecord}.
 * - `secret:left:<namespace>:<key>` → the value under `earlierKeyPrefix` no longer counts.
 *
 * The per-namespace AES key is derived (and cached) from the namespace + pepper,
 * so a value written under one namespace cannot be decrypted under another.
 */
export class EncryptedStorageSecureStoreBackend implements SecureStoreBackend {
  private readonly storage: StorageAdapter;
  private readonly encryption: VaultEncryption;
  private readonly keyPrefix: string;
  private readonly earlierKeyPrefix: string | undefined;
  private readonly logger: AuthLogger;
  /** Cache of derived AES keys, keyed by namespace. */
  private readonly keyCache = new Map<string, Promise<Uint8Array>>();

  constructor(options: EncryptedStorageSecureStoreBackendOptions) {
    this.storage = options.storage;
    this.keyPrefix = options.keyPrefix ?? DEFAULT_KEY_PREFIX;
    this.earlierKeyPrefix = options.earlierKeyPrefix;
    this.logger = options.logger ?? noopAuthLogger;
    this.encryption = new VaultEncryption({
      pepper: options.pepper?.trim() ? options.pepper : base64urlEncode(randomBytes(32)),
      hkdfInfo: 'frontmcp-secure-store-v1',
    });
  }

  // ============================================
  // Storage-key helpers
  // ============================================

  /** `secret:keys:<namespace>` → JSON array of key names. */
  private keysKey(namespace: string, keyPrefix = this.keyPrefix): string {
    return `${keyPrefix}keys:${namespace}`;
  }

  /** `secret:data:<namespace>:<key>` → encrypted record. */
  private dataKey(namespace: string, key: string, keyPrefix = this.keyPrefix): string {
    return `${keyPrefix}data:${namespace}:${key}`;
  }

  /** `secret:left:<namespace>:<key>` → set once the earlier value of `key` no longer counts. */
  private leftKey(namespace: string, key: string): string {
    return `${this.keyPrefix}left:${namespace}:${key}`;
  }

  /**
   * Derive (and cache) the AES-256 key for a namespace. The namespace acts as
   * the HKDF salt material, so values are cryptographically isolated per scope.
   */
  private deriveKey(namespace: string): Promise<Uint8Array> {
    const cached = this.keyCache.get(namespace);
    if (cached) return cached;
    // Map the namespace onto VaultEncryption's claim slots: jti/vaultKey/sub all
    // carry the namespace, iat fixed at 0 so the derived key is stable for the
    // same (namespace, pepper) within and across processes.
    const promise = this.encryption.deriveKey({ jti: namespace, vaultKey: namespace, sub: namespace, iat: 0 });
    this.keyCache.set(namespace, promise);
    return promise;
  }

  private setOpts(ttlMs?: number): SetOptions | undefined {
    return ttlMs && ttlMs > 0 ? { ttlSeconds: Math.ceil(ttlMs / 1000) } : undefined;
  }

  // ============================================
  // SecureStoreBackend
  // ============================================

  async get(namespace: string, key: string): Promise<string | null> {
    const raw = await this.readRecord(namespace, key);
    if (!raw) return null;
    try {
      const record = JSON.parse(raw) as EncryptedSecretRecord;
      const aesKey = await this.deriveKey(namespace);
      return await this.encryption.decrypt(record.enc, aesKey);
    } catch (err) {
      // Wrong key (different pepper) or corrupted/tampered data — fail closed.
      this.logger.warn(`SecureStore: failed to read secret "${key}": ${errMsg(err)}`);
      return null;
    }
  }

  async set(namespace: string, key: string, value: string, ttlMs?: number): Promise<void> {
    const aesKey = await this.deriveKey(namespace);
    const enc = await this.encryption.encrypt(value, aesKey);
    const record: EncryptedSecretRecord = { enc };
    const opts = this.setOpts(ttlMs);
    await this.storage.set(this.dataKey(namespace, key), JSON.stringify(record), opts);
    await this.addKeyToSet(namespace, key, opts);
    await this.leaveEarlier(namespace, key);
  }

  async delete(namespace: string, key: string): Promise<boolean> {
    const leftEarlier = await this.leaveEarlier(namespace, key);
    const existed = await this.storage.delete(this.dataKey(namespace, key));
    const keys = await this.readKeySet(namespace);
    const next = keys.filter((k) => k !== key);
    if (next.length !== keys.length) {
      await this.writeKeySet(namespace, next);
    }
    return existed || leftEarlier;
  }

  async list(namespace: string): Promise<string[]> {
    const earlierKeys = await this.listEarlier(namespace);
    return [...new Set([...(await this.readKeySet(namespace)), ...earlierKeys])];
  }

  // ============================================
  // Values under the earlier prefix
  // ============================================

  private async readRecord(namespace: string, key: string): Promise<string | null> {
    const dataKey = this.dataKey(namespace, key);
    const raw = await this.storage.get(dataKey);
    if (raw !== null || this.earlierKeyPrefix === undefined) return raw;
    // A value set since the first read left the earlier one behind
    return (await this.readEarlier(namespace, key)) ?? (await this.storage.get(dataKey));
  }

  private async listEarlier(namespace: string): Promise<string[]> {
    if (this.earlierKeyPrefix === undefined) return [];
    const keys: string[] = [];
    for (const key of await this.readKeySet(namespace, this.earlierKeyPrefix)) {
      if ((await this.readEarlier(namespace, key)) !== null) keys.push(key);
    }
    return keys;
  }

  /** The earlier value of `key` while it counts; null when there is none, or `key` was set or deleted since. */
  private async readEarlier(namespace: string, key: string): Promise<string | null> {
    if (this.earlierKeyPrefix === undefined) return null;
    const raw = await this.storage.get(this.dataKey(namespace, key, this.earlierKeyPrefix));
    if (raw === null || (await this.storage.exists(this.leftKey(namespace, key)))) return null;
    return raw;
  }

  /** Mark the earlier value of `key` as left, for as long as it can live; whether it counted until now. */
  private async leaveEarlier(namespace: string, key: string): Promise<boolean> {
    if ((await this.readEarlier(namespace, key)) === null) return false;
    const ttlSeconds = await this.earlierTtl(namespace, key);
    // The mark must not expire before the value, whose TTL is told in whole seconds
    const options = ttlSeconds === undefined ? undefined : { ttlSeconds: ttlSeconds + 2 };
    await this.storage.set(this.leftKey(namespace, key), '1', options);
    return true;
  }

  /** The seconds the earlier value of `key` has left; undefined when it has no TTL, or the storage cannot tell. */
  private async earlierTtl(namespace: string, key: string): Promise<number | undefined> {
    try {
      const ttlSeconds = await this.storage.ttl(this.dataKey(namespace, key, this.earlierKeyPrefix));
      return ttlSeconds === -1 ? undefined : (ttlSeconds ?? 0);
    } catch (error) {
      if (error instanceof StorageNotSupportedError) return undefined;
      throw error;
    }
  }

  // ============================================
  // Key-set helpers (the namespace's key SET)
  // ============================================

  private async readKeySet(namespace: string, keyPrefix = this.keyPrefix): Promise<string[]> {
    const raw = await this.storage.get(this.keysKey(namespace, keyPrefix));
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : [];
    } catch {
      return [];
    }
  }

  private async writeKeySet(namespace: string, keys: string[], opts?: SetOptions): Promise<void> {
    const unique = [...new Set(keys)];
    await this.storage.set(this.keysKey(namespace), JSON.stringify(unique), opts);
  }

  private async addKeyToSet(namespace: string, key: string, opts?: SetOptions): Promise<void> {
    const keys = await this.readKeySet(namespace);
    if (!keys.includes(key)) {
      keys.push(key);
      await this.writeKeySet(namespace, keys, opts);
    }
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
