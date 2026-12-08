/**
 * The vault's per-caller index (#1674): `revokeAllCredentials()` and `deleteUser()` find a caller's credentials through
 * it and the registered providers' names, without listing keys by pattern, on every store with sets.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { SqliteStorageAdapter } from '@frontmcp/storage-sqlite';
import { MemoryStorageAdapter, StorageNotSupportedError, type StorageAdapter } from '@frontmcp/utils';

import { AuthProvidersVault, type AuthProvidersVaultStorageOptions } from '../auth-providers.vault';

const bearer = (token: string) => ({ type: 'bearer' as const, token });
const alice = { user: { sub: 'alice' }, sessionId: 's1' };

type StoreCase = { name: string; open: () => Promise<{ storage: StorageAdapter; close: () => Promise<void> }> };

const stores: StoreCase[] = [
  {
    name: 'memory',
    open: async () => {
      const storage = new MemoryStorageAdapter({ enableSweeper: false });
      await storage.connect();
      return { storage, close: () => storage.disconnect() };
    },
  },
  {
    name: 'SQLite',
    open: async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-index-'));
      const storage = new SqliteStorageAdapter({ path: path.join(dir, 'vault.sqlite'), ttlCleanupIntervalMs: 0 });
      await storage.connect();
      return {
        storage,
        close: async () => {
          await storage.disconnect();
          fs.rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  },
];

describe.each(stores)('the credential index on $name', ({ open }) => {
  let storage: StorageAdapter;
  let close: () => Promise<void>;

  beforeEach(async () => {
    ({ storage, close } = await open());
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await close();
  });

  const vaultOf = (options: AuthProvidersVaultStorageOptions = {}) =>
    new AuthProvidersVault(storage, { pepper: 'vault-index-spec', ...options });

  async function storeAlices(vault: AuthProvidersVault): Promise<void> {
    await vault.storeCredential('s1', 'crm', bearer('crm'), 'user', 'alice');
    await vault.storeCredential('s1', 'jira', bearer('jira'), 'user', 'alice');
    await vault.storeCredential('s1', 'notes', bearer('notes'), 'session');
    await vault.storeCredential('s2', 'notes', bearer('other session'), 'session');
  }

  it('revokes all of a caller and deletes a user without listing keys by pattern', async () => {
    const vault = vaultOf();
    await storeAlices(vault);
    await vault.storeCredential('s3', 'wiki', bearer('wiki'), 'user', 'alice');
    const keys = jest.spyOn(storage, 'keys');

    expect((await vault.revokeAllCredentials('s1', 'alice', alice)).sort()).toEqual(['crm', 'jira', 'notes', 'wiki']);
    await vault.storeCredential('s4', 'crm', bearer('again'), 'user', 'alice');
    expect(await vault.deleteUser({ sub: 'alice' })).toEqual(['crm']);

    expect(keys).not.toHaveBeenCalled();
    expect(await vault.getCredential('s2', 'notes', 'session')).toEqual(bearer('other session'));
    expect(await vault.getAllCredentials('s1', undefined, 'alice')).toEqual([]);
  });

  it('keeps the index as long as the longest credential, and drops a revoked one from it', async () => {
    const vault = vaultOf();
    await vault.storeCredential('s1', 'crm', bearer('crm'), 'user', 'alice', 60_000);
    await vault.storeCredential('s1', 'jira', bearer('jira'), 'user', 'alice', 600_000);
    const [indexKey] = (await storage.keys('authproviders:*')).filter((key) => key.endsWith('#index'));

    expect(((await storage.ttl(indexKey)) ?? 0) > 590).toBe(true);
    expect((await storage.setMembers?.(indexKey))?.sort()).toEqual(['crm', 'jira']);
    await vault.revokeCredential('s1', 'jira', 'user', 'alice', alice);
    expect(await storage.setMembers?.(indexKey)).toEqual(['crm']);
  });

  it('finds a credential kept before the index through the registered providers, or once it is read', async () => {
    await storeAlices(vaultOf());
    await storage.mdelete((await storage.keys('authproviders:*')).filter((key) => key.endsWith('#index')));

    const vault = vaultOf({ knownProviders: () => ['crm'] });
    expect(await vault.getCredential('s1', 'notes', 'session')).toEqual(bearer('notes'));

    expect((await vault.revokeAllCredentials('s1', 'alice', alice)).sort()).toEqual(['crm', 'notes']);
    expect(await vault.getCredential('s1', 'jira', 'user', 'alice')).toEqual(bearer('jira'));
  });

  it('indexes a credential before writing it, and keeps no named connection it cannot index', async () => {
    const vault = vaultOf({ knownProviders: () => ['crm'] });
    const sets = storage as Required<StorageAdapter>;
    const addToSet = jest.spyOn(sets, 'addToSet');
    const set = jest.spyOn(storage, 'set');

    await vault.storeCredential('s1', 'crm:home', bearer('home'), 'user', 'alice');
    expect(addToSet.mock.invocationCallOrder[0]).toBeLessThan(set.mock.invocationCallOrder[0]);

    addToSet.mockRejectedValueOnce(new Error('index unavailable'));
    await expect(vault.storeCredential('s1', 'crm:work', bearer('work'), 'user', 'alice')).rejects.toThrow();
    expect(await vault.getCredential('s1', 'crm:work', 'user', 'alice')).toBeNull();

    addToSet.mockRejectedValueOnce(new Error('index unavailable'));
    await vault.storeCredential('s1', 'crm', bearer('default'), 'user', 'alice');
    expect((await vault.revokeAllCredentials('s1', 'alice', alice)).sort()).toEqual(['crm']);
    expect(await vault.getAllCredentials('s1', 'user', 'alice')).toEqual([]);
  });

  it('keeps a named connection indexed when a revocation overlaps its write', async () => {
    const vault = vaultOf({ knownProviders: () => ['crm'] });
    const set = storage.set.bind(storage);
    let overlapped = false;
    jest.spyOn(storage, 'set').mockImplementation(async (key, value, options) => {
      if (!overlapped && key.endsWith(':crm:home')) {
        overlapped = true;
        await vault.revokeCredential('s1', 'crm:home', 'user', 'alice', alice);
      }
      return set(key, value, options);
    });

    await vault.storeCredential('s1', 'crm:home', bearer('home'), 'user', 'alice');
    jest.restoreAllMocks();

    expect(overlapped).toBe(true);
    expect(await vault.revokeAllCredentials('s1', 'alice', alice)).toEqual(['crm']);
    expect(await vault.getCredential('s1', 'crm:home', 'user', 'alice')).toBeNull();
  });

  it('finds every credential kept before the index with legacyKeyScan, and indexes none it does not need', async () => {
    await storeAlices(vaultOf());
    await storage.mdelete((await storage.keys('authproviders:*')).filter((key) => key.endsWith('#index')));

    const revoked = await vaultOf({ legacyKeyScan: true }).revokeAllCredentials('s1', 'alice', alice);

    expect(revoked.sort()).toEqual(['crm', 'jira', 'notes']);
  });
});

describe('the credential index on a store without sets', () => {
  it('lists the caller by key pattern, as 1.x did', async () => {
    const memory = new MemoryStorageAdapter({ enableSweeper: false });
    await memory.connect();
    const unsupported = () => Promise.reject(new StorageNotSupportedError('addToSet', 'spec'));
    const storage = Object.assign(Object.create(memory) as StorageAdapter, {
      addToSet: unsupported,
      removeFromSet: unsupported,
      setMembers: unsupported,
    });
    const vault = new AuthProvidersVault(storage, { pepper: 'vault-index-spec' });
    await vault.storeCredential('s1', 'crm', bearer('crm'), 'user', 'alice');
    const keys = jest.spyOn(memory, 'keys');

    expect(await vault.revokeAllCredentials('s1', 'alice', alice)).toEqual(['crm']);
    expect(keys).toHaveBeenCalledWith(expect.stringMatching(/^authproviders:user:[0-9a-f]+:\*$/));
    expect(await memory.keys('*')).not.toContainEqual(expect.stringContaining('#index'));
    await memory.disconnect();
  });
});
