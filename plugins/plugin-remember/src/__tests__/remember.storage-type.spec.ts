/**
 * `RememberPlugin.init({ type: 'storage', storage })`: memories in a `@frontmcp/utils` store, such as the Cloudflare
 * Durable Object store, which two isolates share.
 */
import 'reflect-metadata';

import {
  DurableObjectStorageAdapter,
  serveDurableObjectStorageCall,
  setWorkerBindings,
  type DurableObjectKeyValueStorage,
} from '@frontmcp/utils';

import type { RememberStoreInterface } from '../providers/remember-store.interface';
import RememberPlugin from '../remember.plugin';

function durableObjectNamespace() {
  const rows = new Map<string, unknown>();
  const storage: DurableObjectKeyValueStorage = {
    get: async (key) => structuredClone(rows.get(key)),
    put: async (key, value) => void rows.set(key, structuredClone(value)),
    delete: async (key) => rows.delete(key),
    list: async () => new Map(rows),
  };
  const adapter = new DurableObjectStorageAdapter(storage);
  return {
    rows,
    idFromName: (name: string) => name,
    get: () => ({ fetch: (request: Request) => serveDurableObjectStorageCall(adapter, request) }),
  };
}

async function storeOf(plugin: Parameters<typeof RememberPlugin.dynamicProviders>[0]): Promise<RememberStoreInterface> {
  const provider = RememberPlugin.dynamicProviders(plugin).find((entry) => entry.name === 'remember:store:storage') as {
    useFactory: () => Promise<RememberStoreInterface>;
  };
  return provider.useFactory();
}

afterEach(() => setWorkerBindings({}));

describe("RememberPlugin type: 'storage'", () => {
  it('keeps memories in the store it names, where another isolate reads them', async () => {
    const namespace = durableObjectNamespace();
    setWorkerBindings({ FRONTMCP_STORE: namespace });
    const options = { type: 'storage' as const, storage: { type: 'cloudflare-durable-object' as const } };
    const firstIsolate = await storeOf(options);
    const secondIsolate = await storeOf(options);

    await firstIsolate.setValue('remember:v2:session:abc:theme', { value: 'dark' }, 120);

    expect(await secondIsolate.getValue('remember:v2:session:abc:theme')).toEqual({ value: 'dark' });
    expect(await secondIsolate.keys('remember:v2:session:abc:*')).toEqual(['remember:v2:session:abc:theme']);
    expect([...namespace.rows.keys()]).toEqual(['remember:v2:session:abc:theme']);
  });

  it('connects the store once for the servers of one init()', async () => {
    const providers = RememberPlugin.dynamicProviders({ type: 'storage', storage: { type: 'memory' } });
    const factory = (
      providers.find((entry) => entry.name === 'remember:store:storage') as { useFactory: () => unknown }
    ).useFactory;

    expect(await factory()).toBe(await factory());
  });

  it('closes the shared store on shutdown, and a server started after that connects a new one', async () => {
    const providers = RememberPlugin.dynamicProviders({ type: 'storage', storage: { type: 'memory' } });
    const factory = (
      providers.find((entry) => entry.name === 'remember:store:storage') as {
        useFactory: () => Promise<RememberStoreInterface & { onShutdown(): Promise<void>; isOpen: boolean }>;
      }
    ).useFactory;
    const first = await factory();

    await first.onShutdown();

    expect(first.isOpen).toBe(false);
    const next = await factory();
    expect(next).not.toBe(first);
    expect(next.isOpen).toBe(true);
    await next.setValue('k', 'v');
    expect(await next.getValue('k')).toBe('v');
  });

  it('keeps the shared store open while another server of the same init() still holds it', async () => {
    const providers = RememberPlugin.dynamicProviders({ type: 'storage', storage: { type: 'memory' } });
    const factory = (
      providers.find((entry) => entry.name === 'remember:store:storage') as {
        useFactory: () => Promise<RememberStoreInterface & { onShutdown(): Promise<void>; isOpen: boolean }>;
      }
    ).useFactory;
    const first = await factory();
    const second = await factory();
    expect(second).toBe(first);

    await first.onShutdown();

    expect(second.isOpen).toBe(true);
    await second.setValue('k', 'v');
    expect(await second.getValue('k')).toBe('v');
    await second.onShutdown();
    expect(second.isOpen).toBe(false);
    expect(await factory()).not.toBe(first);
  });

  it('refuses type storage without the store it names', () => {
    expect(() => new RememberPlugin({ type: 'storage' } as never)).toThrow(
      "RememberPlugin type: 'storage' needs storage, the store to keep memories in",
    );
  });
});
