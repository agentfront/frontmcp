import { MemoryStorageAdapter, RedisStorageAdapter, UpstashStorageAdapter, type StorageAdapter } from '@frontmcp/utils';

import { authProvidersVaultStorageSchema, connectAuthProvidersVaultStorage } from '../auth-providers.storage';
import { authProvidersVaultOptionsSchema } from '../auth-providers.types';

describe('connectAuthProvidersVaultStorage', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['upstash', UpstashStorageAdapter, { upstash: { url: 'https://upstash.example', token: 'up-token' } }],
    ['redis', RedisStorageAdapter, { redis: { host: 'cache.internal', port: 6379 } }],
  ] as const)('connects a %s store, which the server closes', async (_name, adapterClass, config) => {
    const connect = jest.spyOn(adapterClass.prototype, 'connect').mockResolvedValue(undefined);

    const { storage, ownedByServer } = await connectAuthProvidersVaultStorage(config as never);

    expect(storage).toBeInstanceOf(adapterClass);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(ownedByServer).toBe(true);
  });

  it('connects a memory store', async () => {
    const { storage, ownedByServer } = await connectAuthProvidersVaultStorage('memory');

    expect(storage).toBeInstanceOf(MemoryStorageAdapter);
    expect(ownedByServer).toBe(true);
    await storage.disconnect();
  });

  it('uses an adapter it is given, and leaves closing it to its owner', async () => {
    const adapter: StorageAdapter = new MemoryStorageAdapter({ enableSweeper: false });

    const { storage, ownedByServer } = await connectAuthProvidersVaultStorage({ adapter });

    expect(storage).toBe(adapter);
    expect(ownedByServer).toBe(false);
  });
});

describe('authProvidersVault.storage schema', () => {
  it.each([
    ['memory', 'memory'],
    ['redis', { redis: { host: 'cache.internal' } }],
    ['upstash', { upstash: { url: 'https://upstash.example', token: 't', enablePubSub: false } }],
    ['sqlite', { sqlite: { path: '/var/lib/app/vault.sqlite' } }],
    ['adapter', { adapter: new MemoryStorageAdapter({ enableSweeper: false }) }],
  ])('accepts %s', (_name, storage) => {
    expect(authProvidersVaultStorageSchema.safeParse(storage).success).toBe(true);
  });

  it('keeps the adapter it is given', () => {
    const adapter = new MemoryStorageAdapter({ enableSweeper: false });

    const { storage } = authProvidersVaultOptionsSchema.parse({ storage: { adapter } });

    expect((storage as { adapter: StorageAdapter }).adapter).toBe(adapter);
  });

  it.each([
    ['an unknown backend', { mongo: { url: 'mongodb://db' } }],
    ['two backends at once', { redis: { host: 'cache.internal' }, sqlite: { path: '/tmp/vault.sqlite' } }],
    ['an object that is no StorageAdapter', { adapter: { get: () => null } }],
  ])('refuses %s', (_name, storage) => {
    expect(authProvidersVaultStorageSchema.safeParse(storage).success).toBe(false);
  });

  it('refuses a Vercel KV store, naming BC2-052 and the Upstash store to use instead', () => {
    const result = authProvidersVaultStorageSchema.safeParse({ vercelKv: { url: 'https://kv.example', token: 't' } });

    expect(result.error?.issues[0]?.message).toMatch(
      /authProvidersVault\.storage\.vercelKv is removed \(BC2-052\).*\{ upstash: \{ url, token \} \}/,
    );
  });

  it.each([
    ['an unknown backend', { mongo: { url: 'mongodb://db' } }],
    ['two backends at once', { redis: { host: 'cache.internal' }, sqlite: { path: '/tmp/vault.sqlite' } }],
    ['a string other than memory', 'redis'],
  ])('refuses %s when the vault connects it', async (_name, storage) => {
    await expect(connectAuthProvidersVaultStorage(storage as never)).rejects.toThrow();
  });

  it('checks the fields of a backend when the vault connects it, before building the store', async () => {
    const connect = jest.spyOn(RedisStorageAdapter.prototype, 'connect');

    await expect(connectAuthProvidersVaultStorage({ redis: {} } as never)).rejects.toMatchObject({
      name: 'ZodError',
      issues: [expect.objectContaining({ path: ['redis', 'host'] })],
    });
    expect(connect).not.toHaveBeenCalled();
    connect.mockRestore();
  });

  it('leaves storage unset by default', () => {
    expect(authProvidersVaultOptionsSchema.parse({}).storage).toBeUndefined();
  });
});
