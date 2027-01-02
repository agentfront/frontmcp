/**
 * StorageAuthorizationStore
 *
 * `AuthorizationStore` backed by a `@frontmcp/utils` `StorageAdapter`
 * (memory / Redis / SQLite). This is the adapter-backed counterpart to
 * {@link InMemoryAuthorizationStore}, giving local-mode auth persistent
 * authorization codes, pending authorizations, and refresh tokens.
 *
 * Records are stored as JSON with a TTL derived from each record's `expiresAt`. Each row is named by its type and a
 * keyed hash of the value a client presents (`oauth:refresh:<HMAC-SHA256(k, token)>`), never by the value itself;
 * see `authorization-row-names.ts`. Its value holds no code or refresh token either: not the one it is named after,
 * which a read puts back from the value presented, and not the ones the record refers to (a code keeps the family of
 * the refresh token issued for it instead). A row named by the value, as up to 1.13, is not read. The pure
 * record-builder helpers (`createCodeRecord`, etc.) are inherited from the shared `authorization.store` functions, so
 * the minted records are byte-for-byte identical to the in-memory store's.
 */

import { StorageNotSupportedError, type NamespacedStorage, type StorageAdapter } from '@frontmcp/utils';

import { AuthorizationRowNames, type AuthorizationKeyHashSecret } from './authorization-row-names';
import {
  authorizationCodeRedeemedError,
  authorizationRecordOf,
  authorizationRowValue,
  buildCodeRecord,
  buildPendingRecord,
  buildRefreshTokenRecord,
  continueGrant,
  generateAuthorizationCode,
  generateRefreshTokenValue,
  isRedeemableCode,
  isRotatableRefreshToken,
  refreshTokenRedeemedError,
  replacedRefreshToken,
  reusedRefreshTokenFamily,
  REVOKED_FAMILY_TTL_SECONDS,
  type AuthorizationCodeRecord,
  type AuthorizationRowType,
  type AuthorizationStore,
  type CreateCodeRecordParams,
  type CreatePendingRecordParams,
  type CreateRefreshTokenRecordParams,
  type PendingAuthorizationRecord,
  type RefreshTokenRecord,
} from './authorization.store';
import { namedRecord, ownRecord, type RecordServer } from './record-server';
import { RefreshTokenProof } from './refresh-token-proof';

/** What the store does with a record that has no server's name: it finds a refresh token, and nothing else. */
const UNNAMED_RECORDS = { pending: 'refused', code: 'refused', refresh: 'accepted' } as const;

export interface StorageAuthorizationStoreOptions {
  /**
   * Namespace prefix for all keys.
   * @default 'oauth'
   */
  namespace?: string;

  /**
   * The secret the row names are derived from: each code, pending authorization and refresh token row is named
   * `<type>:<HMAC-SHA256(k, value)>`, with `k` derived from this secret by HKDF-SHA256. Keep it the same across
   * restarts and on every instance that shares the storage: rows named under another secret are not found. Local
   * auth passes `tokenStorageKeyHashSecret()`: the SQLite `encryption.secret`, else `JWT_SECRET`. Without one the
   * names are hashed under a fixed key: they hold no value, and stay the same across restarts. Refresh tokens are then
   * proven with a random key of the process, which a production process warns of.
   */
  keyHashSecret?: AuthorizationKeyHashSecret;

  /**
   * The server these records belong to: its `info.name`, the same on all its instances. The store writes it into each
   * record, and a record that another server wrote is not found. Without it every record is found.
   */
  serverName?: string;
}

export class StorageAuthorizationStore implements AuthorizationStore {
  private readonly namespace: string;
  private readonly storageIsNamespaced: boolean;
  private readonly base: StorageAdapter | NamespacedStorage;
  private readonly rowNames: AuthorizationRowNames;
  private readonly tokenProof: RefreshTokenProof;
  private readonly serverName: string | undefined;

  constructor(storage: StorageAdapter | NamespacedStorage, options: StorageAuthorizationStoreOptions = {}) {
    this.namespace = options.namespace ?? 'oauth';
    this.storageIsNamespaced = this.isNamespacedStorage(storage);
    this.rowNames = new AuthorizationRowNames(options.keyHashSecret);
    this.serverName = options.serverName;
    this.tokenProof = new RefreshTokenProof(options.keyHashSecret, options.serverName, 'StorageAuthorizationStore');
    this.base = this.storageIsNamespaced ? (storage as NamespacedStorage).namespace(this.namespace) : storage;
  }

  // ============================================
  // Record builders (pure; shared with in-memory store)
  // ============================================

  generateCode(): string {
    return generateAuthorizationCode();
  }

  generateRefreshToken(): string {
    return generateRefreshTokenValue();
  }

  createCodeRecord(params: CreateCodeRecordParams): AuthorizationCodeRecord {
    return buildCodeRecord(params);
  }

  createPendingRecord(params: CreatePendingRecordParams): PendingAuthorizationRecord {
    return buildPendingRecord(params);
  }

  createRefreshTokenRecord(params: CreateRefreshTokenRecordParams): RefreshTokenRecord {
    const record = buildRefreshTokenRecord(params);
    return { ...record, token: this.tokenProof.addTo(record.token, record.clientId) };
  }

  // ============================================
  // Authorization code operations
  // ============================================

  async storeAuthorizationCode(record: AuthorizationCodeRecord): Promise<void> {
    await this.write('code', record.code, record);
  }

  async getAuthorizationCode(code: string): Promise<AuthorizationCodeRecord | null> {
    return this.readUnexpired<AuthorizationCodeRecord>('code', code);
  }

  async markCodeUsed(code: string, issuedRefreshToken?: string): Promise<void> {
    if (issuedRefreshToken === undefined) {
      const claimed = await this.claim<AuthorizationCodeRecord>('code', code, isRedeemableCode, (record) => ({
        ...record,
        used: true,
      }));
      if (!claimed) throw authorizationCodeRedeemedError();
      return;
    }
    const record = await this.readUnexpired<AuthorizationCodeRecord>('code', code);
    if (!record) return;
    const issued = issuedRefreshToken ? await this.read<RefreshTokenRecord>('refresh', issuedRefreshToken) : null;
    await this.write('code', code, { ...record, used: true, refreshTokenFamilyId: issued?.familyId });
  }

  async deleteAuthorizationCode(code: string): Promise<void> {
    await this.base.delete(this.key('code', code));
  }

  // ============================================
  // Pending authorization operations
  // ============================================

  async storePendingAuthorization(record: PendingAuthorizationRecord): Promise<void> {
    await this.write('pending', record.id, record);
  }

  async getPendingAuthorization(id: string): Promise<PendingAuthorizationRecord | null> {
    return this.readUnexpired<PendingAuthorizationRecord>('pending', id);
  }

  async updatePendingAuthorization(record: PendingAuthorizationRecord): Promise<void> {
    await this.write('pending', record.id, record, { ifExists: true });
  }

  async deletePendingAuthorization(id: string): Promise<boolean> {
    return this.base.delete(this.key('pending', id));
  }

  // ============================================
  // Refresh token operations
  // ============================================

  async storeRefreshToken(record: RefreshTokenRecord): Promise<void> {
    await this.write('refresh', record.token, record);
  }

  async getRefreshToken(token: string): Promise<RefreshTokenRecord | null> {
    const record = await this.read<RefreshTokenRecord>('refresh', token);
    if (!record || Date.now() > record.expiresAt || record.revoked) return null;
    return (await this.isFamilyRevoked(record.familyId)) ? null : record;
  }

  async revokeRefreshToken(token: string): Promise<void> {
    const record = await this.read<RefreshTokenRecord>('refresh', token);
    if (!record) return;
    if (!record.revoked) await this.write('refresh', token, { ...record, revoked: true });
    if (record.familyId) await this.revokeRefreshTokenFamily(record.familyId);
  }

  async revokeRefreshTokenFamily(familyId: string): Promise<void> {
    await this.base.set(this.familyKey(familyId), 'revoked', { ttlSeconds: REVOKED_FAMILY_TTL_SECONDS });
  }

  async revokeReusedRefreshToken(token: string, clientId: string): Promise<void> {
    const stored = await this.readStored<RefreshTokenRecord>('refresh', token);
    const record = this.own('refresh', stored);
    // The family of another server's token is not this server's to end
    if (stored && !record) return;
    const familyId = reusedRefreshTokenFamily(record, token, clientId, this.tokenProof);
    if (familyId) await this.revokeRefreshTokenFamily(familyId);
  }

  async rotateRefreshToken(oldToken: string, newRecord: RefreshTokenRecord): Promise<void> {
    // The family is checked before the token is spent, so a lookup that fails leaves the token to try again
    const current = await this.read<RefreshTokenRecord>('refresh', oldToken);
    if (!isRotatableRefreshToken(current) || (await this.isFamilyRevoked(current.familyId))) {
      throw refreshTokenRedeemedError();
    }
    const claimed = await this.claim<RefreshTokenRecord>('refresh', oldToken, isRotatableRefreshToken, (record) =>
      replacedRefreshToken(record, this.tokenProof),
    );
    if (!claimed || (await this.isFamilySeenRevoked(claimed.familyId))) throw refreshTokenRedeemedError();
    continueGrant(claimed, newRecord);
    await this.storeRefreshToken(newRecord);
  }

  // ============================================
  // Utility
  // ============================================

  async cleanup(): Promise<void> {
    // TTL-capable backends (Redis, SQLite, memory adapter) expire keys on their
    // own; per-record expiry is also enforced lazily on read. Nothing to do.
  }

  // ============================================
  // Internals
  // ============================================

  private async read<T extends object>(type: AuthorizationRowType, id: string): Promise<T | null> {
    return this.own(type, await this.readStored<T>(type, id));
  }

  private async readStored<T extends object>(
    type: AuthorizationRowType,
    id: string,
  ): Promise<(T & RecordServer) | null> {
    return authorizationRecordOf<T & RecordServer>(type, await this.base.get(this.key(type, id)), id);
  }

  /** `stored` without its server's name; null when there is no record, or another server wrote it. */
  private own<T extends object>(type: AuthorizationRowType, stored: (T & RecordServer) | null): T | null {
    return stored && ownRecord<T>(stored, this.serverName, UNNAMED_RECORDS[type]);
  }

  /** {@link read}, deleting an expired record and answering null for it. */
  private async readUnexpired<T extends { expiresAt: number }>(
    type: AuthorizationRowType,
    id: string,
  ): Promise<T | null> {
    const record = await this.read<T>(type, id);
    if (!record || Date.now() <= record.expiresAt) return record;
    await this.base.delete(this.key(type, id));
    return null;
  }

  private async write<T extends { expiresAt: number }>(
    type: AuthorizationRowType,
    id: string,
    record: T,
    condition: { ifExists?: true } = {},
  ): Promise<void> {
    const row = authorizationRowValue(type, namedRecord(record, this.serverName));
    await this.base.set(this.key(type, id), row, { ...this.ttl(record.expiresAt), ...condition });
  }

  private async isFamilyRevoked(familyId: string | undefined): Promise<boolean> {
    return familyId !== undefined && (await this.base.get(this.familyKey(familyId))) !== null;
  }

  /** Once the token is spent, a failed lookup counts as no revocation: the successor is in the family anyway. */
  private async isFamilySeenRevoked(familyId: string | undefined): Promise<boolean> {
    try {
      return await this.isFamilyRevoked(familyId);
    } catch {
      return false;
    }
  }

  /**
   * Replace the record of `id` with `update(record)` while `isLive(record)`, and return the record it replaced. The
   * compare-and-delete lets one request win: null when the record is missing or not live, or another request changed
   * it first.
   */
  private async claim<T extends { expiresAt: number }>(
    type: 'code' | 'refresh',
    id: string,
    isLive: (record: T) => boolean,
    update: (record: T) => T,
  ): Promise<T | null> {
    const key = this.key(type, id);
    const row = await this.base.get(key);
    const record = this.own(type, authorizationRecordOf<T & RecordServer>(type, row, id));
    if (row === null || !record || !isLive(record) || !(await this.deleteIfEquals(key, row))) return null;
    await this.write(type, id, update(record));
    return record;
  }

  /** Delete `key` only while it holds `expectedValue`, on an adapter that can do that in one step. */
  private deleteIfEquals(key: string, expectedValue: string): Promise<boolean> {
    if (!this.base.deleteIfEquals) {
      throw new StorageNotSupportedError(
        'deleteIfEquals',
        'this storage adapter',
        'Use the memory, Redis, Upstash or SQLite adapter, so an authorization code or refresh token is redeemed once.',
      );
    }
    return this.base.deleteIfEquals(key, expectedValue);
  }

  private ttl(expiresAtMs: number): { ttlSeconds: number } {
    const ttl = Math.ceil((expiresAtMs - Date.now()) / 1000);
    return { ttlSeconds: ttl > 0 ? ttl : 1 };
  }

  /** The row of `id`: named by the keyed hash of `id`. */
  private key(type: AuthorizationRowType, id: string): string {
    return `${this.prefix(type)}${this.rowNames.name(id)}`;
  }

  private familyKey(familyId: string): string {
    return `${this.prefix('refresh-family')}${familyId}`;
  }

  private prefix(type: AuthorizationRowType | 'refresh-family'): string {
    return this.storageIsNamespaced ? `${type}:` : `${this.namespace}:${type}:`;
  }

  private isNamespacedStorage(storage: StorageAdapter | NamespacedStorage): storage is NamespacedStorage {
    return 'namespace' in storage && typeof storage.namespace === 'function';
  }
}
