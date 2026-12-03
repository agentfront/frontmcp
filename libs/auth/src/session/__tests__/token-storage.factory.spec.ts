// --- Subject ---------------------------------------------------------------

import {
  createTokenStorageAdapter,
  isAdapterTokenStorage,
  isPersistentTokenStorage,
  isRedisTokenStorage,
  isSqliteTokenStorage,
} from '../token-storage.factory';

/**
 * token-storage.factory Tests
 *
 * Covers the config type guards (redis / sqlite / persistent), the persistence
 * helper, and each branch of createTokenStorageAdapter (memory default, sqlite
 * lazy-require, redis). @frontmcp/storage-sqlite is mocked (by its resolved path:
 * a virtual mock would not apply after a spec in the same worker loaded the real
 * package) so the suite never pulls in better-sqlite3, and RedisStorageAdapter is stubbed so
 * the redis branch never opens a socket.
 */

// --- Mocks -----------------------------------------------------------------

// Define spies INSIDE the jest.mock factories. jest.mock is hoisted above the
// subject import, so the factory runs before any top-level const initializes —
// referencing outer consts (even `mock`-prefixed) throws a temporal-dead-zone
// ReferenceError. Spies are exposed on the mocked module and retrieved below.
// Avoiding `requireActual` also keeps the real storage module (and its timers)
// from loading, which previously left a worker hanging.
jest.mock('@frontmcp/utils', () => {
  const connectMemory = jest.fn().mockResolvedValue(undefined);
  const connectRedis = jest.fn().mockResolvedValue(undefined);
  return {
    MemoryStorageAdapter: jest.fn().mockImplementation(() => ({ __kind: 'memory', connect: connectMemory })),
    RedisStorageAdapter: jest
      .fn()
      .mockImplementation((opts: unknown) => ({ __kind: 'redis', opts, connect: connectRedis })),
    requireOptionalModule: (_moduleName: string, load: () => unknown) => load(),
    // The connection helpers are pure; their own specs live in @frontmcp/utils
    isRedisConnection: (value: unknown) => typeof value === 'object' && value !== null && Object.keys(value).length > 0,
    redisAdapterOptionsOf: (config: Record<string, unknown>) => {
      const { keyPrefix: _keyPrefix, defaultTtlMs: _defaultTtlMs, client, url, ...connection } = config;
      if (client !== undefined) return { client };
      return url !== undefined ? { url, config: connection } : { config: connection };
    },
    StorageConfigError: class StorageConfigError extends Error {
      constructor(_backend: string, message: string) {
        super(message);
      }
    },
    __connectMemory: connectMemory,
    __connectRedis: connectRedis,
  };
});

jest.mock('@frontmcp/storage-sqlite', () => {
  const connectSqlite = jest.fn().mockResolvedValue(undefined);
  return {
    SqliteStorageAdapter: jest
      .fn()
      .mockImplementation((opts: unknown) => ({ __kind: 'sqlite', opts, connect: connectSqlite })),
    __connectSqlite: connectSqlite,
  };
});

// Retrieve the in-factory spies for assertions (evaluated after hoisting → no TDZ).
const utilsMock = jest.requireMock('@frontmcp/utils') as {
  MemoryStorageAdapter: jest.Mock;
  RedisStorageAdapter: jest.Mock;
  __connectMemory: jest.Mock;
  __connectRedis: jest.Mock;
};
const sqliteMock = jest.requireMock('@frontmcp/storage-sqlite') as {
  SqliteStorageAdapter: jest.Mock;
  __connectSqlite: jest.Mock;
};
const mockMemoryStorageAdapterCtor = utilsMock.MemoryStorageAdapter;
const mockRedisStorageAdapterCtor = utilsMock.RedisStorageAdapter;
const mockSqliteStorageAdapterCtor = sqliteMock.SqliteStorageAdapter;
const connectMemory = utilsMock.__connectMemory;
const connectRedis = utilsMock.__connectRedis;
const connectSqlite = sqliteMock.__connectSqlite;

describe('token-storage.factory', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('isRedisTokenStorage', () => {
    it('returns true for a redis config', () => {
      expect(isRedisTokenStorage({ redis: { host: 'localhost' } })).toBe(true);
    });
    it('returns false for memory / undefined / sqlite', () => {
      expect(isRedisTokenStorage('memory')).toBe(false);
      expect(isRedisTokenStorage(undefined)).toBe(false);
      expect(isRedisTokenStorage({ sqlite: { path: '/tmp/a.sqlite' } })).toBe(false);
    });
  });

  describe('isSqliteTokenStorage', () => {
    it('returns true for a sqlite config', () => {
      expect(isSqliteTokenStorage({ sqlite: { path: '/tmp/a.sqlite' } })).toBe(true);
    });
    it('returns false for memory / undefined / redis', () => {
      expect(isSqliteTokenStorage('memory')).toBe(false);
      expect(isSqliteTokenStorage(undefined)).toBe(false);
      expect(isSqliteTokenStorage({ redis: { host: 'localhost' } })).toBe(false);
    });
  });

  describe('isPersistentTokenStorage', () => {
    it('treats undefined and "memory" as non-persistent', () => {
      expect(isPersistentTokenStorage(undefined)).toBe(false);
      expect(isPersistentTokenStorage('memory')).toBe(false);
    });
    it('treats redis and sqlite as persistent', () => {
      expect(isPersistentTokenStorage({ redis: { host: 'localhost' } })).toBe(true);
      expect(isPersistentTokenStorage({ sqlite: { path: '/tmp/a.sqlite' } })).toBe(true);
    });
  });

  describe('isAdapterTokenStorage', () => {
    it('returns true for an adapter config and false for the others', () => {
      const adapter = { connect: jest.fn() } as never;
      expect(isAdapterTokenStorage({ adapter })).toBe(true);
      expect(isAdapterTokenStorage('memory')).toBe(false);
      expect(isAdapterTokenStorage(undefined)).toBe(false);
      expect(isAdapterTokenStorage({ redis: { host: 'localhost' } })).toBe(false);
      expect(isPersistentTokenStorage({ adapter })).toBe(true);
    });
  });

  describe('createTokenStorageAdapter', () => {
    it('connects and returns the adapter it was given', async () => {
      const adapter = { connect: jest.fn().mockResolvedValue(undefined) };
      await expect(createTokenStorageAdapter({ adapter } as never)).resolves.toBe(adapter);
      expect(adapter.connect).toHaveBeenCalledTimes(1);
      expect(mockMemoryStorageAdapterCtor).not.toHaveBeenCalled();
    });

    it('returns a connected memory adapter for undefined config', async () => {
      const adapter = (await createTokenStorageAdapter(undefined)) as unknown as { __kind: string };
      expect(adapter.__kind).toBe('memory');
      expect(mockMemoryStorageAdapterCtor).toHaveBeenCalledTimes(1);
      expect(connectMemory).toHaveBeenCalledTimes(1);
    });

    it('returns a connected memory adapter for the "memory" literal', async () => {
      const adapter = (await createTokenStorageAdapter('memory')) as unknown as { __kind: string };
      expect(adapter.__kind).toBe('memory');
      expect(connectMemory).toHaveBeenCalledTimes(1);
    });

    it('lazy-loads and connects a SQLite adapter, forwarding options', async () => {
      const adapter = (await createTokenStorageAdapter({
        sqlite: {
          path: '/tmp/auth.sqlite',
          encryption: { secret: 's3cr3t' },
          ttlCleanupIntervalMs: 30000,
          walMode: false,
          busyTimeoutMs: 1500,
        },
      })) as unknown as { __kind: string };

      expect(adapter.__kind).toBe('sqlite');
      expect(mockSqliteStorageAdapterCtor).toHaveBeenCalledWith({
        path: '/tmp/auth.sqlite',
        encryption: { secret: 's3cr3t' },
        ttlCleanupIntervalMs: 30000,
        walMode: false,
        busyTimeoutMs: 1500,
      });
      expect(connectSqlite).toHaveBeenCalledTimes(1);
    });

    it('applies SQLite defaults (ttlCleanupIntervalMs / walMode) when omitted', async () => {
      await createTokenStorageAdapter({ sqlite: { path: '/tmp/auth.sqlite' } });
      expect(mockSqliteStorageAdapterCtor).toHaveBeenCalledWith({
        path: '/tmp/auth.sqlite',
        encryption: undefined,
        ttlCleanupIntervalMs: 60000,
        walMode: true,
      });
    });

    it('builds and connects a Redis adapter, forwarding connection options', async () => {
      const adapter = (await createTokenStorageAdapter({
        redis: { host: 'redis.example.com', port: 6380, password: 'pw', db: 2, tls: true, keyPrefix: 'auth:' },
      })) as unknown as { __kind: string; opts: { config: unknown; keyPrefix: string } };

      expect(adapter.__kind).toBe('redis');
      expect(mockRedisStorageAdapterCtor).toHaveBeenCalledWith({
        config: { host: 'redis.example.com', port: 6380, password: 'pw', db: 2, tls: true },
        keyPrefix: 'auth:',
      });
      expect(connectRedis).toHaveBeenCalledTimes(1);
    });

    it('defaults the Redis keyPrefix to an empty string', async () => {
      await createTokenStorageAdapter({ redis: { host: 'localhost' } });
      expect(mockRedisStorageAdapterCtor).toHaveBeenCalledWith({
        config: { host: 'localhost', port: undefined, password: undefined, db: undefined, tls: undefined },
        keyPrefix: '',
      });
    });

    it("opens a cluster, or uses the app's own client (#1503)", async () => {
      const client = { get() {}, set() {}, del() {} };
      await createTokenStorageAdapter({ redis: { host: 'cfg', tls: true, cluster: true, keyPrefix: 'auth:' } });
      expect(mockRedisStorageAdapterCtor).toHaveBeenLastCalledWith({
        config: { host: 'cfg', tls: true, cluster: true },
        keyPrefix: 'auth:',
      });
      await createTokenStorageAdapter({ redis: { client } });
      expect(mockRedisStorageAdapterCtor).toHaveBeenLastCalledWith({ client, keyPrefix: '' });
    });

    it('refuses a redis block that names no server', async () => {
      await expect(createTokenStorageAdapter({ redis: {} })).rejects.toThrow(
        /needs host, url, cluster.nodes or client/,
      );
    });
  });
});
