/**
 * Storage Factory Tests
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { StorageConfigError, VercelKvRemovedError } from '../errors';
import { createMemoryStorage, createStorage, getDetectedStorageType } from '../factory';

jest.mock('../adapters/redis', () => ({
  RedisStorageAdapter: class {
    constructor() {
      throw new Error('Connection refused (mocked)');
    }
  },
}));

/** The factory as a newly started process loads it, optionally in another runtime. */
function freshFactory(runtimeContext?: { runtime: string }): typeof import('../factory') {
  let factory: typeof import('../factory') | undefined;
  jest.isolateModules(() => {
    if (runtimeContext) jest.doMock('#runtime-context', () => ({ getRuntimeContext: () => runtimeContext }));
    else jest.dontMock('#runtime-context');
    factory = require('../factory');
  });
  if (!factory) throw new Error('the storage factory did not load');
  return factory;
}

describe('Storage Factory', () => {
  // Store original env vars
  const originalEnv = { ...process.env };

  beforeEach(() => {
    // Clear storage-related env vars
    delete process.env['REDIS_URL'];
    delete process.env['REDIS_HOST'];
    delete process.env['UPSTASH_REDIS_REST_URL'];
    delete process.env['UPSTASH_REDIS_REST_TOKEN'];
    delete process.env['KV_REST_API_URL'];
    delete process.env['KV_REST_API_TOKEN'];
    process.env['NODE_ENV'] = 'development';
  });

  afterEach(() => {
    // Restore original env vars
    process.env = { ...originalEnv };
  });

  describe('createStorage', () => {
    describe('explicit memory type', () => {
      it('should create memory storage', async () => {
        const storage = await createStorage({ type: 'memory' });
        expect(await storage.ping()).toBe(true);

        await storage.set('key', 'value');
        expect(await storage.get('key')).toBe('value');

        await storage.disconnect();
      });

      it('should apply memory options', async () => {
        const storage = await createStorage({
          type: 'memory',
          memory: { maxEntries: 5 },
        });

        // Fill beyond capacity
        for (let i = 0; i < 10; i++) {
          await storage.set(`key${i}`, `value${i}`);
        }

        // Should have evicted oldest entries
        const count = await storage.count();
        expect(count).toBe(5);

        await storage.disconnect();
      });
    });

    describe('with prefix', () => {
      it('should apply root prefix', async () => {
        const storage = await createStorage({
          type: 'memory',
          prefix: 'myapp',
        });

        await storage.set('key', 'value');

        // Access underlying adapter to verify prefix
        const allKeys = await storage.root.keys('*');
        expect(allKeys).toContain('myapp:key');

        await storage.disconnect();
      });
    });

    describe('auto detection', () => {
      it('should detect memory when no env vars set', async () => {
        const storage = await createStorage({ type: 'auto' });
        expect(await storage.ping()).toBe(true);
        await storage.disconnect();
      });

      it('should default to auto when type not specified', async () => {
        const storage = await createStorage();
        expect(await storage.ping()).toBe(true);
        await storage.disconnect();
      });
    });

    describe('fallback behavior', () => {
      it('should fallback to memory on connection failure in non-production', async () => {
        // This test relies on memory being used when no distributed backend is available
        const storage = await createStorage({
          type: 'auto',
          fallback: 'memory',
        });

        expect(await storage.ping()).toBe(true);
        await storage.disconnect();
      });
    });

    describe('explicit sqlite type', () => {
      let dir: string;
      let dbPath: string;

      beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-factory-sqlite-'));
        dbPath = path.join(dir, 'app.sqlite');
      });

      afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

      function failToLoadSqlitePackage(error: Error): void {
        jest.doMock('@frontmcp/storage-sqlite', () => {
          throw error;
        });
      }

      afterEach(() => jest.dontMock('@frontmcp/storage-sqlite'));

      it('stores keys in the SQLite file, which later storages on the file read', async () => {
        const storage = await createStorage({ type: 'sqlite', sqlite: { path: dbPath, ttlCleanupIntervalMs: 0 } });
        expect(storage.supportsPubSub()).toBe(false);
        await storage.set('key', 'value', { ttlSeconds: 60 });
        expect(await storage.incr('visits')).toBe(1);
        await storage.disconnect();

        const reopened = await createStorage({ type: 'sqlite', sqlite: { path: dbPath }, prefix: 'app:' });
        expect(await reopened.root.get('key')).toBe('value');
        expect(await reopened.root.deleteIfEquals?.('key', 'value')).toBe(true);
        await reopened.set('scoped', '1');
        expect(await reopened.root.get('app:scoped')).toBe('1');
        await reopened.disconnect();
      });

      it.each([
        ['no sqlite block', undefined, /sqlite\.path/],
        ['an empty path', { path: '' }, /sqlite\.path/],
        ['a negative busy timeout', { path: 'a.sqlite', busyTimeoutMs: -1 }, /sqlite\.busyTimeoutMs/],
        ['a non-boolean walMode', { path: 'a.sqlite', walMode: 'yes' }, /sqlite\.walMode/],
        ['an empty encryption secret', { path: 'a.sqlite', encryption: { secret: '' } }, /sqlite\.encryption\.secret/],
      ])('rejects %s with StorageConfigError, even with a memory fallback', async (_case, sqlite, message) => {
        const attempt = createStorage({ type: 'sqlite', sqlite: sqlite as never, fallback: 'memory' });
        await expect(attempt).rejects.toBeInstanceOf(StorageConfigError);
        await expect(createStorage({ type: 'sqlite', sqlite: sqlite as never })).rejects.toThrow(message);
      });

      it('names the package to install when @frontmcp/storage-sqlite is missing', async () => {
        failToLoadSqlitePackage(
          Object.assign(new Error("Cannot find module '@frontmcp/storage-sqlite'"), { code: 'MODULE_NOT_FOUND' }),
        );
        const attempt = createStorage({ type: 'sqlite', sqlite: { path: dbPath }, fallback: 'error' });
        await expect(attempt).rejects.toBeInstanceOf(StorageConfigError);
        await expect(createStorage({ type: 'sqlite', sqlite: { path: dbPath }, fallback: 'error' })).rejects.toThrow(
          'npm install @frontmcp/storage-sqlite',
        );
      });

      it('falls back to memory in development when the package is missing, as other backends do', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        failToLoadSqlitePackage(
          Object.assign(new Error("Cannot find module '@frontmcp/storage-sqlite'"), { code: 'MODULE_NOT_FOUND' }),
        );
        try {
          const storage = await createStorage({ type: 'sqlite', sqlite: { path: dbPath } });
          expect(storage.supportsPubSub()).toBe(true);
          expect(warn).toHaveBeenCalledWith(expect.stringContaining('@frontmcp/storage-sqlite'));
          await storage.disconnect();
        } finally {
          warn.mockRestore();
        }
      });

      it('rethrows a failure other than the package being missing', async () => {
        failToLoadSqlitePackage(new Error('native module failed to load'));
        await expect(createStorage({ type: 'sqlite', sqlite: { path: dbPath }, fallback: 'error' })).rejects.toThrow(
          'native module failed to load',
        );
      });
    });
  });

  describe('createMemoryStorage', () => {
    it('should create memory storage synchronously', () => {
      const storage = createMemoryStorage();
      expect(storage.prefix).toBe('');
    });

    it('should apply prefix', () => {
      const storage = createMemoryStorage({ prefix: 'test' });
      expect(storage.prefix).toBe('test:');
    });

    it('should apply memory options', () => {
      const storage = createMemoryStorage({
        maxEntries: 100,
        enableSweeper: false,
      });

      // Should be able to use it (after connect)
      expect(storage).toBeDefined();
    });

    it('should work after connect', async () => {
      const storage = createMemoryStorage();
      await storage.connect();

      await storage.set('key', 'value');
      expect(await storage.get('key')).toBe('value');

      await storage.disconnect();
    });
  });

  describe('getDetectedStorageType', () => {
    it('should return memory when no env vars set', () => {
      expect(getDetectedStorageType()).toBe('memory');
    });

    it('should detect upstash when env vars set', () => {
      process.env['UPSTASH_REDIS_REST_URL'] = 'https://upstash.example.com';
      process.env['UPSTASH_REDIS_REST_TOKEN'] = 'token';

      expect(getDetectedStorageType()).toBe('upstash');
    });

    it('should detect redis when REDIS_URL set', () => {
      process.env['REDIS_URL'] = 'redis://localhost:6379';

      expect(getDetectedStorageType()).toBe('redis');
    });

    it('should detect redis when REDIS_HOST set', () => {
      process.env['REDIS_HOST'] = 'localhost';

      expect(getDetectedStorageType()).toBe('redis');
    });

    it('no longer detects Vercel KV, and says once that its variables are not read (BC2-052)', () => {
      process.env['KV_REST_API_URL'] = 'https://kv.example.com';
      process.env['KV_REST_API_TOKEN'] = 'token';
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const factory = freshFactory();

      expect(factory.getDetectedStorageType()).toBe('memory');
      process.env['REDIS_URL'] = 'redis://localhost:6379';
      expect(factory.getDetectedStorageType()).toBe('redis');

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toMatch(/KV_REST_API_URL and KV_REST_API_TOKEN are no longer read \(BC2-052\)/);
      warn.mockRestore();
    });

    it('detects upstash before the Vercel KV variables, without a warning', () => {
      process.env['UPSTASH_REDIS_REST_URL'] = 'https://upstash.example.com';
      process.env['UPSTASH_REDIS_REST_TOKEN'] = 'token';
      process.env['KV_REST_API_URL'] = 'https://kv.example.com';
      process.env['KV_REST_API_TOKEN'] = 'token';
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      expect(freshFactory().getDetectedStorageType()).toBe('upstash');
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  describe('a config that names Vercel KV (BC2-052)', () => {
    it.each([
      [{ type: 'vercel-kv', fallback: 'memory' }, /storage type 'vercel-kv' is removed \(BC2-052\).*type: 'upstash'/],
      [
        { type: 'upstash', vercelKv: { url: 'https://kv' } },
        /storage vercelKv is removed \(BC2-052\).*upstash: \{ url, token \}/,
      ],
    ])('refuses %j, whatever its fallback', async (config, message) => {
      const created = createStorage(config as never);

      await expect(created).rejects.toBeInstanceOf(VercelKvRemovedError);
      await expect(created).rejects.toThrow(message);
    });

    describe('auto-detection in production with only the Vercel KV variables set', () => {
      beforeEach(() => {
        process.env['NODE_ENV'] = 'production';
        process.env['KV_REST_API_URL'] = 'https://kv.example.com';
        process.env['KV_REST_API_TOKEN'] = 'token';
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      });

      afterEach(() => jest.restoreAllMocks());

      it('refuses to start on process memory, where 1.x used the Vercel KV store', async () => {
        const created = freshFactory().createStorage({ type: 'auto' });

        await expect(created).rejects.toMatchObject({ name: 'VercelKvRemovedError' });
        await expect(created).rejects.toThrow(
          /Detecting Vercel KV from KV_REST_API_URL and KV_REST_API_TOKEN is removed \(BC2-052\).*type: 'upstash'/,
        );
      });

      it.each([
        ['an explicit memory fallback', { type: 'auto', fallback: 'memory' }],
        ['an explicit memory type', { type: 'memory' }],
      ])('keeps process memory with %s', async (_label, config) => {
        const storage = await freshFactory().createStorage(config as never);

        expect(await storage.ping()).toBe(true);
        await storage.disconnect();
      });

      it('starts outside production, with the warning only', async () => {
        process.env['NODE_ENV'] = 'development';

        const storage = await freshFactory().createStorage({ type: 'auto' });

        expect(await storage.ping()).toBe(true);
        await storage.disconnect();
      });
    });
  });

  describe('error handling', () => {
    it('should throw for unknown storage type when fallback is error', async () => {
      await expect(createStorage({ type: 'unknown-type' as never, fallback: 'error' })).rejects.toThrow(
        'Unknown storage type',
      );
    });

    describe('production warnings', () => {
      let consoleWarnSpy: jest.SpiedFunction<typeof console.warn>;

      beforeEach(() => {
        consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      });

      afterEach(() => {
        consoleWarnSpy.mockRestore();
      });

      it('should warn in production when falling back to memory with auto detection', async () => {
        process.env['NODE_ENV'] = 'production';

        const storage = await freshFactory().createStorage({ type: 'auto' });

        expect(consoleWarnSpy).toHaveBeenCalledWith(
          expect.stringContaining('Warning: No distributed storage backend detected in production'),
        );

        await storage.disconnect();
      });

      it('does not warn once the server accepted memory', async () => {
        process.env['NODE_ENV'] = 'production';
        const factory = freshFactory();
        factory.acknowledgeMemoryStorage();

        const storage = await factory.createStorage({ type: 'auto' });

        expect(consoleWarnSpy).not.toHaveBeenCalled();
        await storage.disconnect();
      });

      it('warns once per process, not once per storage it creates', async () => {
        process.env['NODE_ENV'] = 'production';
        const factory = freshFactory();

        const first = await factory.createStorage({ type: 'auto' });
        const second = await factory.createStorage({ type: 'auto' });

        expect(consoleWarnSpy).toHaveBeenCalledTimes(1);
        await first.disconnect();
        await second.disconnect();
      });

      it('does not warn in a browser, where no backend can be configured', async () => {
        process.env['NODE_ENV'] = 'production';

        const storage = await freshFactory({ runtime: 'browser' }).createStorage({ type: 'auto' });

        expect(consoleWarnSpy).not.toHaveBeenCalled();
        await storage.disconnect();
      });

      it('should not warn in development when falling back to memory', async () => {
        process.env['NODE_ENV'] = 'development';

        const storage = await createStorage({ type: 'auto' });

        expect(consoleWarnSpy).not.toHaveBeenCalled();

        await storage.disconnect();
      });
    });

    describe('fallback behavior with errors', () => {
      it('should not fallback to memory when already using memory type', async () => {
        // This should work without any fallback logic being triggered
        const storage = await createStorage({
          type: 'memory',
          fallback: 'memory',
        });

        expect(await storage.ping()).toBe(true);

        await storage.disconnect();
      });

      it('should throw error for unknown type with error fallback', async () => {
        await expect(
          createStorage({
            type: 'invalid-type' as never,
            fallback: 'error',
          }),
        ).rejects.toThrow('Unknown storage type');
      });

      it('should throw for auto type when used in createAdapter directly', async () => {
        // The auto type should be resolved before createAdapter is called
        // This test verifies the error message
        await expect(
          createStorage({
            type: 'invalid' as never,
            fallback: 'error',
          }),
        ).rejects.toThrow('Unknown storage type');
      });
    });
  });

  describe('fallback scenarios', () => {
    let consoleWarnSpy: jest.SpiedFunction<typeof console.warn>;

    beforeEach(() => {
      consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      consoleWarnSpy.mockRestore();
    });

    it('should use fallback memory in development by default', async () => {
      process.env['NODE_ENV'] = 'development';

      // When no distributed backend is available, should use memory
      const storage = await createStorage({ type: 'auto' });
      expect(await storage.ping()).toBe(true);

      await storage.disconnect();
    });

    it('should use fallback error in production by default', async () => {
      process.env['NODE_ENV'] = 'production';

      // Production with no backend should warn but still work (uses memory)
      const storage = await freshFactory().createStorage({ type: 'auto' });

      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('No distributed storage backend detected in production'),
      );

      await storage.disconnect();
    });

    it('should handle explicit memory fallback option', async () => {
      const storage = await createStorage({
        type: 'memory',
        fallback: 'memory',
      });

      expect(await storage.ping()).toBe(true);
      await storage.disconnect();
    });

    it('should handle explicit error fallback option', async () => {
      await expect(
        createStorage({
          type: 'invalid' as never,
          fallback: 'error',
        }),
      ).rejects.toThrow();
    });
  });

  describe('adapter creation fallback', () => {
    let consoleWarnSpy: jest.SpiedFunction<typeof console.warn>;

    beforeEach(() => {
      consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      consoleWarnSpy.mockRestore();
    });

    it('should fallback to memory when redis adapter creation fails', async () => {
      // redis adapter requires ioredis which may not load correctly with bad config
      const storage = await createStorage({
        type: 'redis',
        redis: { url: 'redis://nonexistent-host:9999' },
        fallback: 'memory',
      });

      // Should have fallen back to memory
      expect(consoleWarnSpy).toHaveBeenCalledWith(expect.stringContaining('falling back to memory'));
      expect(await storage.ping()).toBe(true);

      await storage.disconnect();
    });

    it('should throw when redis creation fails with error fallback', async () => {
      await expect(
        createStorage({
          type: 'redis',
          redis: { url: 'redis://nonexistent-host:9999' },
          fallback: 'error',
        }),
      ).rejects.toThrow();
    });

    it('should fallback to memory when unknown type with memory fallback', async () => {
      const storage = await createStorage({
        type: 'unknown-type' as never,
        fallback: 'memory',
      });

      expect(consoleWarnSpy).toHaveBeenCalledWith(expect.stringContaining('falling back to memory'));
      expect(await storage.ping()).toBe(true);

      await storage.disconnect();
    });
  });

  describe('integration', () => {
    it('should support full workflow', async () => {
      const storage = await createStorage({ type: 'memory' });

      // Create namespaced storage
      const session = storage.namespace('session', 'abc123');

      // Basic operations
      await session.set('user', JSON.stringify({ name: 'John' }));
      const userData = await session.get('user');
      expect(userData).not.toBeNull();
      expect(JSON.parse(userData as string)).toEqual({ name: 'John' });

      // TTL
      await session.set('temp', 'data', { ttlSeconds: 60 });
      const ttl = await session.ttl('temp');
      expect(ttl).toBeGreaterThan(0);

      // Atomic operations
      await session.incr('counter');
      await session.incr('counter');
      expect(await session.get('counter')).toBe('2');

      // Key enumeration
      const keys = await session.keys('*');
      expect(keys).toContain('user');
      expect(keys).toContain('temp');
      expect(keys).toContain('counter');

      // Cleanup
      await session.delete('user');
      expect(await session.exists('user')).toBe(false);

      await storage.disconnect();
    });

    it('should support nested namespaces', async () => {
      const storage = await createStorage({ type: 'memory' });

      const app = storage.namespace('app', 'myapp');
      const users = app.namespace('users');
      const user1 = users.namespace('user', '1');

      await user1.set('profile', JSON.stringify({ name: 'User 1' }));
      await user1.set('settings', JSON.stringify({ theme: 'dark' }));

      // Check actual keys in storage
      const allKeys = await storage.root.keys('*');
      expect(allKeys).toContain('app:myapp:users:user:1:profile');
      expect(allKeys).toContain('app:myapp:users:user:1:settings');

      // Access through namespace
      expect(await user1.get('profile')).toBe(JSON.stringify({ name: 'User 1' }));

      await storage.disconnect();
    });
  });
});
