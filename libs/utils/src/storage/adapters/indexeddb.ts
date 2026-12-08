/**
 * IndexedDB Storage Adapter
 *
 * Browser-compatible storage using the IndexedDB API.
 * Persistent, supports larger data than localStorage (~50MB+ per origin).
 *
 * Values are AES-256-GCM encrypted at rest when an encryption key is given; without one they are stored as clear
 * text that any script on the page's origin can read.
 */

import type { SetOptions } from '../types';
import { matchesPattern } from '../utils/pattern';
import { assertAtRestKey, openSealedValue, sealValue, type AtRestKey, type SealedValue } from '../utils/sealed-value';
import { BaseStorageAdapter } from './base';

/**
 * Options for the IndexedDB adapter.
 */
export interface IndexedDBAdapterOptions {
  /**
   * Database name.
   * @default 'frontmcp'
   */
  dbName?: string;

  /**
   * Object store name.
   * @default 'kv'
   */
  storeName?: string;

  /**
   * Key prefix for namespacing.
   * @default 'frontmcp:'
   */
  prefix?: string;

  /**
   * AES-256-GCM key for values at rest: 32 bytes, or a WebCrypto AES-GCM key, such as a non-extractable one. With
   * it, every value is encrypted, and a record stored without encryption reads as missing.
   */
  encryptionKey?: AtRestKey;

  /**
   * Authenticate each record's storage key as AES-GCM additional data, so a record copied under another key does
   * not decrypt.
   * @default false
   */
  bindRecordKey?: boolean;
}

/**
 * Internal entry structure for IndexedDB with TTL support.
 */
interface StoredEntry {
  /** Prefixed key (used as the IDB primary key). */
  k: string;
  /** Value, empty when encrypted. */
  v: string;
  /** Expiration timestamp (ms since epoch), undefined = no TTL. */
  e?: number;
  /** Present when the value is encrypted at rest. */
  _enc?: SealedValue;
}

/**
 * Browser IndexedDB-based storage adapter.
 *
 * Features:
 * - Persistent across page reloads and browser restarts
 * - Asynchronous API matching StorageAdapter contract
 * - TTL support via stored expiration timestamps
 * - Larger storage limit than localStorage (~50MB+)
 * - AES-256-GCM at rest with `encryptionKey`; `writesPlaintext` is true without one
 *
 * Limitations:
 * - No pub/sub support
 * - Browser-only (requires globalThis.indexedDB)
 * - Pattern matching uses simple iteration over all keys
 */
export class IndexedDBStorageAdapter extends BaseStorageAdapter {
  protected readonly backendName = 'indexeddb';
  private readonly dbName: string;
  private readonly storeName: string;
  private readonly prefix: string;
  private readonly encryptionKey: AtRestKey | undefined;
  private readonly bindRecordKey: boolean;
  private db: IDBDatabase | null = null;

  constructor(options?: IndexedDBAdapterOptions) {
    super();
    this.dbName = options?.dbName ?? 'frontmcp';
    this.storeName = options?.storeName ?? 'kv';
    this.prefix = options?.prefix ?? 'frontmcp:';
    assertAtRestKey(options?.encryptionKey);
    this.encryptionKey = options?.encryptionKey;
    this.bindRecordKey = options?.bindRecordKey ?? false;
  }

  /** True without an `encryptionKey`: values are written to IndexedDB as clear text. */
  get writesPlaintext(): boolean {
    return this.encryptionKey === undefined;
  }

  private assertAvailable(): void {
    if (typeof indexedDB === 'undefined') {
      throw new Error('IndexedDB is not available in this environment');
    }
  }

  private key(k: string): string {
    return `${this.prefix}${k}`;
  }

  private stripPrefix(fullKey: string): string {
    return fullKey.slice(this.prefix.length);
  }

  // ============================================
  // Connection Lifecycle
  // ============================================

  async connect(): Promise<void> {
    this.assertAvailable();
    if (this.db) {
      this.connected = true;
      return;
    }

    this.db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.dbName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, { keyPath: 'k' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    this.connected = true;
  }

  async disconnect(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.connected = false;
  }

  async ping(): Promise<boolean> {
    return this.db !== null && this.connected;
  }

  // ============================================
  // Internal Helpers
  // ============================================

  private getStore(mode: IDBTransactionMode): IDBObjectStore {
    if (!this.db) {
      throw new Error('IndexedDB adapter is not connected. Call connect() first.');
    }
    const tx = this.db.transaction(this.storeName, mode);
    return tx.objectStore(this.storeName);
  }

  private idbRequest<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  private idbTransaction(store: IDBObjectStore): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const tx = store.transaction;
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // ============================================
  // Core Operations
  // ============================================

  /** The unexpired entry stored under `key`, read or not by this adapter's key. */
  private async readEntry(key: string): Promise<StoredEntry | undefined> {
    this.ensureConnected();

    const store = this.getStore('readonly');
    const entry = await this.idbRequest<StoredEntry | undefined>(store.get(this.key(key)));

    if (!entry) return undefined;

    if (entry.e && entry.e < Date.now()) {
      // Expired — fire-and-forget cleanup; failures are safe to ignore since
      // the entry is logically gone and will be cleaned up on next write.
      const writeStore = this.getStore('readwrite');
      writeStore.delete(this.key(key));
      return undefined;
    }

    return entry;
  }

  /** Whether a record is stored under `key`, whether or not this adapter's key reads it. */
  protected async holdsRecord(key: string): Promise<boolean> {
    return (await this.readEntry(key)) !== undefined;
  }

  async get(key: string): Promise<string | null> {
    const entry = await this.readEntry(key);
    if (!entry) return null;
    if (!entry._enc) return this.encryptionKey ? null : entry.v;
    if (!this.encryptionKey) return null;
    try {
      return await openSealedValue(this.encryptionKey, entry._enc, this.additionalDataFor(key));
    } catch {
      return null;
    }
  }

  /** The record's full storage key, authenticated with it when `bindRecordKey` is set. */
  private additionalDataFor(key: string): Uint8Array | undefined {
    return this.bindRecordKey ? new TextEncoder().encode(this.key(key)) : undefined;
  }

  protected async doSet(key: string, value: string, options?: SetOptions): Promise<void> {
    if (options?.ifNotExists) {
      const existing = await this.get(key);
      if (existing !== null) return;
    }
    if (options?.ifExists) {
      const existing = await this.get(key);
      if (existing === null) return;
    }

    const entry = await this.entryFor(key, value, options);
    await this.idbRequest(this.getStore('readwrite').put(entry));
  }

  /** Write `value` under `key` only while no record is stored there, in one step: whether it was written. */
  protected async addIfAbsent(key: string, value: string): Promise<boolean> {
    const entry = await this.entryFor(key, value);
    try {
      await this.idbRequest(this.getStore('readwrite').add(entry));
      return true;
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name === 'ConstraintError') return false;
      throw error;
    }
  }

  private async entryFor(key: string, value: string, options?: SetOptions): Promise<StoredEntry> {
    const entry: StoredEntry = this.encryptionKey
      ? { k: this.key(key), v: '', _enc: await sealValue(this.encryptionKey, value, this.additionalDataFor(key)) }
      : { k: this.key(key), v: value };
    if (options?.ttlSeconds) {
      entry.e = Date.now() + options.ttlSeconds * 1000;
    }
    return entry;
  }

  async delete(key: string): Promise<boolean> {
    if (!(await this.holdsRecord(key))) return false;

    const store = this.getStore('readwrite');
    await this.idbRequest(store.delete(this.key(key)));
    return true;
  }

  async exists(key: string): Promise<boolean> {
    return (await this.get(key)) !== null;
  }

  // ============================================
  // TTL Operations
  // ============================================

  async expire(key: string, ttlSeconds: number): Promise<boolean> {
    this.ensureConnected();

    const value = await this.get(key);
    if (value === null) return false;
    await this.doSet(key, value, { ttlSeconds });
    return true;
  }

  async ttl(key: string): Promise<number | null> {
    this.ensureConnected();

    const store = this.getStore('readonly');
    const entry = await this.idbRequest<StoredEntry | undefined>(store.get(this.key(key)));

    if (!entry) return null;

    if (entry.e) {
      const remaining = Math.ceil((entry.e - Date.now()) / 1000);
      return remaining > 0 ? remaining : null;
    }

    return -1; // No TTL set
  }

  // ============================================
  // Key Enumeration
  // ============================================

  async keys(pattern?: string): Promise<string[]> {
    this.ensureConnected();

    const store = this.getStore('readonly');
    const allKeys = await this.idbRequest<IDBValidKey[]>(store.getAllKeys());
    const now = Date.now();
    const result: string[] = [];

    for (const fullKey of allKeys) {
      const keyStr = String(fullKey);
      if (!keyStr.startsWith(this.prefix)) continue;

      const key = this.stripPrefix(keyStr);
      if (pattern && pattern !== '*' && !this.matchPattern(key, pattern)) continue;

      // Check expiration
      const entry = await this.idbRequest<StoredEntry | undefined>(store.get(keyStr));
      if (entry && (!entry.e || entry.e >= now)) {
        result.push(key);
      }
    }

    return result;
  }

  // ============================================
  // Atomic Operations
  // ============================================

  async incr(key: string): Promise<number> {
    return this.incrBy(key, 1);
  }

  async decr(key: string): Promise<number> {
    return this.incrBy(key, -1);
  }

  /**
   * Increment by amount. NOT atomic — uses read-then-write which can race
   * under concurrent access (e.g., multiple browser tabs).
   */
  async incrBy(key: string, amount: number): Promise<number> {
    this.ensureConnected();

    const current = await this.get(key);
    const value = current !== null ? parseInt(current, 10) + amount : amount;
    if (Number.isNaN(value)) {
      throw new Error(`Value at "${key}" is not an integer`);
    }
    await this.doSet(key, String(value));
    return value;
  }

  // ============================================
  // Pattern Matching
  // ============================================

  private matchPattern(key: string, pattern: string): boolean {
    return matchesPattern(key, pattern);
  }
}
