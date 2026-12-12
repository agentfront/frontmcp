/**
 * `type: 'storage'` stores insert where a key is absent and compare-and-set (#1870) on the storages that do so in one
 * step, so the one-time reindex runs there and a refused write puts the previous index entry back in one step. On a
 * storage that checks and then writes, such as the filesystem, they have neither.
 */
import 'reflect-metadata';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CloudflareDurableObjectStorageAdapter,
  createMemoryStorage,
  createRootStorage,
  DurableObjectStorageAdapter,
  FileSystemStorageAdapter,
  serveDurableObjectStorageCall,
  type DurableObjectKeyValueStorage,
} from '@frontmcp/utils';

import { RememberStorageProvider, SharedRememberStorage } from '../providers/remember-storage.provider';

async function memoryStore(defaultTTLSeconds?: number) {
  const storage = createMemoryStorage();
  await storage.connect();
  const store = new RememberStorageProvider({ storageInstance: storage, namespace: 'remember', defaultTTLSeconds });
  await store.initialize();
  return { storage, store };
}

/** A Durable Object namespace with one instance, over a map, as the Worker-side adapter reaches it. */
function durableObjectNamespace() {
  const rows = new Map<string, unknown>();
  const storage: DurableObjectKeyValueStorage = {
    get: async (key) => structuredClone(rows.get(key)),
    put: async (key, value) => void rows.set(key, structuredClone(value)),
    delete: async (key) => rows.delete(key),
    list: async () => new Map([...rows].map(([key, value]) => [key, structuredClone(value)])),
  };
  const instance = new DurableObjectStorageAdapter(storage);
  return {
    idFromName: (name: string) => name,
    get: () => ({ fetch: (request: Request) => serveDurableObjectStorageCall(instance, request) }),
  };
}

describe('RememberStorageProvider conditional writes', () => {
  it('inserts only where the key is absent, and tells which call created it', async () => {
    const { storage, store } = await memoryStore();

    await expect(store.setIfAbsent?.('marker', { at: 1 }, 60)).resolves.toBe(true);
    await expect(store.setIfAbsent?.('marker', { at: 2 }, 60)).resolves.toBe(false);

    await expect(store.getValue('marker')).resolves.toEqual({ at: 1 });
    expect(await storage.ttl('remember:marker')).toBeGreaterThan(0);
    await storage.disconnect();
  });

  it('says no to a second insert of the very same value', async () => {
    const { storage, store } = await memoryStore();

    await expect(store.setIfAbsent?.('marker', 'same')).resolves.toBe(true);
    await expect(store.setIfAbsent?.('marker', 'same')).resolves.toBe(false);
    await storage.disconnect();
  });

  it('has both on a Durable Object storage, whose adapter inserts in one step', async () => {
    const adapter = new CloudflareDurableObjectStorageAdapter({ namespace: durableObjectNamespace() });
    const storage = createRootStorage(adapter);
    await storage.connect();
    const store = new RememberStorageProvider({ storageInstance: storage });
    await store.initialize();

    await expect(store.setIfAbsent?.('marker', 'v', 60)).resolves.toBe(true);
    await expect(store.setIfAbsent?.('marker', 'v', 60)).resolves.toBe(false);
    await expect(store.replaceIfEquals?.('marker', 'v', 'w')).resolves.toBe(true);
    await expect(store.getValue('marker')).resolves.toBe('w');
  });

  it('lets exactly one of two racing inserts create the key', async () => {
    const { storage, store } = await memoryStore();

    const created = await Promise.all([store.setIfAbsent?.('slot', 'first'), store.setIfAbsent?.('slot', 'second')]);

    expect(created.filter(Boolean)).toHaveLength(1);
    await storage.disconnect();
  });

  it("gives an insert without a TTL the store's default TTL", async () => {
    const { storage, store } = await memoryStore(30);

    await store.setIfAbsent?.('marker', 'value');

    const ttl = await storage.ttl('remember:marker');
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30);
    await storage.disconnect();
  });

  it("replaces a value only while it holds the expected one, with the storage's own compare-and-set", async () => {
    const { storage, store } = await memoryStore();
    const namespaced = (store as unknown as { storage: { setIfEquals: (...args: unknown[]) => unknown } }).storage;
    const compareAndSet = jest.spyOn(namespaced, 'setIfEquals');
    await store.setValue('entry', { v: 1 });

    await expect(store.replaceIfEquals?.('entry', { v: 2 }, { v: 3 })).resolves.toBe(false);
    await expect(store.replaceIfEquals?.('entry', { v: 1 }, { v: 3 }, 60)).resolves.toBe(true);

    await expect(store.getValue('entry')).resolves.toEqual({ v: 3 });
    expect(compareAndSet.mock.calls).toEqual([
      ['entry', '{"v":2}', '{"v":3}', undefined],
      ['entry', '{"v":1}', '{"v":3}', { ttlSeconds: 60 }],
    ]);
    await storage.disconnect();
  });

  it('has neither on a storage that checks, then writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'remember-conditional-'));
    try {
      const storage = createRootStorage(new FileSystemStorageAdapter({ baseDir: dir }));
      await storage.connect();
      const store = new RememberStorageProvider({ storageInstance: storage });
      await store.initialize();

      expect(store.setIfAbsent).toBeUndefined();
      expect(store.replaceIfEquals).toBeUndefined();
      await storage.disconnect();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('are on the lease each server of one init() holds', async () => {
    const lease = await new SharedRememberStorage({ storage: { type: 'memory' } }).lease();

    await expect(lease.setIfAbsent?.('marker', 'value')).resolves.toBe(true);
    await expect(lease.replaceIfEquals?.('marker', 'value', 'next')).resolves.toBe(true);

    await expect(lease.getValue('marker')).resolves.toBe('next');
    await lease.close();
  });
});
