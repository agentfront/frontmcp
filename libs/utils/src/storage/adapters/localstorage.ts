/**
 * LocalStorage Storage Adapter
 *
 * Browser-compatible storage using the Web Storage API (localStorage).
 * Persistent across page reloads but limited to ~5MB per origin.
 *
 * Supports optional AES-256-GCM at-rest encryption when an encryption key
 * is provided, preventing clear-text storage of sensitive values.
 */

import { base64urlDecode, base64urlEncode, decryptAesGcm, encryptAesGcm, randomBytes } from '../../crypto';
import type { MessageHandler, SetOptions, Unsubscribe } from '../types';
import { matchesPattern } from '../utils/pattern';
import { BaseStorageAdapter } from './base';

/**
 * Options for the LocalStorage adapter.
 */
export interface LocalStorageAdapterOptions {
  /**
   * Key prefix for namespacing.
   * @default 'frontmcp:'
   */
  prefix?: string;

  /**
   * Optional AES-256-GCM encryption key: 32 bytes, or a WebCrypto AES-GCM key, such as a non-extractable one kept
   * outside localStorage. When provided, all values are encrypted at rest in localStorage.
   */
  encryptionKey?: Uint8Array | CryptoKey;

  /**
   * Whether to allow plaintext storage when no encryption key is provided.
   * @default true
   */
  allowPlaintext?: boolean;

  /**
   * Authenticate each record's storage key as AES-GCM additional data, so a record copied under another key does
   * not decrypt. Records written without it don't read with it, and the other way round.
   * @default false
   */
  bindRecordKey?: boolean;
}

const AES_GCM_TAG_BYTES = 16;

/** The bytes in an `ArrayBuffer` of their own, as WebCrypto takes them. */
function toBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

function webCryptoGcmParams(iv: Uint8Array, additionalData: Uint8Array | undefined): AesGcmParams {
  return additionalData
    ? { name: 'AES-GCM', iv: toBuffer(iv), additionalData: toBuffer(additionalData) }
    : { name: 'AES-GCM', iv: toBuffer(iv) };
}

/**
 * Internal entry structure for localStorage with TTL support.
 */
interface StoredEntry {
  v: string;
  e?: number; // expiresAt timestamp
  /** Present when the value was encrypted at rest. */
  _enc?: {
    alg: 'A256GCM';
    iv: string; // base64url
    tag: string; // base64url
    data: string; // base64url ciphertext
  };
}

/**
 * Browser localStorage-based storage adapter.
 *
 * Features:
 * - Persistent across page reloads
 * - Synchronous underlying API (async interface for consistency)
 * - TTL support via stored expiration timestamps
 * - Size-limited (~5MB per origin)
 *
 * Limitations:
 * - No pub/sub support
 * - incr/decr/incrBy are non-atomic (read-then-write); do not assume atomicity under concurrent access
 * - String-only values (matches StorageAdapter contract)
 * - Pattern matching uses simple iteration
 */
export class LocalStorageAdapter extends BaseStorageAdapter {
  protected readonly backendName = 'localstorage';
  private readonly prefix: string;
  private readonly encryptionKey: Uint8Array | CryptoKey | undefined;
  private readonly allowPlaintext: boolean;
  private readonly bindRecordKey: boolean;
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();

  constructor(options?: LocalStorageAdapterOptions) {
    super();
    this.prefix = options?.prefix ?? 'frontmcp:';
    this.allowPlaintext = options?.allowPlaintext ?? true;
    this.bindRecordKey = options?.bindRecordKey ?? false;
    const encryptionKey = options?.encryptionKey;
    if (encryptionKey instanceof Uint8Array && encryptionKey.length !== 32) {
      throw new Error(`encryptionKey must be exactly 32 bytes, got ${encryptionKey.length}`);
    }
    this.encryptionKey = encryptionKey;
  }

  /** True without an `encryptionKey`: values are written to localStorage as clear text. */
  get writesPlaintext(): boolean {
    return this.encryptionKey === undefined && this.allowPlaintext;
  }

  private assertAvailable(): void {
    if (typeof localStorage === 'undefined') {
      throw new Error('localStorage is not available in this environment');
    }
  }

  private key(k: string): string {
    return `${this.prefix}${k}`;
  }

  private stripPrefix(fullKey: string): string {
    return fullKey.slice(this.prefix.length);
  }

  async connect(): Promise<void> {
    this.assertAvailable();
    const probeKey = this.key('__probe__');
    try {
      localStorage.setItem(probeKey, '1');
      const read = localStorage.getItem(probeKey);
      if (read !== '1') {
        throw new Error('localStorage probe: read-back mismatch');
      }
    } catch (err) {
      throw new Error(`localStorage is not writable: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      try {
        localStorage.removeItem(probeKey);
      } catch {
        /* best-effort */
      }
    }
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  async ping(): Promise<boolean> {
    const probeKey = this.key('__probe__');
    try {
      this.assertAvailable();
      localStorage.setItem(probeKey, '1');
      return localStorage.getItem(probeKey) === '1';
    } catch {
      return false;
    } finally {
      try {
        localStorage.removeItem(probeKey);
      } catch {
        /* best-effort */
      }
    }
  }

  async get(key: string): Promise<string | null> {
    const raw = localStorage.getItem(this.key(key));
    if (raw === null) return null;

    try {
      const entry: StoredEntry = JSON.parse(raw);
      if (entry.e && entry.e < Date.now()) {
        localStorage.removeItem(this.key(key));
        return null;
      }

      if (entry._enc) {
        if (!this.encryptionKey) return null;
        const iv = base64urlDecode(entry._enc.iv);
        const tag = base64urlDecode(entry._enc.tag);
        const ciphertext = base64urlDecode(entry._enc.data);
        return this.decoder.decode(
          await this.decrypt(this.encryptionKey, ciphertext, iv, tag, this.additionalDataFor(key)),
        );
      }

      // With an encryption key, a record without `_enc` is not trusted: anyone who can write localStorage wrote it.
      return this.encryptionKey ? null : entry.v;
    } catch {
      return null;
    }
  }

  override async set(key: string, value: string, options?: SetOptions): Promise<void> {
    if (options?.ifNotExists) {
      const existing = await this.get(key);
      if (existing !== null) return;
    }
    if (options?.ifExists) {
      const existing = await this.get(key);
      if (existing === null) return;
    }
    await this.doSet(key, value, options);
  }

  protected async doSet(key: string, value: string, options?: SetOptions): Promise<void> {
    const entry: StoredEntry = { v: '' };
    if (options?.ttlSeconds) {
      entry.e = Date.now() + options.ttlSeconds * 1000;
    }

    if (this.encryptionKey) {
      const iv = randomBytes(12);
      const plainBytes = this.encoder.encode(value);
      const { ciphertext, tag } = await this.encrypt(this.encryptionKey, plainBytes, iv, this.additionalDataFor(key));
      entry._enc = {
        alg: 'A256GCM',
        iv: base64urlEncode(iv),
        tag: base64urlEncode(tag),
        data: base64urlEncode(ciphertext),
      };
    } else {
      // Plaintext: only written when this.allowPlaintext is explicitly true and no encryptionKey is set.
      // When this.encryptionKey is provided, values are encrypted into entry._enc (AES-256-GCM) above.
      if (!this.allowPlaintext) {
        throw new Error('Plaintext storage is disabled. Provide an encryptionKey or set allowPlaintext: true.');
      }
      entry.v = value;
    }

    localStorage.setItem(this.key(key), JSON.stringify(entry));
  }

  /** The record's full storage key, authenticated with it when `bindRecordKey` is set. */
  private additionalDataFor(key: string): Uint8Array | undefined {
    return this.bindRecordKey ? this.encoder.encode(this.key(key)) : undefined;
  }

  private async encrypt(
    key: Uint8Array | CryptoKey,
    plainBytes: Uint8Array,
    iv: Uint8Array,
    additionalData: Uint8Array | undefined,
  ): Promise<{ ciphertext: Uint8Array; tag: Uint8Array }> {
    if (key instanceof Uint8Array) return encryptAesGcm(key, plainBytes, iv, additionalData);
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(webCryptoGcmParams(iv, additionalData), key, toBuffer(plainBytes)),
    );
    return { ciphertext: sealed.slice(0, -AES_GCM_TAG_BYTES), tag: sealed.slice(-AES_GCM_TAG_BYTES) };
  }

  private async decrypt(
    key: Uint8Array | CryptoKey,
    ciphertext: Uint8Array,
    iv: Uint8Array,
    tag: Uint8Array,
    additionalData: Uint8Array | undefined,
  ): Promise<Uint8Array> {
    if (key instanceof Uint8Array) return decryptAesGcm(key, ciphertext, iv, tag, additionalData);
    const sealed = new Uint8Array(ciphertext.length + tag.length);
    sealed.set(ciphertext);
    sealed.set(tag, ciphertext.length);
    return new Uint8Array(await crypto.subtle.decrypt(webCryptoGcmParams(iv, additionalData), key, sealed));
  }

  async delete(key: string): Promise<boolean> {
    const existed = (await this.get(key)) !== null;
    localStorage.removeItem(this.key(key));
    return existed;
  }

  async exists(key: string): Promise<boolean> {
    return (await this.get(key)) !== null;
  }

  override async mget(keys: string[]): Promise<(string | null)[]> {
    return Promise.all(keys.map((k) => this.get(k)));
  }

  override async mset(entries: { key: string; value: string; options?: SetOptions }[]): Promise<void> {
    for (const entry of entries) {
      await this.set(entry.key, entry.value, entry.options);
    }
  }

  override async mdelete(keys: string[]): Promise<number> {
    let count = 0;
    for (const key of keys) {
      if (await this.delete(key)) count++;
    }
    return count;
  }

  async expire(key: string, ttlSeconds: number): Promise<boolean> {
    const value = await this.get(key);
    if (value === null) return false;
    await this.set(key, value, { ttlSeconds });
    return true;
  }

  async ttl(key: string): Promise<number | null> {
    const raw = localStorage.getItem(this.key(key));
    if (raw === null) return null;

    try {
      const entry: StoredEntry = JSON.parse(raw);
      if (!entry.e) return -1;
      const remaining = Math.ceil((entry.e - Date.now()) / 1000);
      return remaining > 0 ? remaining : null;
    } catch {
      return null;
    }
  }

  async keys(pattern?: string): Promise<string[]> {
    const result: string[] = [];
    // Snapshot keys first to avoid mutation during iteration (get() may remove expired entries)
    const candidates: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const fullKey = localStorage.key(i);
      if (fullKey && fullKey.startsWith(this.prefix)) {
        candidates.push(this.stripPrefix(fullKey));
      }
    }
    for (const key of candidates) {
      if (!pattern || pattern === '*' || this.matchPattern(key, pattern)) {
        // Check if not expired
        if ((await this.get(key)) !== null) {
          result.push(key);
        }
      }
    }
    return result;
  }

  override async count(pattern?: string): Promise<number> {
    return (await this.keys(pattern)).length;
  }

  async incr(key: string): Promise<number> {
    return this.incrBy(key, 1);
  }

  async decr(key: string): Promise<number> {
    return this.incrBy(key, -1);
  }

  async incrBy(key: string, amount: number): Promise<number> {
    if (!Number.isInteger(amount)) {
      throw new Error(`amount must be an integer, got ${amount}`);
    }
    const current = await this.get(key);
    if (current !== null && !/^-?\d+$/.test(current)) {
      throw new Error(`Value at "${key}" is not an integer`);
    }
    const value = current !== null ? parseInt(current, 10) + amount : amount;
    await this.set(key, String(value));
    return value;
  }

  override async publish(): Promise<number> {
    throw new Error('LocalStorage adapter does not support pub/sub');
  }

  override async subscribe(_channel: string, _handler: MessageHandler): Promise<Unsubscribe> {
    throw new Error('LocalStorage adapter does not support pub/sub');
  }

  override supportsPubSub(): boolean {
    return false;
  }

  private matchPattern(key: string, pattern: string): boolean {
    return matchesPattern(key, pattern);
  }
}
