/**
 * Orchestrated Token Store
 *
 * Token store implementations for OrchestratedAuthorization.
 * These stores manage upstream provider tokens (access + refresh) indexed
 * by authorization ID and provider ID.
 *
 * Key differences from the low-level TokenStore in @frontmcp/auth:
 * - Uses composite keys (authorizationId + providerId)
 * - Handles access/refresh tokens as separate entries
 * - Returns decrypted strings directly (encryption is handled internally)
 */

import { decryptAesGcm, encryptAesGcm, hkdfSha256, randomBytes } from '@frontmcp/utils';

import type { TokenStore } from '../authorization/orchestrated.authorization';
import { EncryptionKeyNotConfiguredError } from '../errors/auth-internal.errors';
import { RENEWAL_LOCK_TTL_MS, type StoreLock } from '../utils/store-lock';
import { REFRESH_TOKEN_TTL_MS } from './authorization.store';
import {
  hasLiveAccessToken,
  isFromAnotherIssuer,
  recordDropAt,
  type ProviderTokenRecord,
} from './orchestrated-token.crypto';

type StoredTokens = Parameters<TokenStore['storeTokens']>[2];

/** When a record is dropped; one without an expiry and a refresh token, 30 days after it was last written. */
function dropAtOf(record: ProviderTokenRecord): number {
  return recordDropAt(record) || record.updatedAt + REFRESH_TOKEN_TTL_MS;
}

/** A copy counts as written now where nothing else says how long it is kept. */
function copyOf(record: ProviderTokenRecord): ProviderTokenRecord {
  return recordDropAt(record) ? record : { ...record, updatedAt: Date.now() };
}

/**
 * Options for InMemoryOrchestratedTokenStore
 */
export interface InMemoryOrchestratedTokenStoreOptions {
  /**
   * Encryption key for token storage. If not provided, tokens are stored in plain text.
   * For production, always provide an encryption key.
   */
  encryptionKey?: Uint8Array;

  /**
   * Default TTL in milliseconds for token records.
   * If not set and token has no expiresAt, a record is kept for 30 days after it was last stored, copied or migrated.
   * @default undefined
   */
  defaultTtlMs?: number;

  /**
   * Interval for cleanup of expired tokens (ms).
   * @default 60000 (1 minute)
   */
  cleanupIntervalMs?: number;

  /**
   * How long before its expiry an access token that can be refreshed stops being returned, so the
   * caller renews it before it lapses (`refresh.skewSeconds`).
   * @default 0
   */
  refreshSkewMs?: number;

  /**
   * The authorization server that issues a provider's tokens now: a record issued by another one is
   * deleted when it is read, so its refresh token is never sent to a server that did not issue it.
   */
  providerIssuer?: (providerId: string) => string | undefined;
}

/**
 * In-Memory Orchestrated Token Store
 *
 * Development/testing implementation for storing upstream provider tokens.
 * Supports optional encryption for tokens at rest.
 *
 * For production, use a persistent store backed by Redis or similar.
 *
 * @example
 * ```typescript
 * import { InMemoryOrchestratedTokenStore } from '@frontmcp/auth';
 *
 * // Without encryption (dev only)
 * const store = new InMemoryOrchestratedTokenStore();
 *
 * // With encryption (recommended)
 * const key = randomBytes(32);
 * const store = new InMemoryOrchestratedTokenStore({ encryptionKey: key });
 *
 * // Store tokens
 * await store.storeTokens('auth-123', 'github', {
 *   accessToken: 'gho_xxxx',
 *   refreshToken: 'ghr_yyyy',
 *   expiresAt: Date.now() + 3600000,
 * });
 *
 * // Retrieve tokens
 * const accessToken = await store.getAccessToken('auth-123', 'github');
 * ```
 */
export class InMemoryOrchestratedTokenStore implements TokenStore {
  /** Token storage: Map<compositeKey, ProviderTokenRecord> */
  private readonly tokens = new Map<string, ProviderTokenRecord | string>();

  /** Who renews a provider's tokens now, by composite key */
  private readonly renewals = new Map<string, { lapsesAt: number }>();

  /** Encryption key for secure storage */
  private readonly encryptionKey?: Uint8Array;

  /** Derived keys cache for HKDF */
  private readonly derivedKeys = new Map<string, Uint8Array>();

  /** Cleanup interval timer */
  private cleanupTimer?: ReturnType<typeof setInterval>;

  /** Default TTL for records */
  private readonly defaultTtlMs?: number;

  /** How long before its expiry a refreshable access token stops being returned */
  private readonly refreshSkewMs: number;

  /** The authorization server a provider uses now */
  private readonly providerIssuer?: (providerId: string) => string | undefined;

  constructor(options: InMemoryOrchestratedTokenStoreOptions = {}) {
    this.encryptionKey = options.encryptionKey;
    this.defaultTtlMs = options.defaultTtlMs;
    this.refreshSkewMs = options.refreshSkewMs ?? 0;
    this.providerIssuer = options.providerIssuer;

    // Start cleanup timer
    const cleanupIntervalMs = options.cleanupIntervalMs ?? 60000;
    this.cleanupTimer = setInterval(() => {
      void this.cleanup();
    }, cleanupIntervalMs);

    // Don't keep the process alive just for cleanup
    if (this.cleanupTimer.unref) {
      this.cleanupTimer.unref();
    }
  }

  /**
   * Build composite key from authorizationId and providerId
   */
  private buildKey(authorizationId: string, providerId: string): string {
    return `${authorizationId}:${providerId}`;
  }

  /**
   * Derive encryption key for a specific composite key using HKDF
   */
  private async deriveKeyForRecord(compositeKey: string): Promise<Uint8Array> {
    if (!this.encryptionKey) {
      throw new EncryptionKeyNotConfiguredError();
    }

    // Check cache
    const cached = this.derivedKeys.get(compositeKey);
    if (cached) {
      return cached;
    }

    // Derive key using HKDF
    // hkdfSha256(ikm, salt, info, length)
    const info = new TextEncoder().encode(`orchestrated-token:${compositeKey}`);
    const salt = new TextEncoder().encode('frontmcp-token-store');
    const derivedKey = hkdfSha256(this.encryptionKey, salt, info, 32);
    this.derivedKeys.set(compositeKey, derivedKey);

    return derivedKey;
  }

  /**
   * Encrypt a token record
   */
  private async encryptRecord(compositeKey: string, record: ProviderTokenRecord): Promise<string> {
    const key = await this.deriveKeyForRecord(compositeKey);
    const plaintext = JSON.stringify(record);
    const iv = randomBytes(12);
    // Note: encryptAesGcm signature is (key, plaintext, iv)
    const { ciphertext, tag } = encryptAesGcm(key, new TextEncoder().encode(plaintext), iv);

    // Pack as base64url JSON
    return JSON.stringify({
      iv: Buffer.from(iv).toString('base64url'),
      tag: Buffer.from(tag).toString('base64url'),
      data: Buffer.from(ciphertext).toString('base64url'),
    });
  }

  /**
   * Decrypt a token record
   */
  private async decryptRecord(compositeKey: string, encrypted: string): Promise<ProviderTokenRecord> {
    const key = await this.deriveKeyForRecord(compositeKey);
    const { iv, tag, data } = JSON.parse(encrypted);

    const ivBytes = Buffer.from(iv, 'base64url');
    const tagBytes = Buffer.from(tag, 'base64url');
    const ciphertextBytes = Buffer.from(data, 'base64url');

    // Note: decryptAesGcm signature is (key, ciphertext, iv, tag)
    const plaintext = decryptAesGcm(key, ciphertextBytes, ivBytes, tagBytes);
    return JSON.parse(new TextDecoder().decode(plaintext));
  }

  /**
   * Get raw record (handles encryption if enabled)
   */
  private async getRecord(authorizationId: string, providerId: string): Promise<ProviderTokenRecord | null> {
    const key = this.buildKey(authorizationId, providerId);
    const stored = this.tokens.get(key);

    if (!stored) {
      return null;
    }

    let record: ProviderTokenRecord;

    if (this.encryptionKey) {
      // Decrypt if encryption is enabled
      if (typeof stored !== 'string') {
        // Shouldn't happen, but handle gracefully
        return null;
      }
      try {
        record = await this.decryptRecord(key, stored);
      } catch {
        // Decryption failed, record is corrupted
        this.deleteUnlessReplaced(key, stored);
        return null;
      }
    } else {
      // No encryption
      record = stored as ProviderTokenRecord;
    }

    if (dropAtOf(record) < Date.now() || isFromAnotherIssuer(record, this.providerIssuer?.(providerId))) {
      this.deleteUnlessReplaced(key, stored);
      return null;
    }

    return record;
  }

  /** Tokens stored while the record was read stay. */
  private deleteUnlessReplaced(key: string, read: ProviderTokenRecord | string): void {
    if (this.tokens.get(key) === read) this.tokens.delete(key);
  }

  /**
   * Retrieve decrypted access token for a provider, or null once it has expired (a record with a
   * refresh token keeps that, to renew it)
   */
  async getAccessToken(authorizationId: string, providerId: string): Promise<string | null> {
    const record = await this.getRecord(authorizationId, providerId);
    return record && hasLiveAccessToken(record, this.refreshSkewMs) ? record.accessToken : null;
  }

  /**
   * Retrieve decrypted refresh token for a provider
   */
  async getRefreshToken(authorizationId: string, providerId: string): Promise<string | null> {
    const record = await this.getRecord(authorizationId, providerId);
    return record?.refreshToken ?? null;
  }

  /**
   * Retrieve the decrypted ID token of the sign-in at a provider, when it was kept
   */
  async getIdToken(authorizationId: string, providerId: string): Promise<string | null> {
    const record = await this.getRecord(authorizationId, providerId);
    return record?.idToken ?? null;
  }

  /**
   * Store tokens for a provider
   */
  async storeTokens(authorizationId: string, providerId: string, tokens: StoredTokens): Promise<void> {
    const key = this.buildKey(authorizationId, providerId);
    this.tokens.set(key, await this.recordOf(key, providerId, tokens));
  }

  /**
   * Store a provider's renewed tokens, only while it still has some here
   */
  async replaceTokens(authorizationId: string, providerId: string, tokens: StoredTokens): Promise<boolean> {
    const key = this.buildKey(authorizationId, providerId);
    const record = await this.recordOf(key, providerId, tokens);
    if (!this.tokens.has(key)) return false;
    this.tokens.set(key, record);
    return true;
  }

  /**
   * Take the lock on renewing a provider's tokens; null while another renewal holds it
   */
  async lockRenewal(authorizationId: string, providerId: string): Promise<StoreLock | null> {
    const key = this.buildKey(authorizationId, providerId);
    if ((this.renewals.get(key)?.lapsesAt ?? 0) > Date.now()) return null;
    const renewal = { lapsesAt: Date.now() + RENEWAL_LOCK_TTL_MS };
    this.renewals.set(key, renewal);
    return {
      release: async () => {
        if (this.renewals.get(key) === renewal) this.renewals.delete(key);
      },
    };
  }

  /** The record of `tokens` as it is stored: encrypted, or plain text without a key (dev only). */
  private async recordOf(key: string, providerId: string, tokens: StoredTokens): Promise<ProviderTokenRecord | string> {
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

    return this.encryptionKey ? this.encryptRecord(key, record) : record;
  }

  /**
   * Delete tokens for a provider
   */
  async deleteTokens(authorizationId: string, providerId: string): Promise<void> {
    const key = this.buildKey(authorizationId, providerId);
    this.tokens.delete(key);
    this.derivedKeys.delete(key);
  }

  /**
   * Check if tokens exist for a provider
   */
  async hasTokens(authorizationId: string, providerId: string): Promise<boolean> {
    const record = await this.getRecord(authorizationId, providerId);
    return record !== null;
  }

  /**
   * Delete all tokens for an authorization
   */
  async deleteAllForAuthorization(authorizationId: string): Promise<void> {
    const prefix = `${authorizationId}:`;
    for (const key of this.tokens.keys()) {
      if (key.startsWith(prefix)) {
        this.tokens.delete(key);
        this.derivedKeys.delete(key);
      }
    }
  }

  /**
   * Get all provider IDs for an authorization
   */
  async getProviderIds(authorizationId: string): Promise<string[]> {
    const prefix = `${authorizationId}:`;
    const providerIds: string[] = [];

    for (const key of this.tokens.keys()) {
      if (key.startsWith(prefix)) {
        const providerId = key.slice(prefix.length);
        // Verify record is still valid
        const record = await this.getRecord(authorizationId, providerId);
        if (record) {
          providerIds.push(providerId);
        }
      }
    }

    return providerIds;
  }

  /**
   * Clean up expired tokens
   */
  async cleanup(): Promise<void> {
    const now = Date.now();
    const keysToDelete: string[] = [];

    for (const [key, stored] of this.tokens.entries()) {
      let record: ProviderTokenRecord | null = null;

      if (this.encryptionKey) {
        if (typeof stored === 'string') {
          try {
            record = await this.decryptRecord(key, stored);
          } catch {
            // Corrupted record, delete it
            keysToDelete.push(key);
            continue;
          }
        }
      } else {
        record = stored as ProviderTokenRecord;
      }

      if (record && dropAtOf(record) < now) {
        keysToDelete.push(key);
      }
    }

    for (const key of keysToDelete) {
      this.tokens.delete(key);
      this.derivedKeys.delete(key);
    }
  }

  /**
   * Stop the cleanup timer
   */
  dispose(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  /**
   * Get total number of stored token records (for testing/monitoring)
   */
  get size(): number {
    return this.tokens.size;
  }

  /**
   * Clear all tokens (for testing)
   */
  clear(): void {
    this.tokens.clear();
    this.derivedKeys.clear();
  }

  /**
   * Migrate tokens from one authorization ID to another.
   * Used when tokens are stored with a pending ID during federated auth
   * and need to be accessible under the real authorization ID.
   *
   * @param fromAuthId - Source authorization ID (e.g., "pending:abc123")
   * @param toAuthId - Target authorization ID (e.g., "def456")
   */
  async migrateTokens(fromAuthId: string, toAuthId: string): Promise<void> {
    for (const oldKey of await this.copyRecords(fromAuthId, toAuthId)) {
      this.tokens.delete(oldKey);
      this.derivedKeys.delete(oldKey);
    }
  }

  /**
   * Copy tokens from one authorization ID to another, keeping them under the source ID too.
   */
  async copyTokens(fromAuthId: string, toAuthId: string): Promise<void> {
    await this.copyRecords(fromAuthId, toAuthId);
  }

  /** Copy every record of `fromAuthId` to `toAuthId`, skipping a corrupted one; returns the keys copied. */
  private async copyRecords(fromAuthId: string, toAuthId: string): Promise<string[]> {
    const prefix = `${fromAuthId}:`;
    const sourceKeys = [...this.tokens.keys()].filter((key) => key.startsWith(prefix));
    const copiedKeys: string[] = [];

    for (const oldKey of sourceKeys) {
      const stored = this.tokens.get(oldKey);
      if (!stored) continue;
      const newKey = this.buildKey(toAuthId, oldKey.slice(prefix.length));

      // An encrypted record is decrypted with the old key and re-encrypted with the new one
      if (this.encryptionKey) {
        try {
          const record = await this.decryptRecord(oldKey, stored as string);
          this.tokens.set(newKey, await this.encryptRecord(newKey, copyOf(record)));
        } catch {
          continue;
        }
      } else {
        this.tokens.set(newKey, copyOf(stored as ProviderTokenRecord));
      }
      copiedKeys.push(oldKey);
    }
    return copiedKeys;
  }
}
