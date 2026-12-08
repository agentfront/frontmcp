import * as path from 'path';

import {
  createMemoryStorage,
  createStorage,
  DurableObjectStorageAdapter,
  serveDurableObjectStorageCall,
} from '@frontmcp/utils';

import {
  createMemoryTaskStore,
  createTaskStore,
  resolvesToUpstashTaskBackend,
  TaskStoreNotSupportedError,
} from '../task-store.factory';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  return { ...actual, createStorage: jest.fn(actual.createStorage) };
});

jest.mock('@frontmcp/storage-sqlite', () => ({
  SqliteTaskStore: jest.fn().mockImplementation(() => ({ kind: 'sqlite-task-store' })),
}));

/** A memory storage that reports another backend, as a connected Redis store would. */
function storageReportingAs(backendName: string, prefix: string) {
  const storage = createMemoryStorage({ prefix });
  Object.defineProperty(storage.root, 'backendName', { value: backendName });
  return storage;
}

describe('task-store.factory', () => {
  it('createMemoryTaskStore returns a usable memory-backed store', async () => {
    const { store, type, storage } = createMemoryTaskStore({ keyPrefix: 'test:mem:' });
    expect(type).toBe('memory');
    await storage!.connect();
    const now = Date.now();
    await store.create({
      taskId: 'fact-1',
      sessionId: 's',
      status: 'working',
      createdAt: new Date(now).toISOString(),
      lastUpdatedAt: new Date(now).toISOString(),
      ttlMs: 60_000,
      expiresAt: now + 60_000,
      request: { method: 'tools/call', params: {} },
    });
    const read = await store.get('fact-1', 's');
    expect(read?.taskId).toBe('fact-1');
    await store.destroy?.();
    await storage!.disconnect();
  });

  it('createTaskStore auto-detects memory in the default environment', async () => {
    const { type } = await createTaskStore({ keyPrefix: 'test:auto:' });
    expect(type).toBe('memory');
  });

  it('createTaskStore hands every SQLite option, busyTimeoutMs included, to SqliteTaskStore', async () => {
    const { SqliteTaskStore } = jest.requireMock<{ SqliteTaskStore: jest.Mock }>('@frontmcp/storage-sqlite');
    const { type } = await createTaskStore({
      sqlite: { path: '/tmp/tasks.sqlite', walMode: false, ttlCleanupIntervalMs: 1000, busyTimeoutMs: 40 },
    });
    expect(type).toBe('sqlite');
    expect(SqliteTaskStore).toHaveBeenCalledWith(
      expect.objectContaining({
        path: '/tmp/tasks.sqlite',
        walMode: false,
        ttlCleanupIntervalMs: 1000,
        busyTimeoutMs: 40,
      }),
    );
  });

  it('resolves @frontmcp/storage-sqlite to its source, so the mock above applies whether or not it is built', () => {
    expect(require.resolve('@frontmcp/storage-sqlite')).toBe(
      path.resolve(__dirname, '../../../../../storage-sqlite/src/index.ts'),
    );
  });

  describe('every form of the redis option (#1035)', () => {
    const connection = { host: 'cache.internal', port: 6379, password: undefined, db: 0, tls: false };

    it.each([
      [{ url: 'redis://:secret@cache.internal:6380/2' }, { port: 6380, password: 'secret', db: 2 }],
      [{ url: 'rediss://cache.internal' }, { tls: true }],
      [
        { provider: 'redis' as const, url: 'redis://cache.internal/1', password: 'secret' },
        { password: 'secret', db: 1 },
      ],
      [
        { provider: 'redis' as const, host: 'cache.internal', port: 6380, db: 2 },
        { port: 6380, db: 2 },
      ],
      [
        { host: 'cache.internal', password: 'secret', tls: true },
        { password: 'secret', tls: true },
      ],
    ])('keeps the tasks in the Redis that %j names', async (redis, fields) => {
      (createStorage as jest.Mock).mockClear().mockResolvedValueOnce(storageReportingAs('redis', 'test:forms:'));

      const { type } = await createTaskStore({ redis, keyPrefix: 'test:forms:' });

      expect(type).toBe('redis');
      expect(createStorage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'redis', redis: { config: { ...connection, ...fields } } }),
      );
    });

    it.each([
      [{ url: 'http://cache.internal' }, 'redis.url must use the redis:// or rediss:// scheme, got "http://"'],
      [{ url: 'redis://cache.internal:6380', port: 6381 }, 'redis port contradicts redis.url'],
      [{ port: 6379 }, 'Invalid Redis configuration: redis needs host or url'],
    ])('fails on the unusable %j instead of keeping the tasks elsewhere', async (redis, message) => {
      (createStorage as jest.Mock).mockClear();

      const created = createTaskStore({ redis: redis as never });

      await expect(created).rejects.toBeInstanceOf(TaskStoreNotSupportedError);
      await expect(created).rejects.toThrow(message);
      expect(createStorage).not.toHaveBeenCalled();
    });
  });

  describe('a store that cannot connect', () => {
    it("keeps the fallback tasks.storage asks for, so fallback: 'error' fails startup", async () => {
      (createStorage as jest.Mock).mockClear().mockRejectedValueOnce(new Error('ECONNREFUSED'));

      await expect(
        createTaskStore({ storage: { type: 'redis', fallback: 'error', redis: { url: 'redis://cache.internal' } } }),
      ).rejects.toThrow('ECONNREFUSED');
      expect(createStorage).toHaveBeenCalledWith(expect.objectContaining({ fallback: 'error' }));
    });

    it('falls back to memory by default off the edge', async () => {
      (createStorage as jest.Mock).mockClear().mockResolvedValueOnce(createMemoryStorage({ prefix: 'test:fb:' }));

      const { type } = await createTaskStore({ storage: { type: 'redis', redis: { url: 'redis://cache.internal' } } });

      expect(createStorage).toHaveBeenCalledWith(expect.objectContaining({ fallback: 'memory' }));
      expect(type).toBe('memory');
    });

    it('always fails on the edge, whatever fallback tasks.storage asks for', async () => {
      (createStorage as jest.Mock).mockClear().mockRejectedValueOnce(new Error('ECONNREFUSED'));

      await expect(
        createTaskStore({
          storage: { type: 'upstash', fallback: 'memory', upstash: { url: 'https://x', token: 't' } },
          isEdgeRuntime: true,
        }),
      ).rejects.toThrow('ECONNREFUSED');
      expect(createStorage).toHaveBeenCalledWith(expect.objectContaining({ fallback: 'error' }));
    });
  });

  describe('a tasks.storage SQLite store', () => {
    it('reports sqlite, so the CLI runner takes it as a persistent backend', async () => {
      (createStorage as jest.Mock).mockClear().mockResolvedValueOnce(storageReportingAs('sqlite', 'test:sq:'));

      const { type } = await createTaskStore({ storage: { type: 'sqlite', sqlite: { path: '/tmp/tasks.sqlite' } } });

      expect(type).toBe('sqlite');
    });

    it('reports memory when the SQLite store fell back to memory', async () => {
      (createStorage as jest.Mock).mockClear().mockResolvedValueOnce(createMemoryStorage({ prefix: 'test:sqfb:' }));

      const { type } = await createTaskStore({ storage: { type: 'sqlite', sqlite: { path: '/tmp/tasks.sqlite' } } });

      expect(type).toBe('memory');
    });
  });

  describe('Cloudflare stores (#1632)', () => {
    const durableObjectNamespace = () => {
      const rows = new Map<string, unknown>();
      const adapter = new DurableObjectStorageAdapter({
        get: async (key) => rows.get(key),
        put: async (key, value) => void rows.set(key, value),
        delete: async (key) => rows.delete(key),
        list: async () => new Map(rows),
      });
      return {
        idFromName: (name: string) => name,
        get: () => ({ fetch: (request: Request) => serveDurableObjectStorageCall(adapter, request) }),
      };
    };

    it('keeps tasks in a Durable Object store on an edge runtime, and reports its type', async () => {
      const namespace = durableObjectNamespace();
      const { store, type } = await createTaskStore({
        storage: { type: 'cloudflare-durable-object', cloudflareDurableObject: { namespace } },
        isEdgeRuntime: true,
      });
      const now = Date.now();
      await store.create({
        taskId: 'cf-1',
        sessionId: 's',
        status: 'working',
        createdAt: new Date(now).toISOString(),
        lastUpdatedAt: new Date(now).toISOString(),
        ttlMs: 60_000,
        expiresAt: now + 60_000,
        request: { method: 'tools/call', params: {} },
      });

      expect(type).toBe('cloudflare-durable-object');
      expect((await store.get('cf-1', 's'))?.status).toBe('working');
    });

    it('stops a running task cancelled on another instance, which no pub/sub tells', async () => {
      jest.useFakeTimers();
      try {
        const namespace = durableObjectNamespace();
        const storage = { type: 'cloudflare-durable-object' as const, cloudflareDurableObject: { namespace } };
        const runningOn = await createTaskStore({ storage });
        const cancelledOn = await createTaskStore({ storage });
        const now = Date.now();
        await runningOn.store.create({
          taskId: 'cf-2',
          sessionId: 's',
          status: 'working',
          createdAt: new Date(now).toISOString(),
          lastUpdatedAt: new Date(now).toISOString(),
          ttlMs: 60_000,
          expiresAt: now + 60_000,
          request: { method: 'tools/call', params: {} },
        });
        const aborted = jest.fn();
        const unsubscribe = await runningOn.store.subscribeCancel('cf-2', 's', aborted);

        await cancelledOn.store.update('cf-2', 's', { status: 'cancelled' });
        await cancelledOn.store.publishCancel('cf-2', 's');
        expect(aborted).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1000);

        expect(aborted).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(3000);
        expect(aborted).toHaveBeenCalledTimes(1);
        await unsubscribe();
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not poll a memory store, which only this process can cancel', async () => {
      jest.useFakeTimers();
      try {
        const { store, storage } = createMemoryTaskStore();
        await storage?.connect();
        const before = jest.getTimerCount();
        const unsubscribe = await store.subscribeCancel('t', 's', jest.fn());
        expect(jest.getTimerCount()).toBe(before);
        await unsubscribe();
      } finally {
        jest.useRealTimers();
      }
    });

    it('refuses Cloudflare KV, which has no compare-and-set', async () => {
      await expect(createTaskStore({ storage: { type: 'cloudflare-kv' } })).rejects.toThrow(
        'Cloudflare KV is not supported for task stores',
      );
    });
  });

  it('createTaskStore throws for Edge runtime with memory-only config', async () => {
    await expect(createTaskStore({ isEdgeRuntime: true })).rejects.toBeInstanceOf(TaskStoreNotSupportedError);
  });
  describe("the redis option's Upstash store (#646)", () => {
    it('rejects it: it runs without pub/sub', async () => {
      const created = createTaskStore({ redis: { provider: 'upstash' } });
      await expect(created).rejects.toBeInstanceOf(TaskStoreNotSupportedError);
      await expect(created).rejects.toThrow("tasks.storage: { type: 'upstash', upstash: { enablePubSub: true } }");
    });

    it('rejects a Vercel KV provider, naming BC2-052', async () => {
      await expect(createTaskStore({ redis: { provider: 'vercel-kv' } as never })).rejects.toThrow(
        /redis\.provider 'vercel-kv' is removed \(BC2-052\)/,
      );
    });

    it('ignores KV_REST_API_URL, which 2.0 no longer reads', async () => {
      const original = process.env['KV_REST_API_URL'];
      process.env['KV_REST_API_URL'] = 'https://kv.example.invalid';
      try {
        const { type } = await createTaskStore({ storage: { type: 'memory' } });
        expect(type).toBe('memory');
      } finally {
        if (original === undefined) delete process.env['KV_REST_API_URL'];
        else process.env['KV_REST_API_URL'] = original;
      }
    });

    it('resolvesToUpstashTaskBackend reports the redis option, and an explicit storage wins', () => {
      expect(resolvesToUpstashTaskBackend()).toBe(false);
      expect(resolvesToUpstashTaskBackend({ provider: 'upstash' })).toBe(true);
      expect(resolvesToUpstashTaskBackend({ provider: 'redis', host: 'localhost' })).toBe(false);
      expect(resolvesToUpstashTaskBackend({ provider: 'upstash' }, { type: 'memory' })).toBe(false);
    });
  });
});
