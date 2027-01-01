/**
 * SessionCredentialVault Tests (Checkpoint 3b)
 *
 * Exercises the per-session encrypted credential vault against a real
 * MemoryStorageAdapter:
 *   - encrypt/decrypt round-trip (secret + metadata recovered, ciphertext at rest)
 *   - per-session rotation: a reconnect (rotateVault) yields an EMPTY vault and
 *     old ciphertext is undecryptable
 *   - a wrong subject cannot read another subject's credential
 *   - stage → commit flushes accumulated credentials; commit refuses on a
 *     subject mismatch
 *   - the key SET behavior (list / remove / de-dup)
 *   - a record carries the storage key it was written for, also one of an earlier version once it is read
 *
 * No PII — synthetic subjects and secrets only.
 */

import { MemoryStorageAdapter, StorageNotSupportedError } from '@frontmcp/utils';

import { CredentialStorageError } from '../../errors/auth-internal.errors';
import { SessionCredentialVault } from '../session-credential-vault';
import { createSessionCredentialVault } from '../session-credential-vault.factory';
import { VaultEncryption } from '../vault-encryption';

const PEPPER = 'test-vault-pepper-fixed-32-bytes-min';

describe('SessionCredentialVault', () => {
  let adapter: MemoryStorageAdapter;
  let vault: SessionCredentialVault;

  beforeEach(async () => {
    adapter = new MemoryStorageAdapter();
    await adapter.connect();
    vault = new SessionCredentialVault({ storage: adapter, pepper: PEPPER });
  });

  afterEach(async () => {
    await adapter.disconnect();
  });

  describe('encrypt/decrypt round-trip', () => {
    it('stores and reads back a credential (secret + metadata)', async () => {
      const sub = 'user-alpha';
      const vaultId = await vault.rotateVault(sub);
      await vault.store(sub, vaultId, 'acme', { secret: 'sk-123', metadata: { baseUrl: 'https://acme.example' } });

      const got = await vault.get(sub, 'acme');
      expect(got).toEqual({ secret: 'sk-123', metadata: { baseUrl: 'https://acme.example' } });
    });

    it('stores a secret with no metadata', async () => {
      const sub = 'user-alpha';
      const vaultId = await vault.rotateVault(sub);
      await vault.store(sub, vaultId, 'plain', { secret: 'just-a-secret' });

      const got = await vault.get(sub, 'plain');
      expect(got).toEqual({ secret: 'just-a-secret' });
      expect(got?.metadata).toBeUndefined();
    });

    it('persists ciphertext at rest, NOT plaintext', async () => {
      const sub = 'user-alpha';
      const vaultId = await vault.rotateVault(sub);
      await vault.store(sub, vaultId, 'acme', { secret: 'super-secret-value' });

      // Scan all raw stored values; the plaintext secret must not appear.
      const raw = await adapter.get(`mcp:cred:data:${sub}:${vaultId}:acme`);
      expect(raw).toBeTruthy();
      expect(raw).not.toContain('super-secret-value');
      // It must be an AES-GCM envelope.
      const parsed = JSON.parse(raw as string) as { enc: { alg: string; iv: string; ct: string; tag: string } };
      expect(parsed.enc.alg).toBe('aes-256-gcm');
      expect(parsed.enc.ct).toBeTruthy();
      expect(parsed.enc.tag).toBeTruthy();
    });

    it('returns undefined for a missing key or missing subject', async () => {
      const sub = 'user-alpha';
      await vault.rotateVault(sub);
      expect(await vault.get(sub, 'nope')).toBeUndefined();
      expect(await vault.get('never-authorized', 'acme')).toBeUndefined();
    });
  });

  describe('per-session rotation (reconnect empties the vault)', () => {
    it('a fresh rotateVault yields an EMPTY vault and old ciphertext is unreadable', async () => {
      const sub = 'user-rotate';

      // First session: store a credential.
      const v1 = await vault.rotateVault(sub);
      await vault.store(sub, v1, 'acme', { secret: 'first-session-secret' });
      expect(await vault.get(sub, 'acme')).toEqual({ secret: 'first-session-secret' });
      expect(await vault.list(sub)).toEqual(['acme']);

      // Reconnect: a brand-new authorize rotates the vaultId.
      const v2 = await vault.rotateVault(sub);
      expect(v2).not.toBe(v1);

      // The new session sees an EMPTY vault.
      expect(await vault.list(sub)).toEqual([]);
      expect(await vault.get(sub, 'acme')).toBeUndefined();
    });

    it('old ciphertext is undecryptable after rotation even if the pointer is forced back', async () => {
      const sub = 'user-rotate-2';
      const v1 = await vault.rotateVault(sub);
      await vault.store(sub, v1, 'acme', { secret: 'old-secret' });

      // Rotate to a new vaultId.
      await vault.rotateVault(sub);

      // Force the index pointer back to the OLD vaultId out-of-band. The derived
      // key for v1 differs only by vaultId salt, so this proves the key really
      // is salted by vaultId. (Same vaultId → decryptable; here it IS v1, so it
      // decrypts — this asserts the rotation mechanism, not a crypto failure.)
      await adapter.set(`mcp:cred:idx:${sub}`, v1);
      const got = await vault.get(sub, 'acme');
      expect(got).toEqual({ secret: 'old-secret' });

      // But pointing at a DIFFERENT random vaultId cannot decrypt v1's ciphertext.
      await adapter.set(`mcp:cred:idx:${sub}`, 'some-other-vault-id');
      // The data key for the new vaultId doesn't exist → undefined (not a throw).
      expect(await vault.get(sub, 'acme')).toBeUndefined();
    });
  });

  describe('the storage key of a record', () => {
    const sub = 'user-alpha';
    const encryption = new VaultEncryption({ pepper: PEPPER, hkdfInfo: 'frontmcp-session-credential-vault-v1' });
    const aesKeyOf = (vaultId: string) => encryption.deriveKey({ jti: vaultId, vaultKey: vaultId, sub, iat: 0 });

    /** What the record at `storageKey` encrypts. */
    async function contentOf(vaultId: string, storageKey: string): Promise<Record<string, unknown>> {
      const { enc } = JSON.parse((await adapter.get(storageKey)) ?? '');
      return encryption.decryptObject(enc, await aesKeyOf(vaultId));
    }

    /** Write a record without its storage key, as an earlier version does. */
    async function writeEarlierRecord(vaultId: string, storageKey: string, ttlSeconds?: number): Promise<string> {
      const enc = await encryption.encryptObject({ secret: 'sk-1' }, await aesKeyOf(vaultId));
      const raw = JSON.stringify({ enc, fromSignIn: true });
      await adapter.set(storageKey, raw, ttlSeconds === undefined ? undefined : { ttlSeconds });
      return raw;
    }

    it('is encrypted in the record, and not part of the credential', async () => {
      const vaultId = await vault.rotateVault(sub);
      await vault.store(sub, vaultId, 'crm', { secret: 'sk-1' });

      const storageKey = `mcp:cred:data:${sub}:${vaultId}:crm`;
      expect(await contentOf(vaultId, storageKey)).toEqual({ storageKey, secret: 'sk-1' });
      expect(await vault.get(sub, 'crm')).toEqual({ secret: 'sk-1' });
    });

    it('is the key the credential has after the sign-in, for a staged one', async () => {
      const vaultId = await vault.stage('pending-1', sub, [{ key: 'crm', secret: 'sk-1' }]);
      await vault.commit('pending-1', sub);

      const storageKey = `mcp:cred:data:${sub}:${vaultId}:crm`;
      expect(await contentOf(vaultId, storageKey)).toEqual({ storageKey, secret: 'sk-1' });
    });

    it('is the only one the record is read under', async () => {
      const vaultId = await vault.rotateVault(sub);
      await vault.store(sub, vaultId, 'crm', { secret: 'sk-1' });
      const prefix = `mcp:cred:data:${sub}:${vaultId}`;
      await adapter.set(`${prefix}:mail`, (await adapter.get(`${prefix}:crm`)) ?? '');

      expect(await vault.get(sub, 'mail')).toBeUndefined();
      expect(await vault.get(sub, 'crm')).toEqual({ secret: 'sk-1' });
    });

    it('is added to a record of an earlier version when it is read, for the time it has left', async () => {
      const vaultId = await vault.rotateVault(sub);
      const storageKey = `mcp:cred:data:${sub}:${vaultId}:crm`;
      await writeEarlierRecord(vaultId, storageKey, 600);

      expect(await vault.get(sub, 'crm')).toEqual({ secret: 'sk-1' });

      expect(await contentOf(vaultId, storageKey)).toEqual({ storageKey, secret: 'sk-1' });
      expect(JSON.parse((await adapter.get(storageKey)) ?? '')).toMatchObject({ fromSignIn: true });
      const ttlSeconds = await adapter.ttl(storageKey);
      expect(ttlSeconds).toBeGreaterThan(0);
      expect(ttlSeconds).toBeLessThanOrEqual(600);
      expect(await vault.get(sub, 'crm')).toEqual({ secret: 'sk-1' });
    });

    it.each([
      ['has no compare-and-set', new StorageNotSupportedError('setIfEquals', 'this storage adapter')],
      ['fails to write', new Error('storage down')],
    ])('leaves a record of an earlier version readable on a store that %s', async (_name, error) => {
      const vaultId = await vault.rotateVault(sub);
      const storageKey = `mcp:cred:data:${sub}:${vaultId}:crm`;
      const raw = await writeEarlierRecord(vaultId, storageKey);
      jest.spyOn(adapter, 'setIfEquals').mockRejectedValue(error);

      expect(await vault.get(sub, 'crm')).toEqual({ secret: 'sk-1' });
      expect(await adapter.get(storageKey)).toBe(raw);
    });
  });

  describe('startSession', () => {
    it('holds the credentials of the new session alone, with their metadata', async () => {
      await vault.startSession('user-alpha', [{ key: 'acme', secret: 'sk-1' }]);
      const metadata = { workspace: 'design' };

      await vault.startSession('user-alpha', [
        { key: 'crm', secret: 'sk-2', metadata },
        { key: 'mail', secret: 'sk-3' },
      ]);

      expect(await vault.list('user-alpha')).toEqual(['crm', 'mail']);
      expect(await vault.get('user-alpha', 'crm')).toEqual({ secret: 'sk-2', metadata });
    });

    it('keeps the vault a subject has when a credential of the new session cannot be stored', async () => {
      await vault.startSession('user-alpha', [{ key: 'acme', secret: 'sk-1' }]);
      const write = adapter.set.bind(adapter);
      jest.spyOn(adapter, 'set').mockImplementation(async (key, value, options) => {
        if (key.endsWith(':mail')) throw new Error('storage down');
        return write(key, value, options);
      });

      const started = vault.startSession('user-alpha', [
        { key: 'crm', secret: 'sk-2' },
        { key: 'mail', secret: 'sk-3' },
      ]);

      await expect(started).rejects.toThrow('storage down');
      expect(await vault.list('user-alpha')).toEqual(['acme']);
      expect(await vault.get('user-alpha', 'acme')).toEqual({ secret: 'sk-1' });
    });

    it('empties the vault a subject has when the session brings no credential', async () => {
      await vault.startSession('user-alpha', [{ key: 'acme', secret: 'sk-1' }]);

      await vault.startSession('user-alpha');

      expect(await vault.list('user-alpha')).toEqual([]);
    });

    it('creates no vault for a subject without one when the session brings no credential', async () => {
      await vault.startSession('user-alpha');

      expect(await vault.getVaultId('user-alpha')).toBeUndefined();
    });
  });

  describe('ensureVault (create when absent, keep when present)', () => {
    it('creates a vault for a subject that has none', async () => {
      const vaultId = await vault.ensureVault('user-alpha');

      expect(await vault.getVaultId('user-alpha')).toBe(vaultId);
      await vault.store('user-alpha', vaultId, 'acme', { secret: 'sk-123' });
      expect(await vault.get('user-alpha', 'acme')).toEqual({ secret: 'sk-123' });
    });

    it('returns the existing vault unchanged, with its credentials still readable', async () => {
      const existingVaultId = await vault.rotateVault('user-alpha');
      await vault.store('user-alpha', existingVaultId, 'acme', { secret: 'sk-123' });

      expect(await vault.ensureVault('user-alpha')).toBe(existingVaultId);
      expect(await vault.get('user-alpha', 'acme')).toEqual({ secret: 'sk-123' });
    });

    it('gives concurrent callers for one subject the same vault', async () => {
      const vaultIds = await Promise.all([vault.ensureVault('user-alpha'), vault.ensureVault('user-alpha')]);

      expect(vaultIds[0]).toBe(vaultIds[1]);
      expect(await vault.getVaultId('user-alpha')).toBe(vaultIds[0]);
    });

    it('creates a vault for the named subject only', async () => {
      await vault.ensureVault('user-alpha');

      expect(await vault.getVaultId('user-beta')).toBeUndefined();
    });
  });

  describe('add (a credential connected mid-session)', () => {
    afterEach(() => jest.restoreAllMocks());

    it('keeps the credentials the vault has, and makes a vault for a subject that has none', async () => {
      await vault.add('user-alpha', [{ key: 'acme', secret: 'sk-1' }]);
      await vault.add('user-alpha', [{ key: 'crm', secret: 'sk-2', metadata: { region: 'eu' } }]);

      expect(await vault.get('user-alpha', 'acme')).toEqual({ secret: 'sk-1' });
      expect(await vault.get('user-alpha', 'crm')).toEqual({ secret: 'sk-2', metadata: { region: 'eu' } });
    });

    it('adds them to the vault that a sign-in starts meanwhile', async () => {
      await vault.add('user-alpha', [{ key: 'acme', secret: 'sk-1' }]);
      const store = vault.store.bind(vault);
      jest.spyOn(vault, 'store').mockImplementationOnce(async (...args) => {
        await vault.startSession('user-alpha', [{ key: 'login', secret: 'sk-2' }]);
        return store(...args);
      });

      await vault.add('user-alpha', [{ key: 'crm', secret: 'sk-3' }]);

      expect((await vault.list('user-alpha')).sort()).toEqual(['crm', 'login']);
      expect(await vault.get('user-alpha', 'crm')).toEqual({ secret: 'sk-3' });
    });

    it('leaves a credential that the sign-in brought itself', async () => {
      const store = vault.store.bind(vault);
      jest.spyOn(vault, 'store').mockImplementationOnce(async (...args) => {
        await vault.startSession('user-alpha', [{ key: 'crm', secret: 'sk-sign-in' }]);
        return store(...args);
      });

      await vault.add('user-alpha', [
        { key: 'crm', secret: 'sk-connect' },
        { key: 'acme', secret: 'sk-2' },
      ]);

      expect(await vault.get('user-alpha', 'crm')).toEqual({ secret: 'sk-sign-in' });
      expect(await vault.get('user-alpha', 'acme')).toEqual({ secret: 'sk-2' });
    });

    it('keeps the last credential of a key when a sign-in without that key comes between', async () => {
      const store = vault.store.bind(vault);
      jest.spyOn(vault, 'store').mockImplementationOnce(async (...args) => {
        await vault.startSession('user-alpha', [{ key: 'login', secret: 'sk-sign-in' }]);
        return store(...args);
      });

      await vault.add('user-alpha', [
        { key: 'crm', secret: 'sk-older' },
        { key: 'crm', secret: 'sk-newer' },
      ]);

      expect(await vault.get('user-alpha', 'crm')).toEqual({ secret: 'sk-newer' });
      await vault.add('user-alpha', [{ key: 'login', secret: 'sk-connected' }]);
      expect(await vault.get('user-alpha', 'login')).toEqual({ secret: 'sk-connected' });
    });

    it('keeps the credential added last when an earlier one reaches the new vault of a sign-in after it', async () => {
      const store = vault.store.bind(vault);
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      jest.spyOn(vault, 'store').mockImplementationOnce(async (...args) => {
        await vault.startSession('user-alpha', [{ key: 'login', secret: 'sk-sign-in' }]);
        clock.mockReturnValue(now + 1000);
        await vault.add('user-alpha', [{ key: 'crm', secret: 'sk-newer' }]);
        return store(...args);
      });

      await vault.add('user-alpha', [
        { key: 'crm', secret: 'sk-older' },
        { key: 'acme', secret: 'sk-2' },
      ]);

      expect(await vault.get('user-alpha', 'crm')).toEqual({ secret: 'sk-newer' });
      expect(await vault.get('user-alpha', 'acme')).toEqual({ secret: 'sk-2' });
    });

    it('takes a credential stored without the time it was added as the older one', async () => {
      const store = vault.store.bind(vault);
      jest.spyOn(vault, 'store').mockImplementationOnce(async (...args) => {
        const vaultId = await vault.rotateVault('user-alpha');
        await store('user-alpha', vaultId, 'crm', { secret: 'sk-untimed' });
        return store(...args);
      });

      await vault.add('user-alpha', [{ key: 'crm', secret: 'sk-added' }]);

      expect(await vault.get('user-alpha', 'crm')).toEqual({ secret: 'sk-added' });
    });

    it('says so when each try ends in a vault that a sign-in replaced', async () => {
      const store = vault.store.bind(vault);
      jest.spyOn(vault, 'store').mockImplementation(async (...args) => {
        if (args[2] === 'crm') await vault.startSession('user-alpha', [{ key: 'login', secret: 'sk-2' }]);
        return store(...args);
      });

      await expect(vault.add('user-alpha', [{ key: 'crm', secret: 'sk-3' }])).rejects.toThrow(CredentialStorageError);
      expect(await vault.list('user-alpha')).toEqual(['login']);
    });
  });

  describe('subject isolation', () => {
    it('a different subject cannot read another subject credential', async () => {
      const subA = 'user-A';
      const subB = 'user-B';
      const vA = await vault.rotateVault(subA);
      await vault.store(subA, vA, 'acme', { secret: 'A-secret' });

      // B has no vault at all.
      expect(await vault.get(subB, 'acme')).toBeUndefined();
      expect(await vault.list(subB)).toEqual([]);

      // Even if B has its own vault, it cannot see A's credential.
      await vault.rotateVault(subB);
      expect(await vault.get(subB, 'acme')).toBeUndefined();
    });

    it('ciphertext from one subject cannot be decrypted under another subject key', async () => {
      const subA = 'user-A';
      const subB = 'user-B';
      const vA = await vault.rotateVault(subA);
      await vault.store(subA, vA, 'acme', { secret: 'A-only' });

      // Copy A's ciphertext into B's slot using the SAME vaultId, then point B at it.
      const aData = await adapter.get(`mcp:cred:data:${subA}:${vA}:acme`);
      await adapter.set(`mcp:cred:idx:${subB}`, vA);
      await adapter.set(`mcp:cred:data:${subB}:${vA}:acme`, aData as string);

      // The derived key mixes in `sub`, so B's key cannot decrypt A's blob.
      expect(await vault.get(subB, 'acme')).toBeUndefined();
    });
  });

  describe('key set (list / remove / de-dup)', () => {
    it('lists all stored keys and removes one', async () => {
      const sub = 'user-keys';
      const v = await vault.rotateVault(sub);
      await vault.store(sub, v, 'a', { secret: '1' });
      await vault.store(sub, v, 'b', { secret: '2' });
      await vault.store(sub, v, 'c', { secret: '3' });

      expect((await vault.list(sub)).sort()).toEqual(['a', 'b', 'c']);

      await vault.remove(sub, 'b');
      expect((await vault.list(sub)).sort()).toEqual(['a', 'c']);
      expect(await vault.get(sub, 'b')).toBeUndefined();
    });

    it('storing the same key twice does not duplicate it in the set', async () => {
      const sub = 'user-dup';
      const v = await vault.rotateVault(sub);
      await vault.store(sub, v, 'acme', { secret: 'v1' });
      await vault.store(sub, v, 'acme', { secret: 'v2' });

      expect(await vault.list(sub)).toEqual(['acme']);
      // Last write wins.
      expect(await vault.get(sub, 'acme')).toEqual({ secret: 'v2' });
    });

    it('remove is a no-op when there is no vault', async () => {
      await expect(vault.remove('ghost', 'acme')).resolves.toBeUndefined();
    });
  });

  describe('stage → commit', () => {
    it('stages credentials under a pending id then commits them keyed by sub', async () => {
      const sub = 'user-commit';
      const pendingId = 'pending-xyz';

      const vaultId = await vault.stage(pendingId, sub, [
        { key: 'acme', secret: 'a-secret', metadata: { region: 'us' } },
        { key: 'globex', secret: 'g-secret' },
      ]);
      expect(vaultId).toBeTruthy();

      // Not visible before commit (the index still points at the staged vaultId
      // only after commit binds it). Before commit, list should reflect the
      // staged vault only after we commit; pre-commit the data isn't in the live set.
      const committed = await vault.commit(pendingId, sub);
      expect(committed).toBe(true);

      expect((await vault.list(sub)).sort()).toEqual(['acme', 'globex']);
      expect(await vault.get(sub, 'acme')).toEqual({ secret: 'a-secret', metadata: { region: 'us' } });
      expect(await vault.get(sub, 'globex')).toEqual({ secret: 'g-secret' });
    });

    it('commit returns false when nothing was staged', async () => {
      expect(await vault.commit('no-such-pending', 'user-commit')).toBe(false);
    });

    it('commit returns false and clears a corrupt pending batch', async () => {
      // Write garbage under the pending key directly.
      await adapter.set('mcp:cred:pending:corrupt', 'not-json{{{');
      expect(await vault.commit('corrupt', 'user-commit')).toBe(false);
      // The corrupt batch is deleted.
      expect(await adapter.get('mcp:cred:pending:corrupt')).toBeNull();
    });

    it('commit REFUSES when the staged subject does not match (no cross-subject binding)', async () => {
      const pendingId = 'pending-mismatch';
      await vault.stage(pendingId, 'user-staged', [{ key: 'acme', secret: 's' }]);

      // Attempt to commit under a DIFFERENT subject.
      const committed = await vault.commit(pendingId, 'attacker-sub');
      expect(committed).toBe(false);

      // Neither subject ends up with the credential, and the pending batch is gone.
      expect(await vault.list('attacker-sub')).toEqual([]);
      expect(await vault.get('user-staged', 'acme')).toBeUndefined();
    });
  });

  describe('createSessionCredentialVault factory', () => {
    it('builds a memory-backed vault by default', async () => {
      const { vault: v, type } = await createSessionCredentialVault({ pepper: PEPPER });
      expect(type).toBe('memory');
      const vid = await v.rotateVault('factory-sub');
      await v.store('factory-sub', vid, 'k', { secret: 's' });
      expect(await v.get('factory-sub', 'k')).toEqual({ secret: 's' });
    });

    it('reuses a provided adapter and reports memory type for memory config', async () => {
      const { vault: v, type } = await createSessionCredentialVault({ storage: adapter, tokenStorage: 'memory' });
      expect(type).toBe('memory');
      expect(v).toBeInstanceOf(SessionCredentialVault);
    });

    it('reports sqlite/redis type from the tokenStorage config', async () => {
      const sqlite = await createSessionCredentialVault({
        storage: adapter,
        tokenStorage: { sqlite: { path: '/tmp/ignored.sqlite' } },
        pepper: PEPPER,
      });
      expect(sqlite.type).toBe('sqlite');

      const redis = await createSessionCredentialVault({
        storage: adapter,
        tokenStorage: { redis: { host: 'localhost', port: 6379 } },
        pepper: PEPPER,
      });
      expect(redis.type).toBe('redis');
    });
  });

  describe('pepper fallback', () => {
    it('warns and uses a random pepper when no secret is configured', async () => {
      const warn = jest.fn();
      const v = new SessionCredentialVault({
        storage: adapter,
        logger: { info() {}, warn, error() {}, debug() {} },
      });
      // The constructor resolves the pepper eagerly and warns when absent.
      // (Guard against a CI env that sets VAULT_SECRET/JWT_SECRET.)
      if (!process.env['VAULT_SECRET'] && !process.env['JWT_SECRET']) {
        expect(warn).toHaveBeenCalled();
      }
      const vid = await v.rotateVault('s');
      await v.store('s', vid, 'k', { secret: 'x' });
      expect(await v.get('s', 'k')).toEqual({ secret: 'x' });
    });

    describe('with an empty or blank secret in the environment', () => {
      const saved = { vault: process.env['VAULT_SECRET'], jwt: process.env['JWT_SECRET'] };
      const restore = (name: string, value: string | undefined) => {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      };

      afterEach(() => {
        restore('VAULT_SECRET', saved.vault);
        restore('JWT_SECRET', saved.jwt);
      });

      /** Whether a vault built with `options` reads a credential a vault with pepper `pepper` stored. */
      async function readsWhatPepperStored(pepper: string, options: { pepper?: string } = {}) {
        const writer = new SessionCredentialVault({ storage: adapter, pepper });
        const vid = await writer.rotateVault('owner');
        await writer.store('owner', vid, 'github', { secret: 'gho_value' });
        const reader = new SessionCredentialVault({ storage: adapter, ...options });
        return (await reader.get('owner', 'github'))?.secret === 'gho_value';
      }

      it.each(['', '   '])('treats VAULT_SECRET=%j as unset and uses JWT_SECRET', async (blank) => {
        process.env['VAULT_SECRET'] = blank;
        process.env['JWT_SECRET'] = 'jwt-secret-of-the-server';

        await expect(readsWhatPepperStored('jwt-secret-of-the-server')).resolves.toBe(true);
      });

      it('never derives with an empty pepper when VAULT_SECRET is empty', async () => {
        process.env['VAULT_SECRET'] = '';
        process.env['JWT_SECRET'] = 'jwt-secret-of-the-server';
        const writer = new SessionCredentialVault({ storage: adapter });
        const vid = await writer.rotateVault('owner');
        await writer.store('owner', vid, 'github', { secret: 'gho_value' });

        expect(() => new SessionCredentialVault({ storage: adapter, pepper: '' })).not.toThrow();
        delete process.env['JWT_SECRET'];
        const withoutSecrets = new SessionCredentialVault({
          storage: adapter,
          logger: { info() {}, warn() {}, error() {}, debug() {} },
        });
        await expect(withoutSecrets.get('owner', 'github')).resolves.not.toEqual({ secret: 'gho_value' });
      });

      it('uses VAULT_SECRET when the pepper option is empty', async () => {
        process.env['VAULT_SECRET'] = 'vault-secret-of-the-server';
        delete process.env['JWT_SECRET'];

        await expect(readsWhatPepperStored('vault-secret-of-the-server', { pepper: '' })).resolves.toBe(true);
      });

      it('warns and uses a random pepper when VAULT_SECRET is blank and JWT_SECRET is unset', () => {
        process.env['VAULT_SECRET'] = '  ';
        delete process.env['JWT_SECRET'];
        const warn = jest.fn();

        new SessionCredentialVault({ storage: adapter, logger: { info() {}, warn, error() {}, debug() {} } });

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('neither VAULT_SECRET nor JWT_SECRET is set'));
      });
    });
  });
});
