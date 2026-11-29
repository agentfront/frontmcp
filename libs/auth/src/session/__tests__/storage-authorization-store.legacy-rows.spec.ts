/**
 * Rows a store wrote up to 1.13, named by the value they hold (`oauth:refresh:<token>`), are not read since 1.14:
 * a code or refresh token is found only under the name derived from it with the key hash secret, and a client whose
 * refresh token was issued by 1.13 signs in again. A hashed name presented as a value finds nothing.
 */
import * as os from 'node:os';
import * as path from 'node:path';

import { MemoryStorageAdapter, mkdtemp, rm, type StorageAdapter } from '@frontmcp/utils';

import type { AuthorizationCodeRecord, PendingAuthorizationRecord, RefreshTokenRecord } from '../authorization.store';
import { StorageAuthorizationStore } from '../storage-authorization.store';
import { createTokenStorageAdapter, tokenStorageKeyHashSecret } from '../token-storage.factory';

const SECRET = 'a-stable-secret-of-at-least-32-bytes';

describe('StorageAuthorizationStore rows named up to 1.13', () => {
  let adapter: MemoryStorageAdapter;
  let store: StorageAuthorizationStore;

  beforeEach(async () => {
    adapter = new MemoryStorageAdapter();
    await adapter.connect();
    store = new StorageAuthorizationStore(adapter, { keyHashSecret: SECRET });
  });

  afterEach(async () => {
    await adapter.disconnect();
  });

  function codeRecord(overrides: Partial<AuthorizationCodeRecord> = {}): AuthorizationCodeRecord {
    return {
      ...store.createCodeRecord({
        clientId: 'client-1',
        redirectUri: 'https://app.example.com/cb',
        scopes: ['read'],
        pkce: { challenge: 'c'.repeat(43), method: 'S256' },
        userSub: 'user-1',
      }),
      ...overrides,
    };
  }

  function pendingRecord(overrides: Partial<PendingAuthorizationRecord> = {}): PendingAuthorizationRecord {
    return {
      ...store.createPendingRecord({
        clientId: 'client-1',
        redirectUri: 'https://app.example.com/cb',
        scopes: ['read'],
        pkce: { challenge: 'c'.repeat(43), method: 'S256' },
      }),
      ...overrides,
    };
  }

  function refreshRecord(overrides: Partial<RefreshTokenRecord> = {}): RefreshTokenRecord {
    return {
      ...store.createRefreshTokenRecord({ clientId: 'client-1', userSub: 'user-1', scopes: ['read'] }),
      ...overrides,
    };
  }

  /** Write a row as 1.13 did: named by the value it holds. */
  async function writeLegacy(storage: StorageAdapter, name: string, record: { expiresAt: number }): Promise<void> {
    const ttlSeconds = Math.max(1, Math.ceil((record.expiresAt - Date.now()) / 1000));
    await storage.set(`oauth:${name}`, JSON.stringify(record), { ttlSeconds });
  }

  describe('rows named by their value', () => {
    it('reads no code, pending authorization or refresh token stored under its old name', async () => {
      const code = codeRecord();
      const pending = pendingRecord();
      const refresh = refreshRecord();
      await writeLegacy(adapter, `code:${code.code}`, code);
      await writeLegacy(adapter, `pending:${pending.id}`, pending);
      await writeLegacy(adapter, `refresh:${refresh.token}`, refresh);

      expect(await store.getAuthorizationCode(code.code)).toBeNull();
      expect(await store.getPendingAuthorization(pending.id)).toBeNull();
      expect(await store.getRefreshToken(refresh.token)).toBeNull();
    });

    it('redeems no code and rotates no refresh token stored under its old name, and leaves the rows to expire', async () => {
      const code = codeRecord();
      const refresh = refreshRecord();
      await writeLegacy(adapter, `code:${code.code}`, code);
      await writeLegacy(adapter, `refresh:${refresh.token}`, refresh);

      await expect(store.markCodeUsed(code.code)).rejects.toThrow('already redeemed');
      await expect(store.rotateRefreshToken(refresh.token, refreshRecord())).rejects.toThrow('already rotated');
      await store.revokeRefreshToken(refresh.token);

      expect(await adapter.get(`oauth:code:${code.code}`)).toBe(JSON.stringify(code));
      expect(await adapter.get(`oauth:refresh:${refresh.token}`)).toBe(JSON.stringify(refresh));
      expect(await adapter.ttl(`oauth:refresh:${refresh.token}`)).toBeGreaterThan(0);
    });
  });

  describe('the key hash secret', () => {
    it('is the SQLite encryption secret, else the server secret, and none for a blank one', () => {
      const encrypted = { sqlite: { path: 'tokens.sqlite', encryption: { secret: 'sqlite-secret' } } };
      const bytes = new TextEncoder().encode(SECRET);

      expect(tokenStorageKeyHashSecret(encrypted, SECRET)).toBe('sqlite-secret');
      expect(tokenStorageKeyHashSecret({ sqlite: { path: 'tokens.sqlite' } }, SECRET)).toBe(SECRET);
      expect(tokenStorageKeyHashSecret({ redis: { host: 'localhost' } }, bytes)).toBe(bytes);
      expect(tokenStorageKeyHashSecret({ redis: { host: 'localhost' } }, '   ')).toBeUndefined();
      expect(tokenStorageKeyHashSecret({ redis: { host: 'localhost' } }, new Uint8Array(0))).toBeUndefined();
      expect(tokenStorageKeyHashSecret(undefined)).toBeUndefined();
    });

    it('finds a row another instance with the same secret stored', async () => {
      const refresh = refreshRecord();
      await store.storeRefreshToken(refresh);

      const sameSecret = new StorageAuthorizationStore(adapter, { keyHashSecret: new TextEncoder().encode(SECRET) });
      expect(await sameSecret.getRefreshToken(refresh.token)).toEqual(refresh);
    });

    it('does not find a row stored under another secret', async () => {
      const refresh = refreshRecord();
      await store.storeRefreshToken(refresh);

      const otherSecret = new StorageAuthorizationStore(adapter, {
        keyHashSecret: 'another-secret-of-at-least-32-bytes',
      });
      expect(await otherSecret.getRefreshToken(refresh.token)).toBeNull();
    });

    it('names rows under a fixed key without a secret, found again by a new instance', async () => {
      const unkeyed = new StorageAuthorizationStore(adapter);
      const refresh = refreshRecord();
      await unkeyed.storeRefreshToken(refresh);

      expect(await new StorageAuthorizationStore(adapter).getRefreshToken(refresh.token)).toEqual(refresh);
      expect((await adapter.keys('*')).filter((key) => key.includes(refresh.token))).toEqual([]);
    });
  });

  describe('a row name presented as a value', () => {
    /** The name a store gave the one row of `type`: what a listing of the keys shows. */
    async function rowName(type: string): Promise<string> {
      const keys = await adapter.keys(`oauth:${type}:*`);
      expect(keys).toHaveLength(1);
      return keys[0].slice(`oauth:${type}:`.length);
    }

    it('finds, rotates and revokes no refresh token', async () => {
      const refresh = refreshRecord();
      await store.storeRefreshToken(refresh);
      const name = await rowName('refresh');

      expect(await store.getRefreshToken(name)).toBeNull();
      await expect(store.rotateRefreshToken(name, refreshRecord())).rejects.toThrow('already rotated');
      await store.revokeRefreshToken(name);

      expect(await store.getRefreshToken(refresh.token)).toEqual(refresh);
      expect(await adapter.keys('oauth:refresh:*')).toHaveLength(1);
    });

    it('finds, redeems and deletes no code', async () => {
      const code = codeRecord();
      await store.storeAuthorizationCode(code);
      const name = await rowName('code');

      expect(await store.getAuthorizationCode(name)).toBeNull();
      await expect(store.markCodeUsed(name)).rejects.toThrow('already redeemed');
      await store.markCodeUsed(name, refreshRecord().token);
      await store.deleteAuthorizationCode(name);

      expect(await store.getAuthorizationCode(code.code)).toEqual(code);
    });

    it('finds and deletes no pending authorization', async () => {
      const pending = pendingRecord();
      await store.storePendingAuthorization(pending);
      const name = await rowName('pending');

      expect(await store.getPendingAuthorization(name)).toBeNull();
      await store.deletePendingAuthorization(name);

      expect(await store.getPendingAuthorization(pending.id)).toEqual(pending);
    });

    it('reads no row named by a value that holds another record, or none', async () => {
      const refresh = refreshRecord();
      await writeLegacy(adapter, 'refresh:another-value', refresh);
      await adapter.set('oauth:refresh:null-row', 'null');

      expect(await store.getRefreshToken('another-value')).toBeNull();
      await expect(store.rotateRefreshToken('another-value', refreshRecord())).rejects.toThrow('already rotated');
      expect(await store.getRefreshToken('null-row')).toBeNull();
      await expect(store.rotateRefreshToken('null-row', refreshRecord())).rejects.toThrow('already rotated');
    });
  });

  describe('two instances on one SQLite file', () => {
    let directory: string;

    beforeEach(async () => {
      directory = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-auth-legacy-rows-'));
    });

    afterEach(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    it('redeem a code once, and the second finds it used', async () => {
      const tokenStorage = {
        sqlite: {
          path: path.join(directory, 'tokens.sqlite'),
          encryption: { secret: 'sqlite-secret-of-32-bytes-min!!' },
        },
      };
      const first = await createTokenStorageAdapter(tokenStorage);
      const second = await createTokenStorageAdapter(tokenStorage);
      try {
        const stores = [first, second].map(
          (storage) => new StorageAuthorizationStore(storage, { keyHashSecret: SECRET }),
        );
        const code = codeRecord();
        await stores[0].storeAuthorizationCode(code);

        const results = await Promise.allSettled([
          stores[0].markCodeUsed(code.code),
          stores[1].markCodeUsed(code.code),
          stores[0].markCodeUsed(code.code),
          stores[1].markCodeUsed(code.code),
        ]);

        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        expect((await stores[1].getAuthorizationCode(code.code))?.used).toBe(true);
        expect((await second.keys('*')).filter((key) => key.includes(code.code))).toEqual([]);
      } finally {
        await first.disconnect();
        await second.disconnect();
      }
    });
  });
});
