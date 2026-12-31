/**
 * DcrClientRegistry with a token storage (#1478): a client registered through DCR is kept there, so the next
 * process on the same storage (a restart, another instance) knows it.
 */
import { MemoryStorageAdapter } from '@frontmcp/utils';

import { DcrClientRegistry, type RegisteredClient } from '../dcr-client.registry';

const REDIRECT = 'http://127.0.0.1:9876/cb';

function dynamicClient(id: string, opts: Partial<RegisteredClient> = {}): RegisteredClient {
  return {
    client_id: id,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    redirect_uris: [REDIRECT],
    client_name: 'Connector',
    scope: 'read',
    created_at: 1700000000,
    dev: true,
    ...opts,
  };
}

async function memoryStorage(): Promise<MemoryStorageAdapter> {
  const storage = new MemoryStorageAdapter();
  await storage.connect();
  return storage;
}

/** A registry on `storage`, as a process starting on it builds one. */
function registryOn(storage: MemoryStorageAdapter, config: ConstructorParameters<typeof DcrClientRegistry>[0] = {}) {
  const registry = new DcrClientRegistry(config);
  registry.useStore(storage);
  return registry;
}

async function registerAndPersist(registry: DcrClientRegistry, client: RegisteredClient): Promise<void> {
  expect(registry.register(client)).toBe(true);
  await registry.persist(client);
}

describe('DcrClientRegistry — clients kept in the token storage', () => {
  it('lets the next registry on the same storage load a client registered by the first', async () => {
    const storage = await memoryStorage();
    await registerAndPersist(registryOn(storage), dynamicClient('c1'));

    const restarted = registryOn(storage);
    expect(restarted.get('c1')).toBeUndefined();

    expect(await restarted.load('c1')).toEqual(dynamicClient('c1'));
    expect(restarted.get('c1')).toEqual(dynamicClient('c1'));
    expect(restarted.has('c1')).toBe(true);
  });

  it('loads a client registered at another instance of the server, or before clients named theirs, and no other', async () => {
    const storage = await memoryStorage();
    const registryOf = (serverName?: string) => {
      const registry = new DcrClientRegistry({});
      registry.useStore(storage, { serverName });
      return registry;
    };
    await registerAndPersist(registryOf('desk'), dynamicClient('of-the-desk'));
    await registerAndPersist(registryOf(), dynamicClient('without-a-name'));

    expect(await registryOf('desk').load('of-the-desk')).toEqual(dynamicClient('of-the-desk'));
    expect(await registryOf('support').load('of-the-desk')).toBeUndefined();
    expect(await registryOf('support').load('without-a-name')).toEqual(dynamicClient('without-a-name'));
  });

  it('finds nothing for a client no registry registered', async () => {
    const registry = registryOn(await memoryStorage());
    expect(await registry.load('never-registered')).toBeUndefined();
    expect(registry.has('never-registered')).toBe(false);
  });

  it('keeps clients in memory only without a store, as before', async () => {
    const storage = await memoryStorage();
    const first = new DcrClientRegistry();
    await registerAndPersist(first, dynamicClient('c1'));

    expect(await storage.keys()).toEqual([]);
    expect(await new DcrClientRegistry().load('c1')).toBeUndefined();
    expect(await first.load('c1')).toEqual(dynamicClient('c1'));
  });

  it('stores a confidential client with a digest of its secret, which still verifies it after a restart', async () => {
    const storage = await memoryStorage();
    const secret = 'dcr-minted-secret-value';
    await registerAndPersist(
      registryOn(storage),
      dynamicClient('conf', { token_endpoint_auth_method: 'client_secret_post', client_secret: secret }),
    );

    const raw = await storage.get('oauth:client:conf');
    expect(raw).not.toBeNull();
    expect(raw).not.toContain(secret);
    expect(JSON.parse(raw ?? '{}')).not.toHaveProperty('client_secret');

    const restarted = registryOn(storage);
    const loaded = await restarted.load('conf');
    expect(loaded?.client_secret).toBeUndefined();
    expect(restarted.verifyClientSecret('conf', secret)).toBe('ok');
    expect(restarted.verifyClientSecret('conf', 'wrong-secret')).toBe('invalid');
    expect(restarted.verifyClientSecret('conf', undefined)).toBe('invalid');
  });

  it('keeps a client for a refresh token lifetime, and for another one after each token grant', async () => {
    const storage = await memoryStorage();
    const registry = new DcrClientRegistry();
    registry.useStore(storage, { ttlSeconds: 600 });
    await registerAndPersist(registry, dynamicClient('c1'));
    expect(await storage.ttl('oauth:client:c1')).toBeGreaterThan(590);

    await storage.expire('oauth:client:c1', 5);
    await registry.touch('c1');
    expect(await storage.ttl('oauth:client:c1')).toBeGreaterThan(590);
  });

  it('keeps a client for another lifetime after a token grant, even when a load for another client dropped it', async () => {
    const storage = await memoryStorage();
    const first = registryOn(storage);
    for (const id of ['a', 'b']) await registerAndPersist(first, dynamicClient(id));

    const restarted = new DcrClientRegistry({ maxDynamicClients: 1 });
    restarted.useStore(storage, { ttlSeconds: 600 });
    await restarted.load('a');
    await storage.expire('oauth:client:a', 5);
    // Another grant's load, while this grant runs, drops `a` from memory.
    await restarted.load('b');
    expect(restarted.has('a')).toBe(false);

    await restarted.touch('a');

    expect(await storage.ttl('oauth:client:a')).toBeGreaterThan(590);
  });

  it.each([
    ['another server registered', 'desk', 'support', false],
    ['this server registered, and memory lost', 'desk', 'desk', true],
    ['was registered before clients named their server', undefined, 'support', true],
  ])(
    'a token grant to a client that %s: renewed only by its server',
    async (_client, registeredAt, grantedAt, renewed) => {
      const storage = await memoryStorage();
      const registryOf = (serverName?: string) => {
        const registry = new DcrClientRegistry({});
        registry.useStore(storage, { serverName, ttlSeconds: 600 });
        return registry;
      };
      await registerAndPersist(registryOf(registeredAt), dynamicClient('c1'));
      await storage.expire('oauth:client:c1', 60);

      await registryOf(grantedAt).touch('c1');

      const ttl = await storage.ttl('oauth:client:c1');
      expect(ttl).toBeGreaterThan(renewed ? 590 : 0);
      expect(ttl).toBeLessThanOrEqual(renewed ? 600 : 60);
    },
  );

  it('keeps a registration no token was issued to for an hour, and for a refresh token lifetime after a grant', async () => {
    const storage = await memoryStorage();
    const registry = registryOn(storage);
    await registerAndPersist(registry, dynamicClient('c1'));
    expect(await storage.ttl('oauth:client:c1')).toBeLessThanOrEqual(3600);
    expect(await storage.ttl('oauth:client:c1')).toBeGreaterThan(3590);

    await registry.touch('c1');

    expect(await storage.ttl('oauth:client:c1')).toBeGreaterThan(30 * 24 * 3600 - 10);
  });

  it('writes a client again on a token grant when the store no longer has it', async () => {
    const storage = await memoryStorage();
    const registry = registryOn(storage);
    expect(registry.register(dynamicClient('c1'))).toBe(true);

    await registry.touch('c1');

    expect(await registryOn(storage).load('c1')).toEqual(dynamicClient('c1'));
  });

  it('never writes a pre-registered client to the store', async () => {
    const storage = await memoryStorage();
    const registry = registryOn(storage, { clients: [{ clientId: 'seeded', redirectUris: [REDIRECT] }] });

    const seeded = registry.get('seeded');
    if (seeded) await registry.persist(seeded);
    await registry.touch('seeded');

    expect(await storage.keys()).toEqual([]);
    expect(registry.get('seeded')?.preRegistered).toBe(true);
  });

  it('finds no client when the store cannot be read, and says so', async () => {
    const storage = await memoryStorage();
    await registerAndPersist(registryOn(storage), dynamicClient('c1'));
    const onError = jest.fn();
    const restarted = new DcrClientRegistry();
    restarted.useStore(storage, { onError });
    jest.spyOn(storage, 'get').mockRejectedValueOnce(new Error('store down'));

    expect(await restarted.load('c1')).toBeUndefined();
    expect(onError).toHaveBeenCalledWith('read', expect.objectContaining({ message: 'store down' }));
    expect(await restarted.load('c1')).toEqual(dynamicClient('c1'));
  });

  it('keeps a client in memory when the store cannot be written, and says so', async () => {
    const storage = await memoryStorage();
    const onError = jest.fn();
    const registry = new DcrClientRegistry();
    registry.useStore(storage, { onError });
    jest.spyOn(storage, 'set').mockRejectedValueOnce(new Error('store down'));

    await registerAndPersist(registry, dynamicClient('c1'));

    expect(onError).toHaveBeenCalledWith('write', expect.objectContaining({ message: 'store down' }));
    expect(registry.get('c1')).toEqual(dynamicClient('c1'));
  });

  it('does not count clients read from the store toward the dynamic-client cap in memory', async () => {
    const storage = await memoryStorage();
    const first = registryOn(storage, { maxDynamicClients: 4 });
    await registerAndPersist(first, dynamicClient('a'));
    await registerAndPersist(first, dynamicClient('b'));

    const restarted = registryOn(storage, { maxDynamicClients: 2 });
    await restarted.load('a');
    await restarted.load('b');

    expect(restarted.register(dynamicClient('c'))).toBe(true);
    expect(restarted.register(dynamicClient('d'))).toBe(true);
    expect(['a', 'b', 'c', 'd'].filter((id) => restarted.has(id))).toEqual(['a', 'b', 'c', 'd']);
  });

  it('takes at most the cap of registrations an hour into a storage that several processes share', async () => {
    const storage = await memoryStorage();
    const first = registryOn(storage, { maxDynamicClients: 2 });
    const second = registryOn(storage, { maxDynamicClients: 2 });
    await registerAndPersist(first, dynamicClient('a'));
    await registerAndPersist(first, dynamicClient('b'));

    expect(second.register(dynamicClient('c'))).toBe(true);
    expect(await second.persist(dynamicClient('c'))).toBe(false);
    expect(second.has('c')).toBe(false);
    expect(await storage.exists('oauth:client:c')).toBe(false);

    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60 * 1000);
    try {
      expect(second.register(dynamicClient('d'))).toBe(true);
      expect(await second.persist(dynamicClient('d'))).toBe(true);
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('counts no refused registration against the cap of a later hour', async () => {
    const storage = await memoryStorage();
    const registry = registryOn(storage, { maxDynamicClients: 2 });
    const now = Date.now();
    const at = (hours: number) => jest.spyOn(Date, 'now').mockReturnValue(now + hours * 60 * 60 * 1000);
    try {
      await registerAndPersist(registry, dynamicClient('a'));
      await registerAndPersist(registry, dynamicClient('b'));
      at(1);
      for (const id of ['c', 'd']) {
        expect(registry.register(dynamicClient(id))).toBe(true);
        expect(await registry.persist(dynamicClient(id))).toBe(false);
      }

      at(2);
      expect(registry.register(dynamicClient('e'))).toBe(true);
      expect(await registry.persist(dynamicClient('e'))).toBe(true);
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('writes no row into the shared storage when the count cannot be taken, and keeps the client here', async () => {
    const storage = await memoryStorage();
    const onError = jest.fn();
    const registry = new DcrClientRegistry({ maxDynamicClients: 2 });
    registry.useStore(storage, { onError });
    jest.spyOn(storage, 'incr').mockRejectedValueOnce(new Error('store down'));

    await registerAndPersist(registry, dynamicClient('c1'));

    expect(registry.get('c1')).toEqual(dynamicClient('c1'));
    expect(await storage.exists('oauth:client:c1')).toBe(false);
    expect(onError).toHaveBeenCalledWith('write', expect.objectContaining({ message: 'store down' }));
  });

  it('takes back the count of a registration whose row could not be written', async () => {
    const storage = await memoryStorage();
    const first = registryOn(storage, { maxDynamicClients: 1 });
    jest.spyOn(storage, 'set').mockRejectedValueOnce(new Error('store down'));
    await registerAndPersist(first, dynamicClient('a'));

    const second = registryOn(storage, { maxDynamicClients: 1 });
    expect(second.register(dynamicClient('b'))).toBe(true);
    expect(await second.persist(dynamicClient('b'))).toBe(true);
  });

  it('holds at most the cap of clients read from the store, and reads a dropped one again', async () => {
    const storage = await memoryStorage();
    const first = registryOn(storage);
    for (const id of ['a', 'b', 'c']) await registerAndPersist(first, dynamicClient(id));

    const restarted = registryOn(storage, { maxDynamicClients: 2 });
    for (const id of ['a', 'b', 'c']) await restarted.load(id);

    expect(['a', 'b', 'c'].filter((id) => restarted.has(id))).toEqual(['b', 'c']);
    expect(await restarted.load('a')).toEqual(dynamicClient('a'));
  });

  describe('a stored client is held to the registration rules', () => {
    async function storedRow(
      row: Record<string, unknown>,
      config: ConstructorParameters<typeof DcrClientRegistry>[0] = {},
    ) {
      const storage = await memoryStorage();
      const { dev: _dev, ...stored } = dynamicClient('c1');
      await storage.set('oauth:client:c1', JSON.stringify({ ...stored, ...row }));
      return registryOn(storage, config).load('c1');
    }

    it('loads a stored client that /oauth/register accepts', async () => {
      expect(await storedRow({})).toEqual(dynamicClient('c1'));
    });

    it.each<[string, Record<string, unknown>]>([
      ['a redirect URI that is not loopback', { redirect_uris: ['https://elsewhere.example/cb'] }],
      ['redirect_uris that is not a list', { redirect_uris: REDIRECT }],
      ['no redirect URI', { redirect_uris: [] }],
      ['a client_name over 256 characters', { client_name: 'A'.repeat(257) }],
      ['a scope over 1024 characters', { scope: 'a'.repeat(1025) }],
      ['an auth method the server does not support', { token_endpoint_auth_method: 'private_key_jwt' }],
      ['no authorization_code grant', { grant_types: ['refresh_token'] }],
      ['no created_at', { created_at: undefined }],
    ])('finds no client for a stored row with %s', async (_label, row) => {
      expect(await storedRow(row)).toBeUndefined();
    });

    it('applies the redirect allowlist when one is configured', async () => {
      const allowlist = { allowedRedirectUris: ['https://*.desk.example.com/cb'] };

      expect(await storedRow({ redirect_uris: ['https://app.desk.example.com/cb'] }, allowlist)).toBeDefined();
      expect(await storedRow({}, allowlist)).toBeUndefined();
    });

    it('finds no client for a row that is not JSON', async () => {
      const storage = await memoryStorage();
      await storage.set('oauth:client:c1', 'not json');

      expect(await registryOn(storage).load('c1')).toBeUndefined();
    });
  });
});
