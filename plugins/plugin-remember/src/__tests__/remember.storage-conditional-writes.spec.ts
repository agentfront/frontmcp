/**
 * `type: 'storage'` stores insert where a key is absent and compare-and-set (#1870) on the storages that do so in one
 * step, so the one-time reindex runs there and a refused write puts the previous index entry back in one step. On a
 * storage that checks and then writes, such as the filesystem, they have neither.
 */
import 'reflect-metadata';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FrontMcpContext } from '@frontmcp/sdk';
import {
  CloudflareDurableObjectStorageAdapter,
  createMemoryStorage,
  createRootStorage,
  DurableObjectStorageAdapter,
  FileSystemStorageAdapter,
  MemoryStorageAdapter,
  serveDurableObjectStorageCall,
  StorageNotSupportedError,
  type DurableObjectKeyValueStorage,
} from '@frontmcp/utils';

import { RememberAccessor } from '../providers/remember-accessor.provider';
import { ownerIndex } from '../providers/remember-owner-index';
import { RememberStorageProvider, SharedRememberStorage } from '../providers/remember-storage.provider';
import { RememberQuotaExceededError } from '../remember.errors';
import type { RememberPluginOptions } from '../remember.types';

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

  it('puts the previous index entry back when the adapter inserts in one step but refuses compare-and-set', async () => {
    class InsertOnlyAdapter extends MemoryStorageAdapter {
      override async setIfEquals(): Promise<boolean> {
        throw new StorageNotSupportedError('setIfEquals', 'insert-only');
      }
    }
    const storage = createRootStorage(new InsertOnlyAdapter({ enableSweeper: false }));
    await storage.connect();
    const store = new RememberStorageProvider({ storageInstance: storage, namespace: '' });
    await store.initialize();
    const options = {
      type: 'storage',
      keyPrefix: 'remember:',
      encryption: { enabled: false },
      skipLegacyPurge: true,
      quota: { maxBytes: 400 },
    } as RememberPluginOptions;
    const alice = {
      sessionId: 'session-a',
      authInfo: { sessionId: 'session-a', clientId: 'alice', extra: { sub: 'alice' } },
    } as unknown as FrontMcpContext;
    const accessor = new RememberAccessor(store, alice, options);
    await accessor.set('draft', 'first', { ttl: 60 });
    const [[indexKey, before]] = await ownerIndex(store, 'remember:', 'user:alice');

    await expect(accessor.set('draft', 'x'.repeat(1000))).rejects.toBeInstanceOf(RememberQuotaExceededError);

    expect([...(await ownerIndex(store, 'remember:', 'user:alice')).values()]).toEqual([before]);
    await expect(accessor.get('draft')).resolves.toBe('first');
    const ttl = await storage.ttl(indexKey);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
    await storage.disconnect();
  });

  it('keeps the slot taken while it puts the previous entry back, on an adapter that refuses compare-and-set', async () => {
    class InsertOnlyAdapter extends MemoryStorageAdapter {
      override async setIfEquals(): Promise<boolean> {
        throw new StorageNotSupportedError('setIfEquals', 'insert-only');
      }
    }
    const storage = createRootStorage(new InsertOnlyAdapter({ enableSweeper: false }));
    await storage.connect();
    const store = new RememberStorageProvider({ storageInstance: storage, namespace: '' });
    await store.initialize();
    const limits = {
      type: 'storage',
      keyPrefix: 'remember:',
      encryption: { enabled: false },
      skipLegacyPurge: true,
      quota: { maxEntries: 1, maxBytes: 400 },
    } as RememberPluginOptions;
    const alice = {
      sessionId: 'session-a',
      authInfo: { sessionId: 'session-a', clientId: 'alice', extra: { sub: 'alice' } },
    } as unknown as FrontMcpContext;
    const other = new RememberAccessor(store, alice, limits);
    await other.set('x', 'first');
    const [before] = (await ownerIndex(store, 'remember:', 'user:alice')).values();
    const isIndexKey = (key: string) => key.includes(':v2:owner:');
    let indexWrites = 0;
    let raced = false;
    const otherKeyLands = async (key: string) => {
      if (raced || !isIndexKey(key)) return;
      raced = true;
      await other.set('y', 'second').catch(() => undefined);
    };
    const racing = Object.create(store) as RememberStorageProvider;
    racing.setValue = async (key: string, value: unknown, ttlSeconds?: number) => {
      if (isIndexKey(key) && ++indexWrites > 1) await otherKeyLands(key);
      return store.setValue(key, value, ttlSeconds);
    };
    Object.defineProperty(racing, 'setIfAbsent', {
      value: async (key: string, value: unknown, ttlSeconds?: number) => {
        await otherKeyLands(key);
        return store.setIfAbsent?.(key, value, ttlSeconds);
      },
    });

    await expect(new RememberAccessor(racing, alice, limits).set('x', 'x'.repeat(1000))).rejects.toBeInstanceOf(
      RememberQuotaExceededError,
    );

    expect(raced).toBe(true);
    await expect(other.get('y')).resolves.toBeUndefined();
    await expect(other.get('x')).resolves.toBe('first');
    expect([...(await ownerIndex(store, 'remember:', 'user:alice')).values()]).toEqual([before]);
    await storage.disconnect();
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
