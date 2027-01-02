/**
 * StorageAuthorizationStore Tests
 *
 * Adapter-backed AuthorizationStore. Exercises the authorization-code, pending,
 * and refresh-token CRUD + expiry/revoke/rotate paths against a real
 * MemoryStorageAdapter, plus the two key-namespacing branches (raw adapter vs
 * NamespacedStorage) and the no-op cleanup.
 */

import { createNamespacedStorage, MemoryStorageAdapter } from '@frontmcp/utils';

import {
  buildRefreshTokenRecord,
  type AuthorizationCodeRecord,
  type PendingAuthorizationRecord,
  type RefreshTokenRecord,
} from '../authorization.store';
import { StorageAuthorizationStore } from '../storage-authorization.store';

describe('StorageAuthorizationStore', () => {
  let adapter: MemoryStorageAdapter;
  let store: StorageAuthorizationStore;

  beforeEach(async () => {
    adapter = new MemoryStorageAdapter();
    await adapter.connect();
    store = new StorageAuthorizationStore(adapter);
  });

  afterEach(async () => {
    await adapter.disconnect();
  });

  function makeCodeRecord(overrides: Partial<AuthorizationCodeRecord> = {}): AuthorizationCodeRecord {
    return store.createCodeRecord({
      clientId: 'client-1',
      redirectUri: 'https://example.com/cb',
      scopes: ['openid', 'profile'],
      pkce: { challenge: 'abc', method: 'S256' },
      userSub: 'user-1',
      ...overrides,
    });
  }

  function makePendingRecord(overrides: Partial<PendingAuthorizationRecord> = {}): PendingAuthorizationRecord {
    return store.createPendingRecord({
      clientId: 'client-1',
      redirectUri: 'https://example.com/cb',
      scopes: ['openid'],
      pkce: { challenge: 'abc', method: 'S256' },
      ...overrides,
    });
  }

  function makeRefreshRecord(overrides: Partial<RefreshTokenRecord> = {}): RefreshTokenRecord {
    return store.createRefreshTokenRecord({
      clientId: 'client-1',
      userSub: 'user-1',
      scopes: ['openid'],
      ...overrides,
    });
  }

  it('keeps that the provider tokens of a refresh token are of another grant', async () => {
    const providerTokens = { providerTokensId: 'authorization-1', providerTokensOfAnotherGrant: true };
    const record = makeRefreshRecord(providerTokens);
    await store.storeRefreshToken(record);

    expect(await store.getRefreshToken(record.token)).toMatchObject(providerTokens);
  });

  describe('the issuer that named the user', () => {
    it('is kept by a code, a refresh token and an incremental pending authorization', async () => {
      const code = makeCodeRecord({ subjectIssuer: 'https://partner.example' });
      const refresh = makeRefreshRecord({ subjectIssuer: 'https://partner.example' });
      const pending = makePendingRecord({ incrementalSubjectIssuer: 'https://partner.example' });
      await store.storeAuthorizationCode(code);
      await store.storeRefreshToken(refresh);
      await store.storePendingAuthorization(pending);

      expect((await store.getAuthorizationCode(code.code))?.subjectIssuer).toBe('https://partner.example');
      expect((await store.getRefreshToken(refresh.token))?.subjectIssuer).toBe('https://partner.example');
      expect((await store.getPendingAuthorization(pending.id))?.incrementalSubjectIssuer).toBe(
        'https://partner.example',
      );
    });

    it('is absent from records that name none', () => {
      expect(makeCodeRecord()).not.toHaveProperty('subjectIssuer');
      expect(makeRefreshRecord()).not.toHaveProperty('subjectIssuer');
      expect(makePendingRecord()).not.toHaveProperty('incrementalSubjectIssuer');
    });
  });

  describe('who named the user', () => {
    it('is kept by a code, a refresh token and an incremental pending authorization', async () => {
      const code = makeCodeRecord({ subjectOrigin: 'server' });
      const refresh = makeRefreshRecord({ subjectOrigin: 'server' });
      const pending = makePendingRecord({ incrementalSubjectOrigin: 'issuer' });
      await store.storeAuthorizationCode(code);
      await store.storeRefreshToken(refresh);
      await store.storePendingAuthorization(pending);

      expect((await store.getAuthorizationCode(code.code))?.subjectOrigin).toBe('server');
      expect((await store.getRefreshToken(refresh.token))?.subjectOrigin).toBe('server');
      expect((await store.getPendingAuthorization(pending.id))?.incrementalSubjectOrigin).toBe('issuer');
    });

    it('is absent from records that name none, as from every record of an earlier release', () => {
      expect(makeCodeRecord()).not.toHaveProperty('subjectOrigin');
      expect(makeRefreshRecord()).not.toHaveProperty('subjectOrigin');
      expect(makePendingRecord()).not.toHaveProperty('incrementalSubjectOrigin');
    });
  });

  describe('generators / record builders', () => {
    it('generateCode returns a non-empty string', () => {
      expect(store.generateCode().length).toBeGreaterThan(0);
    });

    it('generateRefreshToken returns a non-empty string', () => {
      expect(store.generateRefreshToken().length).toBeGreaterThan(0);
    });

    it('builds records with sane defaults', () => {
      const code = makeCodeRecord();
      expect(code.used).toBe(false);
      expect(code.expiresAt).toBeGreaterThan(code.createdAt);

      const pending = makePendingRecord();
      expect(pending.id).toBeTruthy();

      const refresh = makeRefreshRecord();
      expect(refresh.revoked).toBe(false);
    });
  });

  describe('authorization code CRUD', () => {
    it('stores and retrieves a code record', async () => {
      const record = makeCodeRecord();
      await store.storeAuthorizationCode(record);
      expect(await store.getAuthorizationCode(record.code)).toEqual(record);
    });

    it('returns null for an unknown code', async () => {
      expect(await store.getAuthorizationCode('nope')).toBeNull();
    });

    it('marks a code used', async () => {
      const record = makeCodeRecord();
      await store.storeAuthorizationCode(record);
      await store.markCodeUsed(record.code);
      const retrieved = await store.getAuthorizationCode(record.code);
      expect(retrieved?.used).toBe(true);
    });

    it('refuses to mark an unknown code used', async () => {
      await expect(store.markCodeUsed('nope')).rejects.toThrow('already redeemed');
    });

    it('lets only one of two concurrent token requests mark a code used', async () => {
      const record = makeCodeRecord();
      await store.storeAuthorizationCode(record);

      const results = await Promise.allSettled([store.markCodeUsed(record.code), store.markCodeUsed(record.code)]);

      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    });

    it('refuses to mark a code used twice', async () => {
      const record = makeCodeRecord();
      await store.storeAuthorizationCode(record);
      await store.markCodeUsed(record.code);

      await expect(store.markCodeUsed(record.code)).rejects.toThrow('already redeemed');
    });

    it('records the family of the refresh token issued from a code marked used, and keeps the time to live', async () => {
      const record = makeCodeRecord();
      await store.storeAuthorizationCode(record);
      const issued = makeRefreshRecord();
      await store.storeRefreshToken(issued);
      await store.markCodeUsed(record.code);
      await store.markCodeUsed(record.code, issued.token);

      expect(await store.getAuthorizationCode(record.code)).toMatchObject({
        used: true,
        refreshTokenFamilyId: issued.familyId,
      });
      const [key] = await adapter.keys('oauth:code:*');
      expect(await adapter.ttl(key)).toBeGreaterThan(0);
    });

    it('refuses to redeem a code on an adapter that cannot compare and delete in one step', async () => {
      const record = makeCodeRecord();
      await store.storeAuthorizationCode(record);
      Object.assign(adapter, { deleteIfEquals: undefined });

      await expect(store.markCodeUsed(record.code)).rejects.toThrow('Use the memory, Redis, Upstash or SQLite');
      expect((await store.getAuthorizationCode(record.code))?.used).toBe(false);
    });

    it('deletes a code record', async () => {
      const record = makeCodeRecord();
      await store.storeAuthorizationCode(record);
      await store.deleteAuthorizationCode(record.code);
      expect(await store.getAuthorizationCode(record.code)).toBeNull();
    });

    it('expires a code lazily on read and removes it', async () => {
      const record = makeCodeRecord();
      // The record builder sets its own expiresAt; rewind it after building.
      record.expiresAt = Date.now() - 1000;
      await store.storeAuthorizationCode(record);
      expect(await store.getAuthorizationCode(record.code)).toBeNull();
      // The lazy-expiry branch deletes the underlying key.
      const keys = await adapter.keys('*');
      expect(keys.some((k) => k.includes(`code:${record.code}`))).toBe(false);
    });
  });

  describe('pending authorization CRUD', () => {
    it('stores and retrieves a pending record', async () => {
      const record = makePendingRecord();
      await store.storePendingAuthorization(record);
      expect(await store.getPendingAuthorization(record.id)).toEqual(record);
    });

    it('returns null for an unknown id', async () => {
      expect(await store.getPendingAuthorization('nope')).toBeNull();
    });

    it('deletes a pending record', async () => {
      const record = makePendingRecord();
      await store.storePendingAuthorization(record);
      await store.deletePendingAuthorization(record.id);
      expect(await store.getPendingAuthorization(record.id)).toBeNull();
    });

    it('tells the call that deleted a pending record from the ones that came later', async () => {
      const record = makePendingRecord();
      await store.storePendingAuthorization(record);

      const deleted = await Promise.all([record.id, record.id].map((id) => store.deletePendingAuthorization(id)));
      expect(deleted.sort()).toEqual([false, true]);
    });

    it('updates a pending record while it is there, and brings none back', async () => {
      const record = makePendingRecord();
      await store.storePendingAuthorization(record);
      await store.updatePendingAuthorization({ ...record, authUiCsrf: 'token' });
      expect((await store.getPendingAuthorization(record.id))?.authUiCsrf).toBe('token');

      await store.deletePendingAuthorization(record.id);
      await store.updatePendingAuthorization(record);
      expect(await store.getPendingAuthorization(record.id)).toBeNull();
    });

    it('expires a pending record lazily on read', async () => {
      const record = makePendingRecord();
      record.expiresAt = Date.now() - 1000;
      await store.storePendingAuthorization(record);
      expect(await store.getPendingAuthorization(record.id)).toBeNull();
    });
  });

  describe('refresh token CRUD', () => {
    it('stores and retrieves a refresh token', async () => {
      const record = makeRefreshRecord();
      await store.storeRefreshToken(record);
      expect(await store.getRefreshToken(record.token)).toEqual(record);
    });

    it('returns null for an unknown token', async () => {
      expect(await store.getRefreshToken('nope')).toBeNull();
    });

    it('revokes a refresh token', async () => {
      const record = makeRefreshRecord();
      await store.storeRefreshToken(record);
      await store.revokeRefreshToken(record.token);
      expect(await store.getRefreshToken(record.token)).toBeNull();
    });

    it('revokeRefreshToken is a no-op for an unknown token', async () => {
      await expect(store.revokeRefreshToken('nope')).resolves.toBeUndefined();
    });

    it('returns null for an expired refresh token', async () => {
      const record = makeRefreshRecord();
      record.expiresAt = Date.now() - 1000;
      await store.storeRefreshToken(record);
      expect(await store.getRefreshToken(record.token)).toBeNull();
    });

    it('rotates a refresh token, revoking the old and keeping the new one in its family', async () => {
      const oldRecord = makeRefreshRecord();
      await store.storeRefreshToken(oldRecord);

      const newRecord = makeRefreshRecord();
      await store.rotateRefreshToken(oldRecord.token, newRecord);

      expect(await store.getRefreshToken(oldRecord.token)).toBeNull();
      const rotated = await store.getRefreshToken(newRecord.token);
      expect(rotated?.familyId).toBe(oldRecord.familyId);
      expect(rotated).not.toHaveProperty('previousToken');
    });

    it('refuses the token that replaced a rotated one once the rotated one is revoked', async () => {
      const oldRecord = makeRefreshRecord();
      await store.storeRefreshToken(oldRecord);
      const newRecord = makeRefreshRecord();
      await store.rotateRefreshToken(oldRecord.token, newRecord);

      await store.revokeRefreshToken(oldRecord.token);

      expect(await store.getRefreshToken(newRecord.token)).toBeNull();
      await expect(store.rotateRefreshToken(newRecord.token, makeRefreshRecord())).rejects.toThrow('already rotated');
    });

    it('ends the family of a token presented after it was replaced', async () => {
      const oldRecord = makeRefreshRecord();
      await store.storeRefreshToken(oldRecord);
      const newRecord = makeRefreshRecord();
      await store.rotateRefreshToken(oldRecord.token, newRecord);

      await store.revokeReusedRefreshToken(oldRecord.token, oldRecord.clientId);

      expect(await store.getRefreshToken(newRecord.token)).toBeNull();
    });

    it('ends the family a token names once its row is gone, as after the row expired', async () => {
      const oldRecord = makeRefreshRecord();
      await store.storeRefreshToken(oldRecord);
      const newRecord = makeRefreshRecord();
      await store.rotateRefreshToken(oldRecord.token, newRecord);
      await adapter.delete((await adapter.keys('oauth:refresh:*')).find((key) => !key.includes('family')) as string);

      expect(oldRecord.token.startsWith(`${oldRecord.familyId}.`)).toBe(true);
      await store.revokeReusedRefreshToken(oldRecord.token, oldRecord.clientId);

      expect(await store.getRefreshToken(newRecord.token)).toBeNull();
    });

    it('keeps the record of a replaced token without a proof until its grant ends', async () => {
      const day = 24 * 60 * 60 * 1000;
      const earlier = buildRefreshTokenRecord({ clientId: 'client-1', userSub: 'user-1', scopes: ['openid'] });
      await store.storeRefreshToken(earlier);
      const successor = makeRefreshRecord();
      const write = jest.spyOn(adapter, 'set');
      await store.rotateRefreshToken(earlier.token, successor);
      await store.rotateRefreshToken(successor.token, makeRefreshRecord());

      const keptDays = write.mock.calls
        .filter(([, row]) => row.includes('"revoked":true'))
        .map(([, , options]) => Math.round(((options?.ttlSeconds ?? 0) * 1000) / day));
      expect(keptDays).toEqual([90, 30]);
    });

    it('leaves the family of a live or unknown token alone', async () => {
      const live = makeRefreshRecord();
      await store.storeRefreshToken(live);

      await store.revokeReusedRefreshToken(live.token, live.clientId);
      await store.revokeReusedRefreshToken('unknown-token', live.clientId);
      await store.revokeReusedRefreshToken(`${live.familyId}.unknown`, live.clientId);

      expect(await store.getRefreshToken(live.token)).not.toBeNull();
    });

    it('leaves a refresh token to rotate again when its family cannot be looked up', async () => {
      const oldRecord = makeRefreshRecord();
      await store.storeRefreshToken(oldRecord);
      const get = adapter.get.bind(adapter);
      jest
        .spyOn(adapter, 'get')
        .mockImplementation((key: string) =>
          key.includes('refresh-family') ? Promise.reject(new Error('store down')) : get(key),
        );

      await expect(store.rotateRefreshToken(oldRecord.token, makeRefreshRecord())).rejects.toThrow('store down');
      jest.restoreAllMocks();

      const newRecord = makeRefreshRecord();
      await store.rotateRefreshToken(oldRecord.token, newRecord);
      expect(await store.getRefreshToken(newRecord.token)).not.toBeNull();
    });

    it('refuses every token of a revoked family for a refresh token lifetime, and keeps other families', async () => {
      const first = makeRefreshRecord();
      const other = makeRefreshRecord();
      await store.storeRefreshToken(first);
      await store.storeRefreshToken(other);

      await store.revokeRefreshTokenFamily(first.familyId ?? '');

      expect(await store.getRefreshToken(first.token)).toBeNull();
      expect(await store.getRefreshToken(other.token)).not.toBeNull();
      expect(await adapter.ttl(`oauth:refresh-family:${first.familyId}`)).toBeGreaterThan(30 * 24 * 3600 - 10);
    });

    it('keeps no code or refresh token in a stored value, and reads each record back whole', async () => {
      const code = makeCodeRecord();
      const first = makeRefreshRecord();
      const second = makeRefreshRecord();
      await store.storeAuthorizationCode(code);
      await store.storeRefreshToken(first);
      await store.markCodeUsed(code.code);
      await store.markCodeUsed(code.code, first.token);
      await store.rotateRefreshToken(first.token, second);

      const keys = await adapter.keys('*');
      const stored = (await Promise.all(keys.map((key) => adapter.get(key)))).join('\n');
      expect([code.code, first.token, second.token].filter((value) => stored.includes(value))).toEqual([]);
      expect(await store.getAuthorizationCode(code.code)).toMatchObject({ code: code.code, used: true });
      expect(await store.getRefreshToken(second.token)).toEqual(second);
    });

    it('lets only one of two concurrent rotations of a refresh token succeed', async () => {
      const oldRecord = makeRefreshRecord();
      await store.storeRefreshToken(oldRecord);
      const firstSuccessor = makeRefreshRecord();
      const secondSuccessor = makeRefreshRecord();

      const results = await Promise.allSettled([
        store.rotateRefreshToken(oldRecord.token, firstSuccessor),
        store.rotateRefreshToken(oldRecord.token, secondSuccessor),
      ]);
      const liveSuccessors = [
        await store.getRefreshToken(firstSuccessor.token),
        await store.getRefreshToken(secondSuccessor.token),
      ].filter((record) => record !== null);

      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(liveSuccessors).toHaveLength(1);
    });

    it('refuses to rotate a revoked refresh token', async () => {
      const oldRecord = makeRefreshRecord();
      await store.storeRefreshToken(oldRecord);
      await store.revokeRefreshToken(oldRecord.token);
      const newRecord = makeRefreshRecord();

      await expect(store.rotateRefreshToken(oldRecord.token, newRecord)).rejects.toThrow('already rotated');
      expect(await store.getRefreshToken(newRecord.token)).toBeNull();
    });
  });

  describe('cleanup', () => {
    it('is a no-op (TTL backends expire on their own)', async () => {
      await expect(store.cleanup()).resolves.toBeUndefined();
    });
  });

  describe('key namespacing', () => {
    it('prefixes keys with the namespace when given a raw adapter', async () => {
      const record = makeCodeRecord();
      await store.storeAuthorizationCode(record);
      const keys = await adapter.keys('*');
      expect(keys.some((k) => k.startsWith('oauth:code:'))).toBe(true);
    });

    it('honors a custom namespace', async () => {
      const custom = new StorageAuthorizationStore(adapter, { namespace: 'authz' });
      const record = custom.createRefreshTokenRecord({ clientId: 'c', userSub: 'u', scopes: [] });
      await custom.storeRefreshToken(record);
      const keys = await adapter.keys('*');
      expect(keys.some((k) => k.startsWith('authz:refresh:'))).toBe(true);
    });

    it('nests its namespace under a NamespacedStorage rather than manually prefixing', async () => {
      const namespaced = createNamespacedStorage(adapter, 'session:abc');
      const nsStore = new StorageAuthorizationStore(namespaced, { namespace: 'oauth' });
      const record = nsStore.createCodeRecord({
        clientId: 'c',
        redirectUri: 'https://x/cb',
        scopes: [],
        pkce: { challenge: 'abc', method: 'S256' },
        userSub: 'u',
      });
      await nsStore.storeAuthorizationCode(record);
      // Round-trips through the namespaced wrapper.
      expect(await nsStore.getAuthorizationCode(record.code)).toEqual(record);
      // The store nests 'oauth' as a sub-namespace of the wrapper's 'session:abc'
      // (the storageKey is NOT manually prefixed in the namespaced branch).
      const keys = await adapter.keys('*');
      expect(keys.some((k) => k.startsWith('session:abc:oauth:code:'))).toBe(true);
    });
  });
});
