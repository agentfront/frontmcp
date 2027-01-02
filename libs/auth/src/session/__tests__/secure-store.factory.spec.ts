/**
 * createSecureStore factory tests (#470).
 *
 * Exercises the secure-store backend selection from `auth.secureStore` config:
 *   - undefined / 'memory' → encrypted in-memory backend, user scope
 *   - object form without backing → encrypted memory backend honoring scope/ttl
 *   - { backend } → the custom backend used as-is (kind 'custom')
 *   - reuse of a supplied StorageAdapter for built-in backings
 *   - explicit encryption.pepper overrides the factory pepper
 *
 * The sqlite/redis paths are covered by token-storage.factory.spec.ts (the same
 * createTokenStorageAdapter is reused); here we verify the mapping + memory.
 */

import { MemoryStorageAdapter } from '@frontmcp/utils';

import { type SecureStoreBackend } from '../secure-store';
import { createSecureStore } from '../secure-store.factory';
import { VaultEncryption } from '../vault-encryption';

describe('createSecureStore', () => {
  it('defaults to an encrypted in-memory backend with user scope (undefined config)', async () => {
    const resolved = await createSecureStore({ config: undefined, pepper: 'p-32-bytes-minimum-aaaaaaaaaaaa' });
    expect(resolved.kind).toBe('memory');
    expect(resolved.scope).toBe('user');
    expect(resolved.ttlMs).toBeUndefined();
    // Round-trips through the encrypted backend.
    await resolved.backend.set('u:ns', 'k', 'v');
    expect(await resolved.backend.get('u:ns', 'k')).toBe('v');
  });

  it("treats 'memory' string the same as undefined", async () => {
    const resolved = await createSecureStore({ config: 'memory', pepper: 'p-32-bytes-minimum-aaaaaaaaaaaa' });
    expect(resolved.kind).toBe('memory');
    expect(resolved.scope).toBe('user');
  });

  it('honors scope and ttlMs from an object-form config', async () => {
    const resolved = await createSecureStore({
      config: { scope: 'session', ttlMs: 30_000 },
      pepper: 'p-32-bytes-minimum-aaaaaaaaaaaa',
    });
    expect(resolved.kind).toBe('memory');
    expect(resolved.scope).toBe('session');
    expect(resolved.ttlMs).toBe(30_000);
  });

  it('uses a custom backend as-is (kind custom), ignoring pepper/adapter', async () => {
    const calls: string[] = [];
    const custom: SecureStoreBackend = {
      get: async () => {
        calls.push('get');
        return null;
      },
      set: async () => {
        calls.push('set');
      },
      delete: async () => {
        calls.push('delete');
        return false;
      },
      list: async () => {
        calls.push('list');
        return [];
      },
    };
    const resolved = await createSecureStore({ config: { backend: custom, scope: 'global' } });
    expect(resolved.kind).toBe('custom');
    expect(resolved.scope).toBe('global');
    expect(resolved.backend).toBe(custom);
    await resolved.backend.get('ns', 'k');
    expect(calls).toEqual(['get']);
  });

  it.each([
    [{ sqlite: { path: '' } }, 'secureStore.sqlite.path'],
    [{ redis: { port: 6379 } }, 'secureStore.redis.host'],
    [{ backend: { get: async () => null } }, 'secureStore.backend must implement'],
  ])('refuses %j at startup instead of opening a store it cannot use', async (config, message) => {
    await expect(createSecureStore({ config: config as never })).rejects.toThrow(
      expect.objectContaining({
        name: 'SecureStoreConfigError',
        code: 'SECURE_STORE_CONFIG_INVALID',
        message: expect.stringContaining(message),
      }),
    );
  });

  it('keeps values under the default keys, or alone under the keyPrefix of the config', async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.connect();
    const defaultKeys = { keyPrefix: 'mcp:secret:desk:', earlierKeyPrefix: 'mcp:secret:' };
    const storeWith = (config: object) =>
      createSecureStore({ config, pepper: 'p-32-bytes-minimum-aaaaaaaaaaaa', storage: adapter, defaultKeys });
    const byDefault = await storeWith({});
    const chosen = await storeWith({ keyPrefix: 'acme:' });

    await chosen.backend.set('ns', 'token', 'chosen');
    await (await storeWith({ keyPrefix: 'mcp:secret:' })).backend.set('ns', 'token', 'earlier');

    expect(await byDefault.backend.get('ns', 'token')).toBe('earlier');
    expect(await chosen.backend.get('ns', 'token')).toBe('chosen');
    await chosen.backend.delete('ns', 'token');
    expect(await chosen.backend.get('ns', 'token')).toBeNull();
    expect((await adapter.keys('*')).filter((key) => key.startsWith('acme:data'))).toEqual([]);
    await adapter.disconnect();
  });

  it('refuses a config that names more than one backing', async () => {
    await expect(
      createSecureStore({ config: { sqlite: { path: '/tmp/secrets.sqlite' }, backend: {} } as never }),
    ).rejects.toThrow(
      expect.objectContaining({
        name: 'SecureStoreConfigError',
        message: expect.stringContaining('secureStore takes one backing, not sqlite and backend'),
      }),
    );
  });

  it('reuses a supplied StorageAdapter for a built-in backing', async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.connect();
    const resolved = await createSecureStore({
      config: 'memory',
      pepper: 'p-32-bytes-minimum-aaaaaaaaaaaa',
      storage: adapter,
    });
    await resolved.backend.set('u:ns', 'k', 'v');
    // The value is encrypted in the SUPPLIED adapter.
    expect(await adapter.get('mcp:secret:data:u:ns:k')).toBeTruthy();
    await adapter.disconnect();
  });

  it('closes the in-memory storage it opened, and leaves a supplied one to its owner (#821)', async () => {
    const disconnect = jest.spyOn(MemoryStorageAdapter.prototype, 'disconnect');
    try {
      const owned = await createSecureStore({ config: 'memory', pepper: 'p-32-bytes-minimum-aaaaaaaaaaaa' });
      await owned.close?.();
      expect(disconnect).toHaveBeenCalledTimes(1);

      const supplied = new MemoryStorageAdapter();
      await supplied.connect();
      const borrowed = await createSecureStore({ config: 'memory', storage: supplied });
      expect(borrowed.close).toBeUndefined();
      await supplied.disconnect();
    } finally {
      disconnect.mockRestore();
    }
  });

  it('refuses a sqlite or redis backing without a pepper, before using its storage', async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.connect();
    const set = jest.spyOn(adapter, 'set');

    await expect(
      createSecureStore({ config: { redis: { host: 'localhost', port: 6379 } }, storage: adapter }),
    ).rejects.toThrow(
      expect.objectContaining({
        name: 'SecureStoreConfigError',
        message: expect.stringContaining('the redis backing encrypts the secrets with a pepper, and none was given'),
      }),
    );
    await expect(
      createSecureStore({ config: { sqlite: { path: '/tmp/secrets.sqlite' } }, pepper: '  ', storage: adapter }),
    ).rejects.toThrow('the sqlite backing encrypts the secrets with a pepper, and none was given');
    expect(set).not.toHaveBeenCalled();
    await adapter.disconnect();
  });

  it('encrypts the memory backing with a random pepper when none is given', async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.connect();
    const writer = await createSecureStore({ config: 'memory', pepper: '', storage: adapter });
    const reader = await createSecureStore({ config: 'memory', pepper: '', storage: adapter });

    await writer.backend.set('u:ns', 'k', 'secret');

    expect(await writer.backend.get('u:ns', 'k')).toBe('secret');
    expect(await reader.backend.get('u:ns', 'k')).toBeNull();
    await adapter.disconnect();
  });

  it('hands encryption.earlierValues to the built-in backing', async () => {
    const storage = new MemoryStorageAdapter();
    await storage.connect();
    const encryption = new VaultEncryption({
      pepper: 'factory-pepper-32-bytes-minimum-aa',
      hkdfInfo: 'frontmcp-secure-store-v1',
    });
    const key = await encryption.deriveKey({ jti: 'ns', vaultKey: 'ns', sub: 'ns', iat: 0 });
    await storage.set('mcp:secret:data:ns:token', JSON.stringify({ enc: await encryption.encrypt('kept', key) }));

    const config = { encryption: { earlierValues: 'rewrite' as const } };
    const { backend } = await createSecureStore({ config, pepper: 'factory-pepper-32-bytes-minimum-aa', storage });
    expect(await backend.get('ns', 'token')).toBe('kept');
  });

  it('explicit encryption.pepper isolates from the factory pepper', async () => {
    const adapter = new MemoryStorageAdapter();
    await adapter.connect();
    const withConfigPepper = await createSecureStore({
      config: { encryption: { pepper: 'config-pepper-32-bytes-minimum-aa' } },
      pepper: 'factory-pepper-32-bytes-minimum-aa',
      storage: adapter,
    });
    await withConfigPepper.backend.set('u:ns', 'k', 'secret');

    // A backend built with the FACTORY pepper (no config override) cannot read it.
    const withFactoryPepper = await createSecureStore({
      config: 'memory',
      pepper: 'factory-pepper-32-bytes-minimum-aa',
      storage: adapter,
    });
    expect(await withFactoryPepper.backend.get('u:ns', 'k')).toBeNull();
    await adapter.disconnect();
  });
});
