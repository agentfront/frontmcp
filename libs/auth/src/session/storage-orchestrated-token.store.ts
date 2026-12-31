/**
 * StorageOrchestratedTokenStore
 *
 * Orchestrated-mode `TokenStore` backed by a `@frontmcp/utils` `StorageAdapter`
 * (memory / Redis / SQLite). Parallel to {@link InMemoryOrchestratedTokenStore}:
 * stores upstream provider access/refresh tokens keyed by
 * `authorizationId:providerId`, with the SAME AES-256-GCM + HKDF encryption at
 * rest (see `orchestrated-token.crypto.ts`).
 *
 * Persisting these (Redis/SQLite) means a user's connected upstream providers
 * survive a server restart instead of forcing re-authorization.
 *
 * Values are stored as raw strings on the adapter so we can choose, per record,
 * between an encrypted envelope (when `encryptionKey` is set) and plaintext JSON
 * (dev only) — matching the in-memory store's behavior exactly.
 */

import { StorageNotSupportedError, type NamespacedStorage, type StorageAdapter } from '@frontmcp/utils';

import type { TokenStore } from '../authorization/orchestrated.authorization';
import { EncryptionKeyNotConfiguredError } from '../errors/auth-internal.errors';
import { RENEWAL_LOCK_TTL_MS, takeStoreLock, type StoreLock } from '../utils/store-lock';
import { REFRESH_TOKEN_TTL_MS } from './authorization.store';
import {
  decryptRecord,
  deriveKeyForRecord,
  encryptRecord,
  hasLiveAccessToken,
  isFromAnotherIssuer,
  recordDropAt,
  type ProviderTokenRecord,
} from './orchestrated-token.crypto';

type StoredTokens = Parameters<TokenStore['storeTokens']>[2];

/** How often a record that another instance writes at the same moment is read again. */
const MAX_REPLACE_ATTEMPTS = 5;

export interface StorageOrchestratedTokenStoreOptions {
  /**
   * Encryption key for token storage. If not provided, tokens are stored in
   * plain text (dev only). For production always provide a key.
   */
  encryptionKey?: Uint8Array;

  /**
   * Default TTL in milliseconds applied when a stored token has no `expiresAt`. Without it, such a record is kept for
   * 30 days after it was last stored, copied or migrated.
   * @default undefined
   */
  defaultTtlMs?: number;

  /**
   * Namespace prefix for all keys.
   * @default 'otok'
   */
  namespace?: string;

  /**
   * How long before its expiry an access token that can be refreshed stops being returned, so the
   * caller renews it before it lapses (`refresh.skewSeconds`).
   * @default 0
   */
  refreshSkewMs?: number;

  /**
   * The authorization server that issues a provider's tokens now. Stored tokens are bound to it: a
   * record issued by another one is deleted when it is read, so its refresh token is never sent to a server
   * that did not issue it. A record stored without one is bound at its next write.
   */
  providerIssuer?: (providerId: string) => string | undefined;
}

export class StorageOrchestratedTokenStore implements TokenStore {
  private readonly storage: StorageAdapter | NamespacedStorage;
  private readonly encryptionKey?: Uint8Array;
  private readonly defaultTtlMs?: number;
  private readonly refreshSkewMs: number;
  private readonly namespace: string;
  private readonly storageIsNamespaced: boolean;
  private readonly providerIssuer?: (providerId: string) => string | undefined;

  /** HKDF-derived subkey cache, keyed by composite key. */
  private readonly derivedKeys = new Map<string, Uint8Array>();

  constructor(storage: StorageAdapter | NamespacedStorage, options: StorageOrchestratedTokenStoreOptions = {}) {
    this.encryptionKey = options.encryptionKey;
    this.defaultTtlMs = options.defaultTtlMs;
    this.refreshSkewMs = options.refreshSkewMs ?? 0;
    this.providerIssuer = options.providerIssuer;
    this.namespace = options.namespace ?? 'otok';
    this.storageIsNamespaced = this.isNamespacedStorage(storage);
    this.storage = this.storageIsNamespaced ? (storage as NamespacedStorage).namespace(this.namespace) : storage;
  }

  // ============================================
  // TokenStore interface
  // ============================================

  async getAccessToken(authorizationId: string, providerId: string): Promise<string | null> {
    const record = await this.getRecord(authorizationId, providerId);
    return record && hasLiveAccessToken(record, this.refreshSkewMs) ? record.accessToken : null;
  }

  async getRefreshToken(authorizationId: string, providerId: string): Promise<string | null> {
    const record = await this.getRecord(authorizationId, providerId);
    return record?.refreshToken ?? null;
  }

  async getIdToken(authorizationId: string, providerId: string): Promise<string | null> {
    const record = await this.getRecord(authorizationId, providerId);
    return record?.idToken ?? null;
  }

  async storeTokens(authorizationId: string, providerId: string, tokens: StoredTokens): Promise<void> {
    const compositeKey = this.compositeKey(authorizationId, providerId);
    const { value, ttl } = this.recordOf(compositeKey, providerId, tokens);
    await this.storage.set(this.storageKey(compositeKey), value, ttl);
  }

  /**
   * On a store that cannot compare and set, the write is made over a record that is there, and looked at after. Between
   * two processes on files, and on Cloudflare KV, a sign-in that ends during that one write may keep the new tokens until
   * they expire.
   */
  async replaceTokens(authorizationId: string, providerId: string, tokens: StoredTokens): Promise<boolean> {
    const compositeKey = this.compositeKey(authorizationId, providerId);
    const key = this.storageKey(compositeKey);
    const { value, ttl } = this.recordOf(compositeKey, providerId, tokens);
    for (let attempt = 0; attempt < MAX_REPLACE_ATTEMPTS; attempt++) {
      const stored = await this.storage.get(key);
      if (stored === null) return false;
      try {
        if (await this.storage.setIfEquals?.(key, stored, value, ttl)) return true;
        if (this.storage.setIfEquals) continue;
      } catch (error) {
        if (!(error instanceof StorageNotSupportedError)) throw error;
      }
      await this.storage.set(key, value, { ...ttl, ifExists: true }).catch((error: unknown) => {
        if (!(error instanceof StorageNotSupportedError)) throw error;
        return this.storage.set(key, value, ttl);
      });
      return (await this.storage.get(key)) !== null;
    }
    return false;
  }

  /** The record of `tokens` as it is stored, and for how long. */
  private recordOf(compositeKey: string, providerId: string, tokens: StoredTokens) {
    const now = Date.now();
    const record: ProviderTokenRecord = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt ?? (this.defaultTtlMs ? now + this.defaultTtlMs : undefined),
      createdAt: now,
      updatedAt: now,
      issuer: tokens.issuer ?? this.providerIssuer?.(providerId),
      idToken: tokens.idToken,
    };

    const value = this.encryptionKey ? encryptRecord(this.keyFor(compositeKey), record) : JSON.stringify(record);
    return { value, ttl: this.ttlOptions(recordDropAt(record)) };
  }

  async deleteTokens(authorizationId: string, providerId: string): Promise<void> {
    const compositeKey = this.compositeKey(authorizationId, providerId);
    await this.storage.delete(this.storageKey(compositeKey));
    this.derivedKeys.delete(compositeKey);
  }

  async hasTokens(authorizationId: string, providerId: string): Promise<boolean> {
    const record = await this.getRecord(authorizationId, providerId);
    return record !== null;
  }

  async getProviderIds(authorizationId: string): Promise<string[]> {
    const prefix = `${authorizationId}:`;
    const compositeKeys = await this.listCompositeKeys(`${prefix}*`);
    const providerIds: string[] = [];

    for (const compositeKey of compositeKeys) {
      if (!compositeKey.startsWith(prefix)) continue;
      const providerId = compositeKey.slice(prefix.length);
      // Verify the record is still valid (not expired / decryptable).
      const record = await this.getRecord(authorizationId, providerId);
      if (record) {
        providerIds.push(providerId);
      }
    }

    return providerIds;
  }

  async migrateTokens(fromAuthId: string, toAuthId: string): Promise<void> {
    for (const oldComposite of await this.copyRecords(fromAuthId, toAuthId)) {
      await this.storage.delete(this.storageKey(oldComposite));
      this.derivedKeys.delete(oldComposite);
    }
  }

  async copyTokens(fromAuthId: string, toAuthId: string): Promise<void> {
    await this.copyRecords(fromAuthId, toAuthId);
  }

  async lockRenewal(authorizationId: string, providerId: string): Promise<StoreLock | null | undefined> {
    // Outside the `<authorization id>:*` pattern its providers are listed by
    const key = this.storageKey(`${authorizationId}#renewing:${providerId}`);
    try {
      return await takeStoreLock(this.storage, key, RENEWAL_LOCK_TTL_MS);
    } catch {
      return undefined;
    }
  }

  /**
   * Delete all tokens for an authorization id.
   */
  async deleteAllForAuthorization(authorizationId: string): Promise<void> {
    const prefix = `${authorizationId}:`;
    const compositeKeys = await this.listCompositeKeys(`${prefix}*`);
    for (const compositeKey of compositeKeys) {
      if (!compositeKey.startsWith(prefix)) continue;
      await this.storage.delete(this.storageKey(compositeKey));
      this.derivedKeys.delete(compositeKey);
    }
  }

  // ============================================
  // Internals
  // ============================================

  /** Copy every record of `fromAuthId` to `toAuthId`, skipping a corrupted one; returns the composite keys copied. */
  private async copyRecords(fromAuthId: string, toAuthId: string): Promise<string[]> {
    const prefix = `${fromAuthId}:`;
    const compositeKeys = await this.listCompositeKeys(`${prefix}*`);
    const copiedKeys: string[] = [];

    for (const oldComposite of compositeKeys) {
      if (!oldComposite.startsWith(prefix)) continue;
      const newComposite = this.compositeKey(toAuthId, oldComposite.slice(prefix.length));

      const stored = await this.storage.get(this.storageKey(oldComposite));
      if (stored === null) continue;

      if (this.encryptionKey) {
        // Decrypt with the old subkey, re-encrypt with the new subkey (the HKDF
        // info is bound to the composite key, so the key changes with the id).
        let record: ProviderTokenRecord;
        try {
          record = decryptRecord(this.keyFor(oldComposite), stored);
        } catch {
          continue; // skip corrupted records
        }
        const value = encryptRecord(this.keyFor(newComposite), record);
        await this.storage.set(this.storageKey(newComposite), value, this.ttlOptions(recordDropAt(record)));
      } else {
        // Plaintext: copy verbatim (preserve TTL where parseable).
        let dropAt: number | undefined;
        try {
          dropAt = recordDropAt(JSON.parse(stored) as ProviderTokenRecord);
        } catch {
          dropAt = undefined;
        }
        await this.storage.set(this.storageKey(newComposite), stored, this.ttlOptions(dropAt));
      }
      copiedKeys.push(oldComposite);
    }
    return copiedKeys;
  }

  private async getRecord(authorizationId: string, providerId: string): Promise<ProviderTokenRecord | null> {
    const compositeKey = this.compositeKey(authorizationId, providerId);
    const stored = await this.storage.get(this.storageKey(compositeKey));
    if (stored === null) {
      return null;
    }

    let record: ProviderTokenRecord;
    if (this.encryptionKey) {
      try {
        record = decryptRecord(this.keyFor(compositeKey), stored);
      } catch {
        // Corrupted / undecryptable — drop it.
        await this.deleteUnlessReplaced(compositeKey, stored);
        return null;
      }
    } else {
      try {
        record = JSON.parse(stored) as ProviderTokenRecord;
      } catch {
        await this.deleteUnlessReplaced(compositeKey, stored);
        return null;
      }
    }

    // Defensive expiry check (TTL backends usually handle this themselves).
    const dropAt = recordDropAt(record);
    if ((dropAt && dropAt < Date.now()) || isFromAnotherIssuer(record, this.providerIssuer?.(providerId))) {
      await this.deleteUnlessReplaced(compositeKey, stored);
      return null;
    }

    return record;
  }

  /**
   * Tokens stored while the record was read, here or on another instance, stay. A store that cannot compare before it
   * deletes keeps the record, which every read refuses, until its TTL ends.
   */
  private async deleteUnlessReplaced(compositeKey: string, read: string): Promise<void> {
    try {
      await this.storage.deleteIfEquals?.(this.storageKey(compositeKey), read);
    } catch (error) {
      if (!(error instanceof StorageNotSupportedError)) throw error;
    }
  }

  private keyFor(compositeKey: string): Uint8Array {
    if (!this.encryptionKey) {
      throw new EncryptionKeyNotConfiguredError();
    }
    return deriveKeyForRecord(this.encryptionKey, compositeKey, this.derivedKeys);
  }

  private compositeKey(authorizationId: string, providerId: string): string {
    return `${authorizationId}:${providerId}`;
  }

  private storageKey(compositeKey: string): string {
    return this.storageIsNamespaced ? compositeKey : `${this.namespace}:${compositeKey}`;
  }

  /**
   * List composite keys (authorizationId:providerId) matching a glob over the
   * composite-key space, stripping any non-namespaced prefix we added.
   */
  private async listCompositeKeys(compositeGlob: string): Promise<string[]> {
    const pattern = this.storageIsNamespaced ? compositeGlob : `${this.namespace}:${compositeGlob}`;
    const raw = await this.storage.keys(pattern);
    if (this.storageIsNamespaced) {
      return raw;
    }
    const stripPrefix = `${this.namespace}:`;
    return raw.map((k) => (k.startsWith(stripPrefix) ? k.slice(stripPrefix.length) : k));
  }

  private ttlOptions(dropAtMs?: number): { ttlSeconds: number } {
    // Each client refresh copies the record, so one without an expiry stays as long as the client can refresh
    const ttl = Math.ceil((dropAtMs ? dropAtMs - Date.now() : REFRESH_TOKEN_TTL_MS) / 1000);
    return { ttlSeconds: ttl > 0 ? ttl : 1 };
  }

  private isNamespacedStorage(storage: StorageAdapter | NamespacedStorage): storage is NamespacedStorage {
    return 'namespace' in storage && typeof storage.namespace === 'function';
  }
}
