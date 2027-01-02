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
  EarlierValuesPolicy,
  randomBytes,
  StorageNotSupportedError,
  type EarlierValues,
  type SetOptions,
  type StorageAdapter,
} from '@frontmcp/utils';

import { noopAuthLogger, type AuthLogger } from '../common/auth-logger.interface';
import { type SecureStoreBackend } from './secure-store';
import { VaultEncryption, type EncryptedData } from './vault-encryption';

/** Default key prefix for all secure-store keys. */
const DEFAULT_KEY_PREFIX = 'mcp:secret:';

/** The mark of a record whose key is derived from the place it is stored in. */
const BOUND_RECORD_VERSION = 2;

/** Internal: the encrypted record stored per secret. */
interface EncryptedSecretRecord {
  /** 2 when the record opens under its storage key only; absent on a record written before 2.0.0. */
  v?: typeof BOUND_RECORD_VERSION;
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
   * deleted there since. It is never deleted, and written only to bind it to its name (`earlierValues`).
   */
  earlierKeyPrefix?: string;
  /**
   * What to do with a secret that a version before 2.0.0 wrote, which is not bound to its name: `'refuse'` reads it as
   * missing, `'rewrite'` opens it and stores it again bound to its name, when it is read. Set `'rewrite'` for the time
   * after an upgrade only.
   * @default 'refuse'
   */
  earlierValues?: EarlierValues;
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
 * The AES key of a value is derived from the namespace, the storage key and the pepper, so a value opens only under the
 * namespace and the name it was set under.
 */
export class EncryptedStorageSecureStoreBackend implements SecureStoreBackend {
  private readonly storage: StorageAdapter;
  private readonly encryption: VaultEncryption;
  private readonly keyPrefix: string;
  private readonly earlierKeyPrefix: string | undefined;
  private readonly logger: AuthLogger;
  /** Opens the records of earlier versions, whose key is derived from the namespace alone. */
  private readonly earlierEncryption: VaultEncryption;
  private readonly earlierValues: EarlierValuesPolicy;

  constructor(options: EncryptedStorageSecureStoreBackendOptions) {
    this.storage = options.storage;
    this.keyPrefix = options.keyPrefix ?? DEFAULT_KEY_PREFIX;
    this.earlierKeyPrefix = options.earlierKeyPrefix;
    this.logger = options.logger ?? noopAuthLogger;
    const pepper = options.pepper?.trim() ? options.pepper : base64urlEncode(randomBytes(32));
    this.encryption = new VaultEncryption({ pepper, hkdfInfo: 'frontmcp-secure-store-v2' });
    this.earlierEncryption = new VaultEncryption({ pepper, hkdfInfo: 'frontmcp-secure-store-v1' });
    this.earlierValues = new EarlierValuesPolicy(
      'SecureStore',
      'secureStore.encryption.earlierValues',
      options.earlierValues,
      this.logger,
    );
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

  /** The AES-256 key of the one value of `namespace` that is stored under `storageKey`. */
  private deriveKey(namespace: string, storageKey: string): Promise<Uint8Array> {
    return this.encryption.deriveKey({ jti: JSON.stringify([namespace, storageKey]), sub: '', iat: 0 });
  }

  private async seal(namespace: string, storageKey: string, value: string): Promise<string> {
    const enc = await this.encryption.encrypt(value, await this.deriveKey(namespace, storageKey));
    const record: EncryptedSecretRecord = { v: BOUND_RECORD_VERSION, enc };
    return JSON.stringify(record);
  }

  /** The value of a record read from `storageKey`; null for one of an earlier version while those are refused. */
  private async open(namespace: string, storageKey: string, raw: string): Promise<string | null> {
    const record = JSON.parse(raw) as EncryptedSecretRecord;
    if (record.v === BOUND_RECORD_VERSION) {
      return this.encryption.decrypt(record.enc, await this.deriveKey(namespace, storageKey));
    }
    if (!this.earlierValues.rewrites) {
      this.earlierValues.warnOfRefusal();
      return null;
    }
    const key = await this.earlierEncryption.deriveKey({ jti: namespace, vaultKey: namespace, sub: namespace, iat: 0 });
    const value = await this.earlierEncryption.decrypt(record.enc, key);
    const bound = await this.seal(namespace, storageKey, value);
    await this.earlierValues.rewrite(this.storage, storageKey, raw, bound);
    return value;
  }

  private setOpts(ttlMs?: number): SetOptions | undefined {
    return ttlMs && ttlMs > 0 ? { ttlSeconds: Math.ceil(ttlMs / 1000) } : undefined;
  }

  // ============================================
  // SecureStoreBackend
  // ============================================

  async get(namespace: string, key: string): Promise<string | null> {
    const record = await this.readRecord(namespace, key);
    if (!record) return null;
    try {
      return await this.open(namespace, record.storageKey, record.raw);
    } catch (err) {
      // Wrong key (different pepper) or corrupted/tampered data — fail closed.
      this.logger.warn(`SecureStore: failed to read secret "${key}": ${errMsg(err)}`);
      return null;
    }
  }

  async set(namespace: string, key: string, value: string, ttlMs?: number): Promise<void> {
    const dataKey = this.dataKey(namespace, key);
    const opts = this.setOpts(ttlMs);
    await this.storage.set(dataKey, await this.seal(namespace, dataKey, value), opts);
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

  /** The stored record of `key`, and the storage key it was read from. */
  private async readRecord(namespace: string, key: string): Promise<{ storageKey: string; raw: string } | null> {
    const dataKey = this.dataKey(namespace, key);
    const current = async () => {
      const raw = await this.storage.get(dataKey);
      return raw === null ? null : { storageKey: dataKey, raw };
    };
    const record = await current();
    if (record || this.earlierKeyPrefix === undefined) return record;
    const earlier = await this.readEarlier(namespace, key);
    if (earlier !== null) {
      return { storageKey: this.dataKey(namespace, key, this.earlierKeyPrefix), raw: earlier };
    }
    // A value set since the first read left the earlier one behind
    return current();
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
