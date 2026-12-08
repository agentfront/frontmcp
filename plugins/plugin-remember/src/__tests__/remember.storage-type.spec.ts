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

import { RememberStorageProvider } from '../providers/remember-storage.provider';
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

  type Lease = RememberStoreInterface & { onShutdown(): Promise<void>; isOpen: boolean };
  const leaseFactory = () => {
    const providers = RememberPlugin.dynamicProviders({ type: 'storage', storage: { type: 'memory' } });
    return (providers.find((entry) => entry.name === 'remember:store:storage') as { useFactory: () => Promise<Lease> })
      .useFactory;
  };

  it('connects the store once for the servers of one init(), each server with its own lease', async () => {
    const factory = leaseFactory();
    const first = await factory();
    const second = await factory();

    expect(second).not.toBe(first);
    await first.setValue('k', 'v');
    expect(await second.getValue('k')).toBe('v');
  });

  it('closes the shared store on shutdown, and a server started after that connects a new one', async () => {
    const factory = leaseFactory();
    const first = await factory();
    await first.setValue('k', 'v');

    await first.onShutdown();

    expect(first.isOpen).toBe(false);
    const next = await factory();
    expect(next.isOpen).toBe(true);
    expect(await next.getValue('k')).toBeUndefined();
    await next.setValue('k', 'w');
    expect(await next.getValue('k')).toBe('w');
  });

  it('keeps the shared store open while another server of the same init() still holds it', async () => {
    const factory = leaseFactory();
    const first = await factory();
    const second = await factory();

    await first.onShutdown();
    await first.onShutdown();

    expect(second.isOpen).toBe(true);
    await second.setValue('k', 'v');
    expect(await second.getValue('k')).toBe('v');
    await second.onShutdown();
    expect(second.isOpen).toBe(false);
  });

  it('gives a server started while the last lease closes the store a new store, never the closing one', async () => {
    const factory = leaseFactory();
    const first = await factory();
    const close = RememberStorageProvider.prototype.close;
    let finishClose: () => void = () => undefined;
    const closeHeld = new Promise<void>((resolve) => {
      finishClose = resolve;
    });
    const spy = jest.spyOn(RememberStorageProvider.prototype, 'close').mockImplementation(async function (
      this: RememberStorageProvider,
    ) {
      await closeHeld;
      return close.call(this);
    });

    const stopping = first.onShutdown();
    const starting = factory();
    finishClose();
    await stopping;
    const next = await starting;

    expect(next.isOpen).toBe(true);
    await next.setValue('k', 'v');
    expect(await next.getValue('k')).toBe('v');
    spy.mockRestore();
    await next.onShutdown();
  });

  it('refuses type storage without the store it names', () => {
    expect(() => new RememberPlugin({ type: 'storage' } as never)).toThrow(
      "RememberPlugin type: 'storage' needs storage, the store to keep memories in",
    );
  });
});
