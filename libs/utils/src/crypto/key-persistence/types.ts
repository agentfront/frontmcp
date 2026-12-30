/**
 * Types for unified key persistence.
 *
 * Supports both symmetric secrets and asymmetric key pairs
 * with a unified storage interface.
 *
 * @module @frontmcp/utils/key-persistence
 */

import type { StorageAdapter } from '../../storage/types';

/**
 * Base interface for all key data types.
 */
export interface BaseKeyData {
  /** Unique key identifier */
  kid: string;
  /** Creation timestamp (ms since epoch) */
  createdAt: number;
  /** Schema version for migrations */
  version: number;
}

/**
 * Symmetric secret key data.
 * Used for encryption, HMAC, and other symmetric operations.
 */
export interface SecretKeyData extends BaseKeyData {
  type: 'secret';
  /** Base64url-encoded secret bytes */
  secret: string;
  /** Number of bytes in the secret */
  bytes: number;
}

/**
 * Asymmetric key pair data (RSA or EC).
 * Used for JWT signing and verification.
 */
export interface AsymmetricKeyData extends BaseKeyData {
  type: 'asymmetric';
  /** Algorithm identifier (RS256, RS384, RS512, ES256, ES384, ES512) */
  alg: 'RS256' | 'RS384' | 'RS512' | 'ES256' | 'ES384' | 'ES512';
  /** Private key in JWK format */
  privateKey: JsonWebKey;
  /** Public JWKS for verification (contains keys array) */
  publicJwk: { keys: JsonWebKey[] };
}

/**
 * Union of all key types.
 */
export type AnyKeyData = SecretKeyData | AsymmetricKeyData;

/**
 * Options for KeyPersistence constructor.
 */
export interface KeyPersistenceOptions {
  /**
   * Storage adapter for key data.
   * Can be MemoryStorageAdapter, FileSystemStorageAdapter, or any StorageAdapter.
   */
  storage: StorageAdapter;

  /**
   * Whether to throw an error on invalid key data.
   * If false, invalid data is silently ignored (returns null).
   * @default false
   */
  throwOnInvalid?: boolean;

  /**
   * Enable in-memory caching for faster reads.
   * @default true
   */
  enableCache?: boolean;

  /**
   * Refuse a `storage` that writes key material as clear text into browser storage (a `LocalStorageAdapter` or
   * `IndexedDBStorageAdapter` without an `encryptionKey`) with `PlaintextKeyStorageError`. Without it, such a storage is used and a warning is logged once.
   * @default false
   */
  requireEncryptedStorage?: boolean;
}

/**
 * Options for creating a KeyPersistence instance.
 */
export interface CreateKeyPersistenceOptions {
  /**
   * Storage type.
   * - 'auto': Auto-detect based on environment (filesystem in Node.js, indexeddb in browser)
   * - 'memory': Always use memory (keys lost on restart)
   * - 'filesystem': Always use filesystem (Node.js only)
   * - 'indexeddb': Use IndexedDB (browser only, persistent)
   * - 'localstorage': Use localStorage (browser only, persistent, ~5MB limit)
   * @default 'auto'
   */
  type?: 'auto' | 'memory' | 'filesystem' | 'indexeddb' | 'localstorage';

  /**
   * Base directory for filesystem storage.
   * Only used when type is 'filesystem' or 'auto' in Node.js.
   * @default '.frontmcp/keys'
   */
  baseDir?: string;

  /**
   * Whether to throw on invalid key data.
   * @default false
   */
  throwOnInvalid?: boolean;

  /**
   * Enable in-memory caching.
   * @default true
   */
  enableCache?: boolean;

  /**
   * Keep no key material as clear text in browser storage: IndexedDB records are encrypted at rest, with `encryptionKey`
   * or else with a non-extractable WebCrypto key created once and kept in IndexedDB. The clear-text records are
   * encrypted once and deleted, so load every open tab again after the first start with it. Without it and without
   * `encryptionKey`, IndexedDB records stay clear text and a warning is logged once. 2.0 always encrypts them.
   * @default false
   */
  requireEncryptedStorage?: boolean;

  /**
   * Optional 32-byte AES-256-GCM key for encrypting key records at rest in browser storage, kept outside it.
   * Used when type is 'indexeddb', 'localstorage' or 'auto' in a browser.
   *
   * IndexedDB: where the records are encrypted and no key is given, WebCrypto is required: without it, 'indexeddb'
   * throws `IndexedDBKeyRequiredError`, and 'auto' falls back to localStorage. A record the key doesn't read reads as
   * missing, and writing it throws `UnreadableKeyRecordError`.
   *
   * localStorage: if not provided, the values are encrypted with a non-extractable WebCrypto key created once and kept in
   * IndexedDB, so a reader of localStorage alone cannot decrypt them. Where IndexedDB or WebCrypto is unavailable
   * it is required: 'localstorage' throws `LocalStorageKeyRequiredError`, and 'auto' keeps the keys in memory.
   * Records written under the key 1.12 and earlier derived from localStorage are copied to the key in use, and left
   * as they are for seven days, for tabs still running 1.12. Once the records use the IndexedDB key, a session that
   * can't load it throws `LocalStorageKeyUnavailableError` (retry later), and one that finds it gone throws
   * `LocalStorageKeyLostError` (for 'auto' too), rather than read them with another key or create a new one; a
   * record no key of the session reads reads as missing, and writing it throws `UnreadableKeyRecordError`.
   */
  encryptionKey?: Uint8Array;
}

/**
 * Options for creating a secret key.
 */
export interface CreateSecretOptions {
  /**
   * Number of bytes to generate.
   * @default 32 (256 bits)
   */
  bytes?: number;
}

/**
 * Options for creating an asymmetric key.
 */
export interface CreateAsymmetricOptions {
  /**
   * Algorithm to use.
   * @default 'RS256'
   */
  alg?: AsymmetricKeyData['alg'];
}
