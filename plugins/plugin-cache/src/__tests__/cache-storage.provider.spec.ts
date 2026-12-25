/**
 * `CachePlugin.init({ type: 'storage', storage })`: a cache on a `@frontmcp/utils` store, such as the Cloudflare KV
 * namespace, D1 database or Durable Object of a Worker.
 */
import 'reflect-metadata';

import { App, FrontMcpInstance, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';
import { setWorkerBindings, type CloudflareKvNamespace } from '@frontmcp/utils';

import { CachePluginConfigurationError } from '../cache.errors';
import CachePlugin from '../cache.plugin';
import CacheStorageProvider from '../providers/cache-storage.provider';

function kvNamespace(): CloudflareKvNamespace & { puts: Array<{ key: string; ttl?: number }> } {
  const values = new Map<string, string>();
  const puts: Array<{ key: string; ttl?: number }> = [];
  return {
    puts,
    get: async (key) => values.get(key) ?? null,
    put: async (key, value, options) => {
      values.set(key, value);
      puts.push({ key, ttl: options?.expirationTtl });
    },
    delete: async (key) => void values.delete(key),
    list: async () => ({ keys: [...values.keys()].map((name) => ({ name })), list_complete: true }),
  };
}

afterEach(() => setWorkerBindings({}));

describe('CacheStorageProvider', () => {
  it('keeps entries under its key prefix with their TTL, in the Worker KV binding', async () => {
    const kv = kvNamespace();
    setWorkerBindings({ FRONTMCP_KV: kv });
    const store = new CacheStorageProvider({ storage: { type: 'cloudflare-kv' }, defaultTTL: 3600 });

    await store.setValue('tool:k', { answer: 42 });
    await store.setValue('tool:short', 'text', 120);

    expect(await store.getValue('tool:k')).toEqual({ answer: 42 });
    expect(await store.getValue('tool:short')).toBe('text');
    expect(await store.getValue('missing', 'fallback')).toBe('fallback');
    expect(await store.exists('tool:k')).toBe(true);
    expect(kv.puts).toEqual([
      { key: 'cache:tool:k', ttl: 3600 },
      { key: 'cache:tool:short', ttl: 120 },
    ]);
    await store.delete('tool:k');
    expect(await store.exists('tool:k')).toBe(false);
  });

  it('gives a text that is no JSON as it is, as another writer of the namespace may have put it', async () => {
    const kv = kvNamespace();
    setWorkerBindings({ FRONTMCP_KV: kv });
    const store = new CacheStorageProvider({ storage: { type: 'cloudflare-kv' } });
    await kv.put('cache:tool:k', 'plain text');

    expect(await store.getValue('tool:k')).toBe('plain text');
  });

  it('reads back a string that looks like JSON as the string it stored', async () => {
    const store = new CacheStorageProvider({ storage: { type: 'memory' } });

    await store.setValue('numeric', '123');
    await store.setValue('truthy', 'true');
    await store.setValue('object', '{"a":1}');
    await store.setValue('null', null);

    expect(await store.getValue('numeric')).toBe('123');
    expect(await store.getValue('truthy')).toBe('true');
    expect(await store.getValue('object')).toBe('{"a":1}');
    expect(await store.getValue('null', 'fallback')).toBeNull();
    await store.close();
  });

  it('takes no lock on KV, which has no conditional write', () => {
    const store = new CacheStorageProvider({ storage: { type: 'cloudflare-kv' } });

    expect(store.acquireLock).toBeUndefined();
    expect(store.releaseLock).toBeUndefined();
  });

  it('takes a lock once on a store with conditional writes, and releases it only with its token', async () => {
    const store = new CacheStorageProvider({ storage: { type: 'memory' } });

    const token = await store.acquireLock?.('lock:k', 1500);
    expect(token).toEqual(expect.any(String));
    await expect(store.acquireLock?.('lock:k', 1500)).resolves.toBeUndefined();
    await store.releaseLock?.('lock:k', 'another-token');
    await expect(store.acquireLock?.('lock:k', 1500)).resolves.toBeUndefined();
    await store.releaseLock?.('lock:k', token as string);
    await expect(store.acquireLock?.('lock:k', 1500)).resolves.toEqual(expect.any(String));
    await store.close();
  });

  it('renews and reads generations', async () => {
    const store = new CacheStorageProvider({ storage: { type: 'memory' } });

    expect(await store.readGenerations(['gen:a', 'gen:b'])).toEqual([null, null]);
    await store.renewGenerations(['gen:a'], 60);
    const [first, second] = await store.readGenerations(['gen:a', 'gen:b']);
    expect(first).toEqual(expect.any(String));
    expect(second).toBeNull();
  });
});

describe("CachePlugin type: 'storage'", () => {
  it('builds one store for the servers of one init()', () => {
    const providers = CachePlugin.dynamicProviders({ type: 'storage', storage: { type: 'memory' } });
    const factory = (providers.find((entry) => entry.name === 'cache:storage') as { useFactory: () => unknown })
      .useFactory;

    expect(factory()).toBeInstanceOf(CacheStorageProvider);
    expect(factory()).toBe(factory());
  });

  it('answers the second call of a cached tool from the store, on a running server', async () => {
    let executions = 0;
    @Tool({ name: 'get_rate', description: 'Reads a rate', inputSchema: {}, cache: { ttl: 60 } })
    class GetRateTool extends ToolContext {
      async execute() {
        executions += 1;
        return { rate: 1.08, execution: executions };
      }
    }
    @App({
      name: 'rates',
      tools: [GetRateTool],
      plugins: [CachePlugin.init({ type: 'storage', storage: { type: 'memory' } })],
    })
    class RatesApp {}
    const server = await FrontMcpInstance.createDirect({
      info: { name: 'cache-on-storage', version: '1.0.0' },
      apps: [RatesApp],
      logging: { level: LogLevel.Off },
    });
    try {
      const first = await server.callTool('get_rate', {});
      const second = await server.callTool('get_rate', {});

      expect(first.structuredContent).toEqual({ rate: 1.08, execution: 1 });
      expect(second.structuredContent).toEqual({ rate: 1.08, execution: 1 });
      expect(executions).toBe(1);
    } finally {
      await server.dispose();
    }
  });

  it('refuses type storage without the store it names', () => {
    expect(() => new CachePlugin({ type: 'storage' } as never)).toThrow(CachePluginConfigurationError);
  });
});
