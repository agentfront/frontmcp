/**
 * The Durable Object store: the Worker-side adapter sends each call to one instance, which runs it on its storage.
 */
import { createStorage } from '../../factory';
import { setWorkerBindings } from '../cloudflare-bindings';
import {
  CloudflareDurableObjectStorageAdapter,
  DurableObjectStorageAdapter,
  DurableObjectStoreCallError,
  serveDurableObjectStorageCall,
  type DurableObjectKeyValueStorage,
} from '../cloudflare-durable-object';

function fakeStorage(): DurableObjectKeyValueStorage {
  const rows = new Map<string, unknown>();
  return {
    get: async (key) => structuredClone(rows.get(key)),
    put: async (key, value) => void rows.set(key, structuredClone(value)),
    delete: async (key) => rows.delete(key),
    list: jest.fn(
      async ({ prefix = '' } = {}) =>
        new Map(
          [...rows].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key, structuredClone(value)]),
        ),
    ),
  };
}

/** A namespace whose instances are made on first use, one per name, as Cloudflare does. */
function fakeNamespace() {
  const instances = new Map<string, DurableObjectStorageAdapter>();
  return {
    instances,
    idFromName: jest.fn((name: string) => name),
    get: jest.fn((id: unknown) => {
      const name = String(id);
      if (!instances.has(name)) instances.set(name, new DurableObjectStorageAdapter(fakeStorage()));
      const adapter = instances.get(name) as DurableObjectStorageAdapter;
      return { fetch: (request: Request) => serveDurableObjectStorageCall(adapter, request) };
    }),
  };
}

afterEach(() => setWorkerBindings({}));

describe('CloudflareDurableObjectStorageAdapter', () => {
  it('runs every call in the instance frontmcp-store of the Worker binding FRONTMCP_STORE', async () => {
    const namespace = fakeNamespace();
    setWorkerBindings({ FRONTMCP_STORE: namespace });
    const firstIsolate = await createStorage({ type: 'cloudflare-durable-object' });
    const secondIsolate = await createStorage({ type: 'cloudflare-durable-object' });

    await firstIsolate.set('rate:1', '0', { ttlSeconds: 60 });
    expect(await secondIsolate.incr('rate:1')).toBe(1);
    expect(await firstIsolate.ttl('rate:1')).toBe(60);
    expect(namespace.idFromName).toHaveBeenCalledWith('frontmcp-store');
    expect([...namespace.instances.keys()]).toEqual(['frontmcp-store']);
  });

  it('inserts where a key is absent in the instance, and says which call did', async () => {
    const adapter = new CloudflareDurableObjectStorageAdapter({ namespace: fakeNamespace() });

    const inserted = await Promise.all([adapter.setIfAbsent('lock', 'a'), adapter.setIfAbsent('lock', 'b')]);

    expect(inserted.filter(Boolean)).toHaveLength(1);
    expect(await adapter.setIfAbsent('lock', 'c', { ttlSeconds: 30 })).toBe(false);
    expect(await adapter.get('lock')).toBe(inserted[0] ? 'a' : 'b');
  });

  it('keeps stores with other instance names apart', async () => {
    const namespace = fakeNamespace();
    const tasks = new CloudflareDurableObjectStorageAdapter({ namespace, name: 'tasks' });
    const limits = new CloudflareDurableObjectStorageAdapter({ namespace, name: 'limits' });

    await tasks.set('k', 'task');
    expect(await limits.get('k')).toBeNull();
    expect(await tasks.get('k')).toBe('task');
  });

  it('reads the entries under the prefix of a pattern only', async () => {
    const storage = fakeStorage();
    const adapter = new DurableObjectStorageAdapter(storage);
    await adapter.mset(['q:alice:1', 'q:alice:2', 'q:bob:1', '*:1'].map((key) => ({ key, value: '1' })));

    expect((await adapter.keys('q:alice:*')).sort()).toEqual(['q:alice:1', 'q:alice:2']);
    expect(await adapter.keys('\\*:?')).toEqual(['*:1']);
    expect(await adapter.keys('*:1')).toHaveLength(3);
    expect(await adapter.count()).toBe(4);
    expect(jest.mocked(storage.list).mock.calls).toEqual([
      [{ prefix: 'q:alice:' }],
      [{ prefix: '*:' }],
      [undefined],
      [undefined],
    ]);
  });

  it('lets one of many concurrent compare-and-sets win', async () => {
    const adapter = new CloudflareDurableObjectStorageAdapter({ namespace: fakeNamespace() });
    await adapter.set('task', 'working');

    const outcomes = await Promise.all(
      ['completed', 'failed', 'cancelled'].map((status) => adapter.setIfEquals('task', 'working', status)),
    );

    expect(outcomes.filter(Boolean)).toHaveLength(1);
  });

  it('gives a replaced value the TTL passed with the compare-and-set', async () => {
    const adapter = new CloudflareDurableObjectStorageAdapter({ namespace: fakeNamespace() });
    await adapter.set('task', 'working');

    expect(await adapter.setIfEquals('task', 'working', 'cancelled', { ttlSeconds: 45 })).toBe(true);
    expect(await adapter.ttl('task')).toBe(45);
    expect(await adapter.setIfEquals('task', 'cancelled', 'done')).toBe(true);
    expect(await adapter.ttl('task')).toBe(-1);
  });

  it('reports a call the instance refused with its operation and error', async () => {
    const adapter = new CloudflareDurableObjectStorageAdapter({ namespace: fakeNamespace() });
    await adapter.set('text', 'abc');

    await expect(adapter.incr('text')).rejects.toThrow(DurableObjectStoreCallError);
    await expect(adapter.incr('text')).rejects.toThrow(/Durable Object store incr failed .*not an integer/);
  });

  it('names a missing binding, and pings false without it', async () => {
    const adapter = new CloudflareDurableObjectStorageAdapter({ binding: 'LIMITS' });

    expect(await adapter.ping()).toBe(false);
    await expect(adapter.get('k')).rejects.toThrow(
      'durable-object: the Worker has no binding "LIMITS". Declare it in wrangler.toml ([[durable_objects.bindings]])',
    );
  });

  it('names a binding of another kind', async () => {
    setWorkerBindings({ FRONTMCP_STORE: 'a string var' });

    await expect(new CloudflareDurableObjectStorageAdapter().get('k')).rejects.toThrow(
      `the Worker's binding "FRONTMCP_STORE" is not a [[durable_objects.bindings]] binding`,
    );
  });
});

describe('serveDurableObjectStorageCall', () => {
  it('refuses a body that is not JSON, and a call that is not a storage operation', async () => {
    const adapter = new DurableObjectStorageAdapter(fakeStorage());

    const notJson = await serveDurableObjectStorageCall(
      adapter,
      new Request('https://s/', { method: 'POST', body: 'x' }),
    );
    const notOperation = await serveDurableObjectStorageCall(
      adapter,
      new Request('https://s/', { method: 'POST', body: JSON.stringify({ op: 'disconnect', args: [] }) }),
    );

    expect(notJson.status).toBe(400);
    expect(await notJson.json()).toEqual({ error: { name: 'TypeError', message: 'The store call is not JSON.' } });
    expect(notOperation.status).toBe(400);
  });
});
