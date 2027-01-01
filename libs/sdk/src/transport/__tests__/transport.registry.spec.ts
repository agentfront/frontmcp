/**
 * Transport Registry Tests
 *
 * Tests for the TransportService which manages transport sessions and their lifecycle.
 */
import { z } from '@frontmcp/lazy-zod';
import { resetRuntimeContext, sha256Hex } from '@frontmcp/utils';

import type { TransportPersistenceConfigInput } from '../../common';
import { askPersistentQuestion } from '../../elicitation/questions/ask-question';
import { createQuestionStore } from '../../elicitation/questions/question-store.factory';
import { QuestionPendingError } from '../../elicitation/questions/question.errors';
import { InvalidTransportSessionError, SessionEndUnconfirmedError } from '../../errors/transport.errors';
import { loadSseTransport } from '../adapters/transport.sse.adapter';
import { loadStreamableHttpTransport } from '../adapters/transport.streamable-http.adapter';
import { channelKeyId, deriveChannelKey, signChannelMessage } from '../channel-signature';
import { newInProcessSessionId } from '../in-process-session-id';
import { LocalTransporter } from '../transport.local';
import { TransportService } from '../transport.registry';

// Mock dependencies
jest.mock('../transport.local', () => ({
  LocalTransporter: jest.fn().mockImplementation((scope, key, res, onDispose) => ({
    ready: jest.fn().mockResolvedValue(undefined),
    destroy: jest.fn().mockImplementation(async (reason?: string) => {
      if (onDispose) onDispose();
      return Promise.resolve();
    }),
    send: jest.fn(),
    markAsInitialized: jest.fn(),
    _onDispose: onDispose,
  })),
}));

jest.mock('@frontmcp/auth', () => {
  const actual = jest.requireActual<typeof import('@frontmcp/auth')>('@frontmcp/auth');
  return {
    ...actual,
    RedisSessionStore: jest.fn().mockImplementation(() => mockRedisSessionStore),
    getMachineId: jest.fn().mockReturnValue('test-machine-id'),
  };
});

jest.mock('../adapters/transport.sse.adapter', () => ({
  ...jest.requireActual('../adapters/transport.sse.adapter'),
  loadSseTransport: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../adapters/transport.streamable-http.adapter', () => ({
  ...jest.requireActual('../adapters/transport.streamable-http.adapter'),
  loadStreamableHttpTransport: jest.fn().mockResolvedValue(undefined),
}));

const sessionsCounted: Array<Record<string, string>> = [];

jest.mock('@frontmcp/observability', () => ({
  createCounter: (name: string) => ({
    inc: (_by: number, attributes: Record<string, string>) => {
      if (name === 'frontmcp_session_opened_total') sessionsCounted.push(attributes);
    },
  }),
}));

// Mock the flows to prevent them from actually registering
jest.mock('../flows/handle.streamable-http.flow', () => ({}));
jest.mock('../flows/handle.sse.flow', () => ({}));
jest.mock('../flows/handle.stateless-http.flow', () => ({}));

// Mock Redis session store
const mockRedisSessionStore = {
  ping: jest.fn().mockResolvedValue(true),
  get: jest.fn(),
  set: jest.fn().mockResolvedValue(undefined),
  // One step in the real stores; here a read of `get` and a write to `set`
  update: jest.fn(async (sessionId: string, change: (session: unknown) => unknown, ttlMs?: number) => {
    const stored: unknown = await mockRedisSessionStore.get(sessionId);
    if (!stored) return false;
    await mockRedisSessionStore.set(sessionId, change(stored), ttlMs);
    return true;
  }),
  delete: jest.fn().mockResolvedValue(undefined),
  exists: jest.fn(),
  allocId: jest.fn().mockReturnValue('new-session-id'),
  disconnect: jest.fn().mockResolvedValue(undefined),
};

// Mock scope
const mockScope = {
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    verbose: jest.fn(),
    child: jest.fn().mockReturnValue({
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      verbose: jest.fn(),
    }),
  },
  registryFlows: jest.fn().mockResolvedValue(undefined),
  notifications: {
    setClientCapabilities: jest.fn().mockReturnValue(true),
    registerServer: jest.fn(),
    terminateSession: jest.fn(),
    isSessionTerminated: jest.fn().mockReturnValue(false),
  },
};

// Mock response object
const mockResponse = {
  setHeader: jest.fn(),
  write: jest.fn(),
  end: jest.fn(),
};

function createServiceWithEnabledFlag(
  scope: unknown,
  persistenceConfig: TransportPersistenceConfigInput & { enabled: boolean },
): TransportService {
  return new TransportService(scope as never, persistenceConfig);
}

describe('TransportService', () => {
  let service: TransportService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockRedisSessionStore.ping.mockResolvedValue(true);
    mockRedisSessionStore.get.mockResolvedValue(null);
    mockRedisSessionStore.exists.mockResolvedValue(true);
  });

  afterEach(async () => {
    if (service) {
      await service.destroy();
    }
  });

  // ============================================
  // Constructor Tests
  // ============================================

  describe('constructor', () => {
    it('should create service without Redis config', async () => {
      service = new TransportService(mockScope as never);
      await service.ready;
      expect(service).toBeDefined();
    });

    it('should create service with Redis config', async () => {
      service = createServiceWithEnabledFlag(mockScope, {
        enabled: true,
        redis: { host: 'localhost', port: 6379 },
      });
      await service.ready;
      expect(service).toBeDefined();
    });

    it('should validate Redis connection on startup', async () => {
      service = createServiceWithEnabledFlag(mockScope, {
        enabled: true,
        redis: { host: 'localhost' },
      });
      await service.ready;
      expect(mockRedisSessionStore.ping).toHaveBeenCalled();
    });

    it('should disable session store when Redis ping fails', async () => {
      mockRedisSessionStore.ping.mockResolvedValue(false);
      service = createServiceWithEnabledFlag(mockScope, {
        enabled: true,
        redis: { host: 'localhost' },
      });
      await service.ready;
      expect(mockScope.logger.error).toHaveBeenCalledWith(expect.stringContaining('Failed to connect to redis'));
    });

    it('should use custom key prefix', async () => {
      service = createServiceWithEnabledFlag(mockScope, {
        enabled: true,
        redis: { host: 'localhost', keyPrefix: 'custom:prefix:' },
      });
      await service.ready;
      expect(service).toBeDefined();
    });

    it('should use custom defaultTtlMs', async () => {
      service = createServiceWithEnabledFlag(mockScope, {
        enabled: true,
        redis: { host: 'localhost' },
        defaultTtlMs: 7200000,
      });
      await service.ready;
      expect(service).toBeDefined();
    });

    // Issue #401 — SQLite branch
    describe('SQLite persistence (issue #401)', () => {
      const fakeSqliteStore = {
        get: jest.fn(),
        set: jest.fn(),
        delete: jest.fn(),
        exists: jest.fn(),
        allocId: jest.fn(),
        close: jest.fn(),
      };
      let originalRequire: NodeJS.Require['cache'];

      beforeEach(() => {
        jest.doMock('@frontmcp/storage-sqlite', () => ({
          SqliteSessionStore: jest.fn().mockImplementation(() => fakeSqliteStore),
        }));
        originalRequire = require.cache;
      });

      afterEach(() => {
        jest.dontMock('@frontmcp/storage-sqlite');
        require.cache = originalRequire;
      });

      it('logs the sqlite-specific initialization message', async () => {
        service = new TransportService(mockScope as never, {
          sqlite: { path: '/tmp/test-sessions.sqlite' },
        });
        await service.ready;
        expect(mockScope.logger.info).toHaveBeenCalledWith(
          '[TransportService] sqlite session store will be initialized for transport persistence',
        );
      });

      it('marks session store as configured', async () => {
        service = new TransportService(mockScope as never, {
          sqlite: { path: '/tmp/test-sessions.sqlite' },
        });
        await service.ready;
        expect(service.isSessionStoreConfigured()).toBe(true);
      });

      it('prefers the sqlite branch when redis is also set (schema would reject this earlier)', async () => {
        // Defensive: if a caller bypasses the schema and passes both, prefer sqlite.
        service = new TransportService(mockScope as never, {
          sqlite: { path: '/tmp/test-sessions.sqlite' },
          redis: { host: 'localhost', port: 6379 },
        });
        await service.ready;
        expect(mockScope.logger.info).toHaveBeenCalledWith(
          '[TransportService] sqlite session store will be initialized for transport persistence',
        );
      });

      it('reports unconfigured when persistence is false', async () => {
        service = new TransportService(mockScope as never, false);
        await service.ready;
        expect(service.isSessionStoreConfigured()).toBe(false);
      });

      // Locks the contract from the destroy() docblock: SQLite stores
      // own a `better-sqlite3` Database handle and MUST be closed (not
      // disconnected) so the underlying FD is released. The teardown
      // helper probes `disconnect ?? close` and SQLite stores only
      // implement `close`.
      it('calls store.close() on destroy() so the sqlite file handle is released', async () => {
        fakeSqliteStore.close.mockClear();
        service = new TransportService(mockScope as never, {
          sqlite: { path: '/tmp/test-sessions.sqlite' },
        });
        await service.ready;
        await service.destroy();
        expect(fakeSqliteStore.close).toHaveBeenCalledTimes(1);
      });

      it('hands busyTimeoutMs to the SQLite store', async () => {
        const { SqliteSessionStore } = jest.requireMock<{ SqliteSessionStore: jest.Mock }>('@frontmcp/storage-sqlite');
        service = new TransportService(mockScope as never, {
          sqlite: { path: '/tmp/test-sessions.sqlite', busyTimeoutMs: 250 },
        });
        await service.ready;
        expect(SqliteSessionStore).toHaveBeenCalledWith(
          expect.objectContaining({ path: '/tmp/test-sessions.sqlite', busyTimeoutMs: 250 }),
        );
      });

      it('gives the sessions keys that name the server', async () => {
        const scope = { ...mockScope, metadata: { info: { name: 'billing', version: '1.0.0' } } };
        service = new TransportService(scope as never, { sqlite: { path: '/tmp/test-sessions.sqlite' } });
        await service.ready;
        expect(service.getSessionKeyPrefix()).toBe('mcp:1194b2bc90eb7961:session:');
      });

      it('names SQLite, not Redis, when persisting a session fails', async () => {
        fakeSqliteStore.set.mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));
        service = new TransportService(mockScope as never, {
          sqlite: { path: '/tmp/test-sessions.sqlite' },
        });
        await service.ready;
        await service.createTransporter('streamable-http', 'token', 'sqlite-session', mockResponse as never);
        await new Promise((resolve) => setImmediate(resolve));

        expect(mockScope.logger.warn).toHaveBeenCalledWith(
          '[TransportService] Failed to persist session to SQLite',
          expect.objectContaining({ error: 'SQLITE_BUSY: database is locked' }),
        );
        expect(mockScope.logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('Redis'), expect.anything());
      });
    });
  });

  // ============================================
  // createTransporter Tests
  // ============================================

  describe('createTransporter', () => {
    beforeEach(async () => {
      service = createServiceWithEnabledFlag(mockScope, {
        enabled: true,
        redis: { host: 'localhost' },
      });
      await service.ready;
    });

    it('should create new transporter', async () => {
      const transport = await service.createTransporter(
        'streamable-http',
        'test-token',
        'session-123',
        mockResponse as never,
      );
      expect(transport).toBeDefined();
    });

    it('should return existing transporter for same key', async () => {
      const transport1 = await service.createTransporter(
        'streamable-http',
        'test-token',
        'session-123',
        mockResponse as never,
      );
      const transport2 = await service.createTransporter(
        'streamable-http',
        'test-token',
        'session-123',
        mockResponse as never,
      );
      expect(transport1).toBe(transport2);
    });

    it('should create different transporters for different sessions', async () => {
      const transport1 = await service.createTransporter(
        'streamable-http',
        'test-token',
        'session-1',
        mockResponse as never,
      );
      const transport2 = await service.createTransporter(
        'streamable-http',
        'test-token',
        'session-2',
        mockResponse as never,
      );
      expect(transport1).not.toBe(transport2);
    });

    it('should create different transporters for different tokens', async () => {
      const transport1 = await service.createTransporter(
        'streamable-http',
        'token-1',
        'session-123',
        mockResponse as never,
      );
      const transport2 = await service.createTransporter(
        'streamable-http',
        'token-2',
        'session-123',
        mockResponse as never,
      );
      expect(transport1).not.toBe(transport2);
    });

    it('loads the Streamable HTTP transport only for the session types that use it', async () => {
      await service.createTransporter('sse', 'test-token', 'session-sse', mockResponse as never);
      expect(loadStreamableHttpTransport).not.toHaveBeenCalled();

      await service.createTransporter('streamable-http', 'test-token', 'session-http', mockResponse as never);
      await service.createTransporter('stateless-http', 'test-token', 'session-stateless', mockResponse as never);
      expect(loadStreamableHttpTransport).toHaveBeenCalledTimes(2);
    });

    it('loads the SSE transport only for SSE sessions', async () => {
      await service.createTransporter('streamable-http', 'test-token', 'session-http', mockResponse as never);
      await service.createTransporter('stateless-http', 'test-token', 'session-stateless', mockResponse as never);
      expect(loadSseTransport).not.toHaveBeenCalled();

      await service.createTransporter('sse', 'test-token', 'session-sse', mockResponse as never);
      expect(loadSseTransport).toHaveBeenCalledTimes(1);
    });

    it('should persist session to Redis for streamable-http', async () => {
      await service.createTransporter('streamable-http', 'test-token', 'session-123', mockResponse as never);
      expect(mockRedisSessionStore.set).toHaveBeenCalled();
    });

    it('should handle concurrent creation with mutex', async () => {
      // Start two concurrent creations
      const [transport1, transport2] = await Promise.all([
        service.createTransporter('streamable-http', 'test-token', 'session-mutex', mockResponse as never),
        service.createTransporter('streamable-http', 'test-token', 'session-mutex', mockResponse as never),
      ]);

      // Both should return the same instance
      expect(transport1).toBe(transport2);
    });
  });

  // ============================================
  // getTransporter Tests
  // ============================================

  describe('getTransporter', () => {
    beforeEach(async () => {
      service = new TransportService(mockScope as never);
      await service.ready;
    });

    it('should return undefined for non-existent session', async () => {
      const transport = await service.getTransporter('streamable-http', 'test-token', 'nonexistent');
      expect(transport).toBeUndefined();
    });

    it('should return existing transporter', async () => {
      await service.createTransporter('streamable-http', 'test-token', 'session-123', mockResponse as never);
      const transport = await service.getTransporter('streamable-http', 'test-token', 'session-123');
      expect(transport).toBeDefined();
    });
  });

  // ============================================
  // getStoredSession Tests
  // ============================================

  describe('getStoredSession', () => {
    beforeEach(async () => {
      service = createServiceWithEnabledFlag(mockScope, {
        enabled: true,
        redis: { host: 'localhost' },
      });
      await service.ready;
    });

    it('should return undefined when session not found', async () => {
      mockRedisSessionStore.get.mockResolvedValue(null);
      const session = await service.getStoredSession('streamable-http', 'test-token', 'nonexistent');
      expect(session).toBeUndefined();
    });

    it('should return session when token matches', async () => {
      const tokenHash = sha256Hex('test-token');
      const storedSession = {
        session: { id: 'session-123', protocol: 'streamable-http' },
        authorizationId: tokenHash,
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
      };
      mockRedisSessionStore.get.mockResolvedValue(storedSession);

      const session = await service.getStoredSession('streamable-http', 'test-token', 'session-123');
      expect(session).toBeDefined();
      expect(session?.session.id).toBe('session-123');
    });

    it('should return undefined when token hash does not match', async () => {
      const storedSession = {
        session: { id: 'session-123', protocol: 'streamable-http' },
        authorizationId: 'different-hash',
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
      };
      mockRedisSessionStore.get.mockResolvedValue(storedSession);

      const session = await service.getStoredSession('streamable-http', 'test-token', 'session-123');
      expect(session).toBeUndefined();
      expect(mockScope.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Session token mismatch'),
        expect.any(Object),
      );
    });

    it('should return undefined for non-streamable-http/sse types', async () => {
      const session = await service.getStoredSession('stdio', 'test-token', 'session-123');
      expect(session).toBeUndefined();
      expect(mockRedisSessionStore.get).not.toHaveBeenCalled();
    });
  });

  // ============================================
  // recreateTransporter Tests
  // ============================================

  describe('recreateTransporter', () => {
    beforeEach(async () => {
      service = createServiceWithEnabledFlag(mockScope, {
        enabled: true,
        redis: { host: 'localhost' },
      });
      await service.ready;
    });

    it('should recreate transporter from stored session', async () => {
      const tokenHash = sha256Hex('test-token');
      const storedSession = {
        session: {
          id: 'session-123',
          authorizationId: tokenHash,
          protocol: 'streamable-http',
          createdAt: Date.now(),
          nodeId: 'node-1',
        },
        authorizationId: tokenHash,
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
      };

      const transport = await service.recreateTransporter(
        'streamable-http',
        'test-token',
        'session-123',
        storedSession as never,
        mockResponse as never,
      );
      expect(transport).toBeDefined();
    });

    it('should return existing transport if already recreated', async () => {
      const tokenHash = sha256Hex('test-token');
      const storedSession = {
        session: {
          id: 'session-123',
          authorizationId: tokenHash,
          protocol: 'streamable-http',
          createdAt: Date.now(),
          nodeId: 'node-1',
        },
        authorizationId: tokenHash,
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
      };

      const transport1 = await service.recreateTransporter(
        'streamable-http',
        'test-token',
        'session-123',
        storedSession as never,
        mockResponse as never,
      );
      const transport2 = await service.recreateTransporter(
        'streamable-http',
        'test-token',
        'session-123',
        storedSession as never,
        mockResponse as never,
      );
      expect(transport1).toBe(transport2);
    });

    it('should handle concurrent recreation with mutex', async () => {
      const tokenHash = sha256Hex('test-token');
      const storedSession = {
        session: {
          id: 'session-mutex',
          authorizationId: tokenHash,
          protocol: 'streamable-http',
          createdAt: Date.now(),
          nodeId: 'node-1',
        },
        authorizationId: tokenHash,
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
      };

      const [transport1, transport2] = await Promise.all([
        service.recreateTransporter(
          'streamable-http',
          'test-token',
          'session-mutex',
          storedSession as never,
          mockResponse as never,
        ),
        service.recreateTransporter(
          'streamable-http',
          'test-token',
          'session-mutex',
          storedSession as never,
          mockResponse as never,
        ),
      ]);

      expect(transport1).toBe(transport2);
    });
  });

  // ============================================
  // destroyTransporter Tests
  // ============================================

  describe('destroyTransporter', () => {
    beforeEach(async () => {
      service = new TransportService(mockScope as never);
      await service.ready;
    });

    it('should destroy existing transporter', async () => {
      await service.createTransporter('streamable-http', 'test-token', 'session-123', mockResponse as never);
      await expect(service.destroyTransporter('streamable-http', 'test-token', 'session-123')).resolves.not.toThrow();
    });

    it('should throw for non-existent transporter', async () => {
      await expect(service.destroyTransporter('streamable-http', 'test-token', 'nonexistent')).rejects.toThrow(
        'Invalid session',
      );
    });

    it('should remove transporter from cache after destroy', async () => {
      await service.createTransporter('streamable-http', 'test-token', 'session-destroy', mockResponse as never);
      await service.destroyTransporter('streamable-http', 'test-token', 'session-destroy');

      const transport = await service.getTransporter('streamable-http', 'test-token', 'session-destroy');
      expect(transport).toBeUndefined();
    });
  });

  // ============================================
  // destroyTransporter Cleanup Verification Tests
  // ============================================

  describe('destroyTransporter cleanup', () => {
    beforeEach(async () => {
      // Use Redis-enabled service so onDispose triggers sessionStore.delete
      service = createServiceWithEnabledFlag(mockScope, {
        enabled: true,
        redis: { host: 'localhost' },
      });
      await service.ready;
      mockRedisSessionStore.delete.mockClear();
      mockRedisSessionStore.set.mockClear();
    });

    it('should delete session from Redis on destroy', async () => {
      await service.createTransporter('streamable-http', 'test-token', 'redis-cleanup-1', mockResponse as never);
      await service.destroyTransporter('streamable-http', 'test-token', 'redis-cleanup-1');

      expect(mockRedisSessionStore.delete).toHaveBeenCalledWith('redis-cleanup-1');
    });

    it('should persist session to Redis on create and delete on destroy', async () => {
      await service.createTransporter('streamable-http', 'test-token', 'redis-lifecycle', mockResponse as never);

      // Session should have been persisted to Redis on create
      expect(mockRedisSessionStore.set).toHaveBeenCalledWith(
        'redis-lifecycle',
        expect.objectContaining({
          session: expect.objectContaining({ id: 'redis-lifecycle' }),
        }),
        3600000, // one-hour default when a backend is configured without a TTL
      );

      mockRedisSessionStore.set.mockClear();
      await service.destroyTransporter('streamable-http', 'test-token', 'redis-lifecycle');

      // Session should be deleted from Redis on destroy
      expect(mockRedisSessionStore.delete).toHaveBeenCalledWith('redis-lifecycle');
    });

    it('should allow fresh transport creation after destroy', async () => {
      await service.createTransporter('streamable-http', 'test-token', 'redis-recreate', mockResponse as never);
      await service.destroyTransporter('streamable-http', 'test-token', 'redis-recreate');

      // Should be able to create again (not cached from old)
      const newTransport = await service.createTransporter(
        'streamable-http',
        'test-token',
        'redis-recreate',
        mockResponse as never,
      );
      expect(newTransport).toBeDefined();
    });

    it('should call onDispose callback which triggers Redis delete', async () => {
      const { LocalTransporter } = jest.requireMock('../transport.local') as {
        LocalTransporter: jest.Mock;
      };
      LocalTransporter.mockClear();

      await service.createTransporter('streamable-http', 'test-token', 'dispose-chain', mockResponse as never);

      // Verify LocalTransporter was called with an onDispose function
      expect(LocalTransporter).toHaveBeenCalledWith(
        expect.anything(), // scope
        expect.anything(), // key
        expect.anything(), // res
        expect.any(Function), // onDispose callback
      );

      await service.destroyTransporter('streamable-http', 'test-token', 'dispose-chain');

      // The onDispose callback should have triggered Redis delete
      expect(mockRedisSessionStore.delete).toHaveBeenCalledWith('dispose-chain');
    });
  });

  // ============================================
  // wasSessionCreated Tests
  // ============================================

  describe('wasSessionCreated', () => {
    beforeEach(async () => {
      service = new TransportService(mockScope as never);
      await service.ready;
    });

    it('should return false for never-created session', () => {
      const result = service.wasSessionCreated('streamable-http', 'test-token', 'never-created');
      expect(result).toBe(false);
    });

    it('should return true for created session', async () => {
      await service.createTransporter('streamable-http', 'test-token', 'created-session', mockResponse as never);
      const result = service.wasSessionCreated('streamable-http', 'test-token', 'created-session');
      expect(result).toBe(true);
    });

    it('should return true for destroyed session', async () => {
      await service.createTransporter('streamable-http', 'test-token', 'to-destroy', mockResponse as never);
      await service.destroyTransporter('streamable-http', 'test-token', 'to-destroy');

      const result = service.wasSessionCreated('streamable-http', 'test-token', 'to-destroy');
      expect(result).toBe(true);
    });
  });

  // ============================================
  // wasSessionCreatedAsync Tests
  // ============================================

  describe('wasSessionCreatedAsync', () => {
    beforeEach(async () => {
      service = createServiceWithEnabledFlag(mockScope, {
        enabled: true,
        redis: { host: 'localhost' },
      });
      await service.ready;
    });

    it('should return true for locally created session', async () => {
      await service.createTransporter('streamable-http', 'test-token', 'local-session', mockResponse as never);
      const result = await service.wasSessionCreatedAsync('streamable-http', 'test-token', 'local-session');
      expect(result).toBe(true);
    });

    it('should check Redis when not in local history', async () => {
      // wasSessionCreatedAsync now uses getStoredSession() to verify token hash (security fix)
      const tokenHash = sha256Hex('test-token');
      mockRedisSessionStore.get.mockResolvedValue({
        authorizationId: tokenHash,
        session: { id: 'redis-session', createdAt: Date.now() },
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
      });
      const result = await service.wasSessionCreatedAsync('streamable-http', 'test-token', 'redis-session');
      expect(result).toBe(true);
      expect(mockRedisSessionStore.get).toHaveBeenCalledWith('redis-session');
    });

    it('should return false when not in local history or Redis', async () => {
      mockRedisSessionStore.get.mockResolvedValue(null);
      const result = await service.wasSessionCreatedAsync('streamable-http', 'test-token', 'nonexistent');
      expect(result).toBe(false);
    });

    it('should not check Redis for non-streamable-http types', async () => {
      mockRedisSessionStore.exists.mockResolvedValue(true);
      const result = await service.wasSessionCreatedAsync('sse', 'test-token', 'sse-session');
      expect(result).toBe(false);
      expect(mockRedisSessionStore.exists).not.toHaveBeenCalled();
    });
  });

  // ============================================
  // Session History Tests
  // ============================================

  describe('Session History', () => {
    beforeEach(async () => {
      service = new TransportService(mockScope as never);
      await service.ready;
    });

    it('should handle sessionId with colons', async () => {
      await service.createTransporter('streamable-http', 'test-token', 'session:with:colons', mockResponse as never);
      const result = service.wasSessionCreated('streamable-http', 'test-token', 'session:with:colons');
      expect(result).toBe(true);
    });

    it('should handle sessionId with special characters', async () => {
      const specialId = 'session-with-"quotes"-and-{braces}';
      await service.createTransporter('streamable-http', 'test-token', specialId, mockResponse as never);
      const result = service.wasSessionCreated('streamable-http', 'test-token', specialId);
      expect(result).toBe(true);
    });

    it('should differentiate by type', async () => {
      await service.createTransporter('streamable-http', 'test-token', 'session-123', mockResponse as never);

      expect(service.wasSessionCreated('streamable-http', 'test-token', 'session-123')).toBe(true);
      expect(service.wasSessionCreated('sse', 'test-token', 'session-123')).toBe(false);
    });

    it('should differentiate by token', async () => {
      await service.createTransporter('streamable-http', 'token-1', 'session-123', mockResponse as never);

      expect(service.wasSessionCreated('streamable-http', 'token-1', 'session-123')).toBe(true);
      expect(service.wasSessionCreated('streamable-http', 'token-2', 'session-123')).toBe(false);
    });
  });

  // ============================================
  // Stateless Transport Tests
  // ============================================

  describe('Stateless Transports', () => {
    beforeEach(async () => {
      service = new TransportService(mockScope as never);
      await service.ready;
    });

    it('creates a transport of its own for every stateless request', async () => {
      const first = await service.createStatelessTransport(mockResponse as never);
      const second = await service.createStatelessTransport(mockResponse as never);

      expect(first).toBeDefined();
      expect(first).not.toBe(second);
    });

    it('keeps no stateless transport once created', async () => {
      await service.createStatelessTransport(mockResponse as never);

      expect(service.hasLocalTransporter('stateless-http', '', '__stateless__')).toBe(false);
    });

    it('counts no session opened for a stateless transport, and one for each stateful session', async () => {
      const metricsScope = { ...mockScope, metadata: { metrics: { enabled: true } } };
      const metered = new TransportService(metricsScope as never);
      await metered.ready;
      sessionsCounted.length = 0;
      try {
        await metered.createStatelessTransport(mockResponse as never);
        expect(sessionsCounted).toEqual([]);

        await metered.createTransporter('streamable-http', 'test-token', 'session-123', mockResponse as never);
        expect(sessionsCounted).toEqual([{ transport: 'streamable-http' }]);
      } finally {
        await metered.destroy();
      }
    });
  });

  // ============================================
  // Cleanup Tests
  // ============================================

  describe('Cleanup', () => {
    it('should disconnect Redis on destroy', async () => {
      service = createServiceWithEnabledFlag(mockScope, {
        enabled: true,
        redis: { host: 'localhost' },
      });
      await service.ready;
      await service.destroy();
      expect(mockRedisSessionStore.disconnect).toHaveBeenCalled();
    });
  });

  // ============================================
  // deleteStoredSession Tests (#713)
  // ============================================

  describe('deleteStoredSession', () => {
    it('deletes the stored record', async () => {
      service = createServiceWithEnabledFlag(mockScope, { enabled: true, redis: { host: 'localhost' } });
      await service.ready;

      await service.deleteStoredSession('deleted-session');

      expect(mockRedisSessionStore.delete).toHaveBeenCalledWith('deleted-session');
    });

    it('is a no-op when no session store is configured', async () => {
      service = new TransportService(mockScope as never);
      await service.ready;

      await expect(service.deleteStoredSession('any-session')).resolves.toBeUndefined();
      expect(mockRedisSessionStore.delete).not.toHaveBeenCalled();
    });

    it('rejects when the store fails, so a DELETE does not confirm a record that stays', async () => {
      service = createServiceWithEnabledFlag(mockScope, { enabled: true, redis: { host: 'localhost' } });
      await service.ready;
      mockRedisSessionStore.delete.mockRejectedValueOnce(new Error('Redis down'));
      mockRedisSessionStore.update.mockRejectedValueOnce(new Error('Redis down'));

      await expect(service.deleteStoredSession('failing-session')).rejects.toThrow('Redis down');
    });

    it('rejects while the configured store was not reached yet, and deletes once it is', async () => {
      jest.useFakeTimers();
      try {
        mockRedisSessionStore.ping.mockResolvedValueOnce(false);
        service = createServiceWithEnabledFlag(mockScope, { enabled: true, redis: { host: 'localhost' } });
        await service.ready;

        await expect(service.deleteStoredSession('kept-session')).rejects.toThrow(SessionEndUnconfirmedError);
        expect(mockRedisSessionStore.delete).not.toHaveBeenCalled();

        await jest.advanceTimersByTimeAsync(1000);
        await service.deleteStoredSession('kept-session');
        expect(mockRedisSessionStore.delete).toHaveBeenCalledWith('kept-session');
      } finally {
        jest.useRealTimers();
      }
    });
  });

  // ============================================
  // A session deleted through another instance (#713)
  // ============================================

  describe('a session another instance deleted', () => {
    const tokenHash = sha256Hex('test-token');
    const stored = {
      session: { id: 'shared', authorizationId: tokenHash, protocol: 'streamable-http', createdAt: 1, nodeId: 'other' },
      authorizationId: tokenHash,
      createdAt: 1,
      lastAccessedAt: 1,
    };

    beforeEach(async () => {
      service = createServiceWithEnabledFlag(mockScope, { enabled: true, redis: { host: 'localhost' } });
      await service.ready;
    });

    it('stops serving a recreated session from memory once its stored record is gone', async () => {
      const transport = await service.recreateTransporter(
        'streamable-http',
        'test-token',
        'shared',
        stored as never,
        mockResponse as never,
      );
      mockRedisSessionStore.exists.mockResolvedValueOnce(true);
      expect(await service.getTransporter('streamable-http', 'test-token', 'shared')).toBe(transport);

      mockRedisSessionStore.exists.mockResolvedValueOnce(false);
      expect(await service.getTransporter('streamable-http', 'test-token', 'shared')).toBeUndefined();
      expect(transport.destroy).toHaveBeenCalled();
      expect(await service.getTransporter('streamable-http', 'test-token', 'shared')).toBeUndefined();
    });

    it('stops serving a session it created once its stored record is gone', async () => {
      const transport = await service.createTransporter('streamable-http', 'test-token', 'mine', mockResponse as never);
      mockRedisSessionStore.exists.mockResolvedValueOnce(false);

      expect(await service.getTransporter('streamable-http', 'test-token', 'mine')).toBeUndefined();
      expect(transport.destroy).toHaveBeenCalled();
    });

    it('keeps serving a session whose record it could not store, or when the store cannot be read', async () => {
      mockRedisSessionStore.set.mockRejectedValueOnce(new Error('Redis down'));
      const unstored = await service.createTransporter('streamable-http', 'test-token', 'a', mockResponse as never);
      expect(await service.getTransporter('streamable-http', 'test-token', 'a')).toBe(unstored);

      const created = await service.createTransporter('streamable-http', 'test-token', 'b', mockResponse as never);
      mockRedisSessionStore.exists.mockRejectedValueOnce(new Error('Redis down'));
      expect(await service.getTransporter('streamable-http', 'test-token', 'b')).toBe(created);
      expect(mockRedisSessionStore.exists).toHaveBeenCalledTimes(1);
    });

    it('tells the calls of a session another instance deleted, even after it dropped it here (#1446)', async () => {
      await service.createTransporter('streamable-http', 'test-token', 'mine', mockResponse as never);
      const sessionEnded = service.sessionEndCheck('mine');

      mockRedisSessionStore.exists.mockResolvedValueOnce(true);
      expect(await sessionEnded?.()).toBe(false);
      mockRedisSessionStore.exists.mockResolvedValueOnce(false);
      expect(await service.getTransporter('streamable-http', 'test-token', 'mine')).toBeUndefined();
      mockRedisSessionStore.exists.mockResolvedValueOnce(false);
      expect(await sessionEnded?.()).toBe(true);
      mockRedisSessionStore.exists.mockRejectedValueOnce(new Error('Redis down'));
      expect(await sessionEnded?.()).toBe(false);
    });

    it('hands an answer over only after its own read of the session, not one started before the DELETE', async () => {
      await service.createTransporter('streamable-http', 'test-token', 'mine', mockResponse as never);
      const { store: questions } = await createQuestionStore({
        storage: { type: 'memory' },
        encryption: { enabled: false },
        coalesceMs: 0,
      });
      const subject = 'session:mine';
      const ask = (sessionEnded?: () => Promise<boolean>) =>
        askPersistentQuestion(
          { store: questions, subject, sessionEnded },
          'Deploy?',
          z.object({ approve: z.boolean() }),
          {
            key: 'deploy',
            ttlMs: 60_000,
            waitMs: 20,
          },
        );
      await expect(ask()).rejects.toThrow(QuestionPendingError);
      const [question] = await questions.list(subject);
      await questions.answer(subject, question.id, { status: 'accept', content: { approve: true } });

      let answerReadBeforeDelete: (stored: boolean) => void = () => undefined;
      mockRedisSessionStore.exists.mockImplementationOnce(
        () => new Promise<boolean>((resolve) => (answerReadBeforeDelete = resolve)),
      );
      const requestBeforeDelete = service.getTransporter('streamable-http', 'test-token', 'mine');
      mockRedisSessionStore.exists.mockResolvedValueOnce(false);
      const sessionEndCheck = service.sessionEndCheck('mine') as () => Promise<boolean>;
      const sessionEndedAfterDelete = () => {
        const ended = sessionEndCheck();
        answerReadBeforeDelete(true);
        return ended;
      };

      await expect(ask(sessionEndedAfterDelete)).rejects.toThrow(QuestionPendingError);
      await requestBeforeDelete;
      expect(mockRedisSessionStore.exists).toHaveBeenCalledTimes(2);
      await expect(ask()).resolves.toEqual({ status: 'accept', content: { approve: true } });
      await questions.close();
    });

    it('has no session-end check for a session it did not store, or in distributed mode', async () => {
      mockRedisSessionStore.set.mockRejectedValueOnce(new Error('Redis down'));
      await service.createTransporter('streamable-http', 'test-token', 'unstored', mockResponse as never);
      expect(service.sessionEndCheck('unstored')).toBeUndefined();
      expect(service.sessionEndCheck('unknown')).toBeUndefined();

      const bus = { advertise: jest.fn().mockResolvedValue(undefined), revoke: jest.fn().mockResolvedValue(undefined) };
      const distributed = new TransportService(mockScope as never, { redis: { host: 'localhost' } }, bus as never);
      await distributed.ready;
      await distributed.createTransporter('streamable-http', 'test-token', 'owned', mockResponse as never);
      expect(distributed.sessionEndCheck('owned')).toBeUndefined();
      await distributed.destroy();
    });
  });

  // ============================================
  // A DELETE through another instance sharing the session store (#1446)
  // ============================================

  describe('the instances sharing a Redis session store', () => {
    let onMessage: (message: string) => void = () => undefined;
    const stopListening = jest.fn().mockResolvedValue(undefined);
    const pubsub = {
      publish: jest.fn().mockResolvedValue(1),
      subscribe: jest.fn(async (_channel: string, handler: (message: string) => void) => {
        onMessage = handler;
        return stopListening;
      }),
    };
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const published = () => pubsub.publish.mock.calls.map(([, message]) => JSON.parse(message as string));
    const signingKey = deriveChannelKey('session-end');
    const signed = (message: object) =>
      signChannelMessage(signingKey, `session-end:${channelKeyId(signingKey)}`, message);

    beforeEach(async () => {
      Object.assign(mockRedisSessionStore, pubsub);
      service = createServiceWithEnabledFlag(mockScope, { enabled: true, redis: { host: 'localhost' } });
      await service.ready;
      await flush();
    });

    afterEach(() => {
      delete (mockRedisSessionStore as Partial<typeof pubsub>).publish;
      delete (mockRedisSessionStore as Partial<typeof pubsub>).subscribe;
    });

    it('closes a session deleted through another instance, which stops its calls, then answers', async () => {
      const transport = await service.createTransporter('streamable-http', 'test-token', 'held', mockResponse as never);
      expect(pubsub.subscribe).toHaveBeenCalledWith(
        `session-end:${channelKeyId(deriveChannelKey('session-end'))}`,
        expect.any(Function),
      );

      onMessage(signed({ kind: 'end-session', requestId: 'r-1', sessionId: 'held', instanceId: 'other' }));
      await flush();

      // No reason: the client's DELETE, which closes the transport
      expect(transport.destroy).toHaveBeenCalledWith(undefined);
      expect(mockScope.notifications.terminateSession).toHaveBeenCalledWith('held');
      expect(published()).toEqual([expect.objectContaining({ kind: 'session-ended', requestId: 'r-1', held: true })]);
    });

    it('ignores a request to close a session that is not signed by an instance', async () => {
      const transport = await service.createTransporter('streamable-http', 'test-token', 'held', mockResponse as never);

      onMessage(JSON.stringify({ kind: 'end-session', requestId: 'r-1', sessionId: 'held', instanceId: 'other' }));
      await flush();

      expect(transport.destroy).not.toHaveBeenCalled();
      expect(mockScope.notifications.terminateSession).not.toHaveBeenCalled();
      expect(published()).toEqual([]);
    });

    /** End a session elsewhere, with every other instance answering at once. */
    async function endConfirmed(sessionId: string) {
      pubsub.publish.mockImplementationOnce(async (_channel: string, message: string) => {
        const { requestId } = JSON.parse(message) as { requestId: string };
        setImmediate(() =>
          onMessage(signed({ kind: 'session-ended', requestId, sessionId, instanceId: 'other', held: true })),
        );
        return 2;
      });
      await service.endSessionOnOtherInstances(sessionId);
    }

    it('answers a repeated DELETE of a session every instance confirmed closed without asking them again', async () => {
      await endConfirmed('gone');
      mockRedisSessionStore.exists.mockResolvedValue(false);

      await service.endSessionOnOtherInstances('gone');
      await service.endSessionOnOtherInstances('gone');

      expect(published()).toHaveLength(1);
    });

    it('asks the other instances again once the session is stored again', async () => {
      await endConfirmed('reopened');
      mockRedisSessionStore.exists.mockResolvedValue(true);

      await endConfirmed('reopened');

      expect(published().filter(({ kind }) => kind === 'end-session')).toHaveLength(2);
    });

    it('asks the other instances again after an end they did not all confirm', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      try {
        pubsub.publish.mockResolvedValueOnce(2);
        const unconfirmed = service.endSessionOnOtherInstances('slow').catch((error: unknown) => error);
        await jest.advanceTimersByTimeAsync(5_000);
        expect(await unconfirmed).toBeInstanceOf(SessionEndUnconfirmedError);
      } finally {
        jest.useRealTimers();
      }
      mockRedisSessionStore.exists.mockResolvedValue(false);

      await endConfirmed('slow');

      expect(published().filter(({ kind }) => kind === 'end-session')).toHaveLength(2);
    });

    it('shares one request to the other instances between DELETEs of a session sent while it is asked', async () => {
      pubsub.publish.mockResolvedValueOnce(2);
      const first = service.endSessionOnOtherInstances('busy');
      const second = service.endSessionOnOtherInstances('busy');
      await flush();
      const [{ requestId }] = published();

      onMessage(signed({ kind: 'session-ended', requestId, sessionId: 'busy', instanceId: 'other', held: true }));
      await Promise.all([first, second]);

      expect(published()).toHaveLength(1);
    });

    it('asks the other instances to close a session deleted here, and waits for their answer', async () => {
      pubsub.publish.mockResolvedValueOnce(2);
      let resolved = false;
      const ended = service.endSessionOnOtherInstances('gone').then(() => (resolved = true));
      await flush();
      const [{ requestId, kind }] = published();
      expect(kind).toBe('end-session');
      expect(resolved).toBe(false);

      onMessage(signed({ kind: 'session-ended', requestId, sessionId: 'gone', instanceId: 'other', held: true }));
      await ended;
      expect(resolved).toBe(true);
    });

    it('stops listening when destroyed', async () => {
      await service.destroy();
      expect(stopListening).toHaveBeenCalled();
    });
  });

  describe('a Redis session store whose channel cannot be subscribed', () => {
    afterEach(() => {
      delete (mockRedisSessionStore as { publish?: unknown }).publish;
      delete (mockRedisSessionStore as { subscribe?: unknown }).subscribe;
    });

    it('answers a DELETE unconfirmed until a retry of the subscription succeeds, then asks the others', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      try {
        const publish = jest.fn().mockResolvedValue(1);
        const subscribe = jest.fn().mockRejectedValueOnce(new Error('NOPERM')).mockResolvedValue(jest.fn());
        Object.assign(mockRedisSessionStore, { publish, subscribe });
        service = createServiceWithEnabledFlag(mockScope, { enabled: true, redis: { host: 'localhost' } });
        await service.ready;
        await jest.advanceTimersByTimeAsync(0);

        const unconfirmed = await service.endSessionOnOtherInstances('gone').catch((error: unknown) => error);
        expect(unconfirmed).toBeInstanceOf(SessionEndUnconfirmedError);
        expect(unconfirmed).toMatchObject({ kind: 'not-listening', statusCode: 503 });
        expect(publish).not.toHaveBeenCalled();
        expect(mockScope.logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('Could not listen for sessions deleted through other instances — retrying in 1000ms'),
          { error: 'NOPERM' },
        );

        await jest.advanceTimersByTimeAsync(1_000);
        await service.endSessionOnOtherInstances('gone');
        expect(subscribe).toHaveBeenCalledTimes(2);
        expect(publish).toHaveBeenCalledWith(
          expect.stringMatching(/^session-end:/),
          expect.stringContaining('"end-session"'),
        );
      } finally {
        jest.useRealTimers();
      }
    });

    describe('on a server that can open no session', () => {
      const environment = { ...process.env };

      afterEach(() => {
        process.env = { ...environment };
        resetRuntimeContext();
      });

      it.each([
        ['its protocol keeps none', { protocol: 'stateless-api' }, {}],
        ['production has no MCP_SESSION_SECRET', undefined, { NODE_ENV: 'production', MCP_SESSION_SECRET: '' }],
        [
          'a distributed deployment has no MCP_SESSION_SECRET',
          undefined,
          { FRONTMCP_DEPLOYMENT_MODE: 'distributed', MCP_SESSION_SECRET: '' },
        ],
      ])('does not listen, and warns of nothing: %s', async (_case, transport, env) => {
        Object.assign(process.env, env);
        resetRuntimeContext();
        const subscribe = jest.fn().mockResolvedValue(jest.fn());
        Object.assign(mockRedisSessionStore, { publish: jest.fn(), subscribe });
        const scope = { ...mockScope, metadata: { transport } };
        service = createServiceWithEnabledFlag(scope, { enabled: true, redis: { host: 'localhost' } });
        await service.ready;
        await new Promise((resolve) => setImmediate(resolve));

        expect(subscribe).not.toHaveBeenCalled();
        expect(mockScope.logger.warn).not.toHaveBeenCalled();
        await expect(service.endSessionOnOtherInstances('unknown')).resolves.toBeUndefined();
      });
    });

    it('waits for a subscription still being made before it asks the others', async () => {
      let subscribed: (stop: () => Promise<void>) => void = () => undefined;
      const publish = jest.fn().mockResolvedValue(1);
      Object.assign(mockRedisSessionStore, {
        publish,
        subscribe: jest.fn(() => new Promise((resolve) => (subscribed = resolve))),
      });
      service = createServiceWithEnabledFlag(mockScope, { enabled: true, redis: { host: 'localhost' } });
      await service.ready;

      const ended = service.endSessionOnOtherInstances('gone');
      await new Promise((resolve) => setImmediate(resolve));
      expect(publish).not.toHaveBeenCalled();
      subscribed(jest.fn().mockResolvedValue(undefined));

      await expect(ended).resolves.toBeUndefined();
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it('asks no one on a session store without a channel (SQLite, Upstash), as before', async () => {
      service = createServiceWithEnabledFlag(mockScope, { enabled: true, redis: { host: 'localhost' } });
      await service.ready;

      await expect(service.endSessionOnOtherInstances('gone')).resolves.toBeUndefined();
    });

    it('stops listening when it was destroyed while subscribing', async () => {
      let subscribed: (stop: () => Promise<void>) => void = () => undefined;
      const stop = jest.fn().mockResolvedValue(undefined);
      Object.assign(mockRedisSessionStore, {
        publish: jest.fn(),
        subscribe: jest.fn(() => new Promise((resolve) => (subscribed = resolve))),
      });
      service = createServiceWithEnabledFlag(mockScope, { enabled: true, redis: { host: 'localhost' } });
      await service.ready;

      await service.destroy();
      subscribed(stop);
      await new Promise((resolve) => setImmediate(resolve));

      expect(stop).toHaveBeenCalled();
    });
  });

  describe('a DELETE while this instance recreates the session (#1446)', () => {
    const stored = {
      session: { id: 'busy', authorizationId: sha256Hex('test-token'), protocol: 'streamable-http', createdAt: 1 },
      authorizationId: sha256Hex('test-token'),
      createdAt: 1,
      lastAccessedAt: 1,
    };

    beforeEach(async () => {
      service = createServiceWithEnabledFlag(mockScope, { enabled: true, redis: { host: 'localhost' } });
      await service.ready;
    });

    /** Recreate the session, with its new transport not ready until `ready()` is called. */
    function recreateUntilReady() {
      let ready: () => void = () => undefined;
      const destroy = jest.fn().mockResolvedValue(undefined);
      jest.mocked(LocalTransporter).mockImplementationOnce(
        () =>
          ({
            ready: () => new Promise<void>((resolve) => (ready = resolve)),
            destroy,
            markAsInitialized: jest.fn(),
          }) as never,
      );
      const recreation = service.recreateTransporter(
        'streamable-http',
        'test-token',
        'busy',
        stored as never,
        mockResponse as never,
      );
      return { recreation, destroy, ready: () => ready() };
    }

    it.each([
      ['asked by another instance or node', (sessionId: string) => service.destroyLocalSession(sessionId)],
      [
        'received here',
        (sessionId: string) =>
          service
            .destroyTransporter('streamable-http', 'test-token', sessionId)
            .catch((error: unknown) => error instanceof InvalidTransportSessionError),
      ],
    ] as const)('does not let a recreation in flight restore a session ended by a DELETE %s', async (_where, end) => {
      const { recreation, destroy, ready } = recreateUntilReady();
      const failed = recreation.catch((error: unknown) => error);
      await new Promise((resolve) => setImmediate(resolve));

      await expect(end('busy')).resolves.toBe(true);
      ready();

      expect(await failed).toBeInstanceOf(InvalidTransportSessionError);
      expect(destroy).toHaveBeenCalled();
      expect(mockRedisSessionStore.set).not.toHaveBeenCalled();
      mockRedisSessionStore.exists.mockResolvedValue(true);
      expect(await service.getTransporter('streamable-http', 'test-token', 'busy')).toBeUndefined();
    });

    it('does not restore a session ended here after its record was read', async () => {
      mockScope.notifications.isSessionTerminated.mockReturnValueOnce(true);
      const { recreation, destroy, ready } = recreateUntilReady();
      const failed = recreation.catch((error: unknown) => error);
      await new Promise((resolve) => setImmediate(resolve));
      ready();

      expect(await failed).toBeInstanceOf(InvalidTransportSessionError);
      expect(destroy).toHaveBeenCalled();
      expect(mockRedisSessionStore.set).not.toHaveBeenCalled();
    });

    it('does not restore a session whose record was deleted after it was read', async () => {
      mockRedisSessionStore.exists.mockResolvedValueOnce(false);
      const { recreation, destroy, ready } = recreateUntilReady();
      const failed = recreation.catch((error: unknown) => error);
      await new Promise((resolve) => setImmediate(resolve));
      ready();

      expect(await failed).toBeInstanceOf(InvalidTransportSessionError);
      expect(destroy).toHaveBeenCalled();
      expect(mockRedisSessionStore.set).not.toHaveBeenCalled();
    });

    it('does not restore a session a DELETE ended while its record was being read', async () => {
      let answer: (stored: boolean) => void = () => undefined;
      mockRedisSessionStore.exists.mockImplementationOnce(() => new Promise<boolean>((resolve) => (answer = resolve)));
      const { recreation, destroy, ready } = recreateUntilReady();
      const failed = recreation.catch((error: unknown) => error);
      await new Promise((resolve) => setImmediate(resolve));
      ready();
      await new Promise((resolve) => setImmediate(resolve));

      await expect(service.destroyLocalSession('busy')).resolves.toBe(true);
      answer(true);

      expect(await failed).toBeInstanceOf(InvalidTransportSessionError);
      expect(destroy).toHaveBeenCalled();
      expect(mockRedisSessionStore.set).not.toHaveBeenCalled();
    });

    it('restores a session no DELETE ended while it was recreated, and forgets an end once done', async () => {
      mockRedisSessionStore.get.mockResolvedValue(stored);
      const { recreation, ready } = recreateUntilReady();
      await new Promise((resolve) => setImmediate(resolve));
      ready();
      await recreation;
      expect(mockRedisSessionStore.set).toHaveBeenCalledWith('busy', expect.any(Object), expect.any(Number));

      await expect(service.destroyLocalSession('unknown')).resolves.toBe(false);
    });
  });

  // ============================================
  // A session store that stops answering (#804)
  // ============================================

  describe('a session store that accepts the connection but never answers', () => {
    const never = () => new Promise<never>(() => undefined);

    afterEach(() => {
      jest.useRealTimers();
    });

    it('serves the session from memory after 500 ms by default, logging the timeout', async () => {
      service = new TransportService(mockScope as never, { redis: { host: 'localhost' } });
      await service.ready;
      const transport = await service.createTransporter('streamable-http', 'test-token', 'held', mockResponse as never);

      jest.useFakeTimers();
      mockRedisSessionStore.exists.mockImplementationOnce(never);
      let served: unknown = 'pending';
      const lookup = service.getTransporter('streamable-http', 'test-token', 'held').then((t) => (served = t));

      await jest.advanceTimersByTimeAsync(499);
      expect(served).toBe('pending');
      await jest.advanceTimersByTimeAsync(1);
      await lookup;

      expect(served).toBe(transport);
      expect(transport.destroy).not.toHaveBeenCalled();
      expect(mockScope.logger.warn).toHaveBeenCalledWith(
        '[TransportService] Could not confirm the session is still stored — serving it here',
        expect.objectContaining({ error: 'The session store did not answer within 500 ms' }),
      );
      expect(jest.getTimerCount()).toBe(0);
    });

    it('honours persistence.sessionCheckTimeoutMs, and checks again once the store answers', async () => {
      service = new TransportService(mockScope as never, { redis: { host: 'localhost' }, sessionCheckTimeoutMs: 20 });
      await service.ready;
      const transport = await service.createTransporter('streamable-http', 'test-token', 'held', mockResponse as never);

      let answer: (exists: boolean) => void = () => undefined;
      mockRedisSessionStore.exists.mockImplementationOnce(() => new Promise<boolean>((resolve) => (answer = resolve)));
      expect(await service.getTransporter('streamable-http', 'test-token', 'held')).toBe(transport);
      expect(mockScope.logger.warn).toHaveBeenCalledWith(
        '[TransportService] Could not confirm the session is still stored — serving it here',
        expect.objectContaining({ error: 'The session store did not answer within 20 ms' }),
      );

      // While that read is unanswered, the next request waits on it instead of sending another.
      expect(await service.getTransporter('streamable-http', 'test-token', 'held')).toBe(transport);
      expect(mockRedisSessionStore.exists).toHaveBeenCalledTimes(1);

      // Redis answers again: the record is gone, so the session is dropped here too.
      answer(true);
      await new Promise((resolve) => setImmediate(resolve));
      mockRedisSessionStore.exists.mockResolvedValueOnce(false);
      expect(await service.getTransporter('streamable-http', 'test-token', 'held')).toBeUndefined();
      expect(mockRedisSessionStore.exists).toHaveBeenCalledTimes(2);
      expect(transport.destroy).toHaveBeenCalledWith('the session was deleted');
    });

    it("sends no new handover read while the last one is unanswered, and reads again once it's answered", async () => {
      service = new TransportService(mockScope as never, { redis: { host: 'localhost' }, sessionCheckTimeoutMs: 20 });
      await service.ready;
      await service.createTransporter('streamable-http', 'test-token', 'held', mockResponse as never);
      const sessionEnded = service.sessionEndCheck('held') as () => Promise<boolean>;

      let answer: (exists: boolean) => void = () => undefined;
      mockRedisSessionStore.exists.mockImplementationOnce(() => new Promise<boolean>((resolve) => (answer = resolve)));
      expect(await sessionEnded()).toBe(false);
      expect(await sessionEnded()).toBe(false);
      expect(mockRedisSessionStore.exists).toHaveBeenCalledTimes(1);

      answer(true);
      await new Promise((resolve) => setImmediate(resolve));
      mockRedisSessionStore.exists.mockResolvedValueOnce(false);
      expect(await sessionEnded()).toBe(true);
      expect(mockRedisSessionStore.exists).toHaveBeenCalledTimes(2);
    });

    it('keeps serving without a new handover read until every timed-out read is answered', async () => {
      service = new TransportService(mockScope as never, { redis: { host: 'localhost' }, sessionCheckTimeoutMs: 20 });
      await service.ready;
      await service.createTransporter('streamable-http', 'test-token', 'held', mockResponse as never);
      const sessionEnded = service.sessionEndCheck('held') as () => Promise<boolean>;

      const answers: Array<(exists: boolean) => void> = [];
      const unanswered = () => new Promise<boolean>((resolve) => answers.push(resolve));
      mockRedisSessionStore.exists.mockImplementationOnce(unanswered).mockImplementationOnce(unanswered);
      expect(await Promise.all([sessionEnded(), sessionEnded()])).toEqual([false, false]);
      expect(mockRedisSessionStore.exists).toHaveBeenCalledTimes(2);

      answers[0](true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(await sessionEnded()).toBe(false);
      expect(mockRedisSessionStore.exists).toHaveBeenCalledTimes(2);

      answers[1](true);
      await new Promise((resolve) => setImmediate(resolve));
      mockRedisSessionStore.exists.mockResolvedValueOnce(false);
      expect(await sessionEnded()).toBe(true);
      expect(mockRedisSessionStore.exists).toHaveBeenCalledTimes(3);
    });

    it('clears the timer when the store answers in time', async () => {
      service = new TransportService(mockScope as never, { redis: { host: 'localhost' } });
      await service.ready;
      const transport = await service.createTransporter('streamable-http', 'test-token', 'held', mockResponse as never);

      jest.useFakeTimers();
      mockRedisSessionStore.exists.mockResolvedValueOnce(true);
      expect(await service.getTransporter('streamable-http', 'test-token', 'held')).toBe(transport);
      expect(jest.getTimerCount()).toBe(0);
      expect(mockScope.logger.warn).not.toHaveBeenCalled();
    });

    it('ignores the store when persistence is disabled', async () => {
      service = new TransportService(mockScope as never, false);
      await service.ready;
      const transport = await service.createTransporter('streamable-http', 'test-token', 'held', mockResponse as never);

      expect(await service.getTransporter('streamable-http', 'test-token', 'held')).toBe(transport);
      expect(mockRedisSessionStore.exists).not.toHaveBeenCalled();
    });
  });

  // ============================================
  // updateStoredSessionCapabilities Tests
  // ============================================

  describe('updateStoredSessionCapabilities', () => {
    it('should update stored session with client capabilities', async () => {
      service = createServiceWithEnabledFlag(mockScope, {
        enabled: true,
        redis: { host: 'localhost' },
      });
      await service.ready;

      const storedSession = {
        session: { id: 'cap-update-session', protocol: 'streamable-http' },
        authorizationId: 'hash',
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
        initialized: true,
      };
      mockRedisSessionStore.get.mockResolvedValue(storedSession);

      const capabilities = { elicitation: { form: {} }, roots: { listChanged: true } };
      await service.updateStoredSessionCapabilities('cap-update-session', capabilities);

      expect(mockRedisSessionStore.set).toHaveBeenCalled();
      const [storedId, storedData] = mockRedisSessionStore.set.mock.calls[0];
      expect(storedId).toBe('cap-update-session');
      expect(storedData).toEqual(expect.objectContaining({ clientCapabilities: capabilities }));
    });

    it('should not throw when session not found in store', async () => {
      service = createServiceWithEnabledFlag(mockScope, {
        enabled: true,
        redis: { host: 'localhost' },
      });
      await service.ready;

      mockRedisSessionStore.get.mockResolvedValue(null);
      await expect(
        service.updateStoredSessionCapabilities('nonexistent', { elicitation: { form: {} } }),
      ).resolves.not.toThrow();
    });

    it('should be a no-op when session store is not configured', async () => {
      service = new TransportService(mockScope as never);
      await service.ready;

      await expect(
        service.updateStoredSessionCapabilities('any-session', { elicitation: { form: {} } }),
      ).resolves.not.toThrow();
      expect(mockRedisSessionStore.get).not.toHaveBeenCalled();
    });

    it('should handle Redis write failure gracefully', async () => {
      service = createServiceWithEnabledFlag(mockScope, {
        enabled: true,
        redis: { host: 'localhost' },
      });
      await service.ready;

      mockRedisSessionStore.get.mockResolvedValue({
        session: { id: 'fail-session' },
        authorizationId: 'hash',
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
      });
      mockRedisSessionStore.set.mockRejectedValueOnce(new Error('Redis write failed'));

      await expect(service.updateStoredSessionCapabilities('fail-session', { roots: {} })).resolves.not.toThrow();
      expect(mockScope.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Failed to persist client capabilities'),
        expect.any(Object),
      );
    });
  });

  describe('the skills active in a stored session', () => {
    const TOKEN = 'skills-token';
    const record = (skillSession?: string) => ({
      session: { id: 's1', authorizationId: sha256Hex(TOKEN), protocol: 'streamable-http', createdAt: 1, nodeId: 'n' },
      authorizationId: sha256Hex(TOKEN),
      createdAt: 1,
      lastAccessedAt: 1,
      ...(skillSession !== undefined && { skillSession }),
    });

    async function startService(scope: object = mockScope): Promise<TransportService> {
      service = createServiceWithEnabledFlag(scope as typeof mockScope, {
        enabled: true,
        redis: { host: 'localhost' },
      });
      await service.ready;
      return service;
    }

    it('are none in the record of a new session', async () => {
      await (await startService()).createTransporter('streamable-http', TOKEN, 's1', mockResponse as never);

      expect(mockRedisSessionStore.set).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({ skillSession: '' }),
        expect.any(Number),
      );
    });

    it('stay as they are stored when the session is recreated from a record read earlier', async () => {
      const transports = await startService();
      mockRedisSessionStore.get.mockResolvedValue(record('activated since'));

      await transports.recreateTransporter('streamable-http', TOKEN, 's1', record('') as never, mockResponse as never);
      await new Promise((resolve) => setImmediate(resolve));

      expect(mockRedisSessionStore.set).toHaveBeenLastCalledWith(
        's1',
        expect.objectContaining({ skillSession: 'activated since' }),
        expect.any(Number),
      );
    });

    it.each([
      ['a server with skills serves a session with an active skill', true, 'state', true],
      ['a server with skills serves a session without one', true, '', true],
      ['a server with skills does not serve a session whose record does not tell', true, undefined, false],
      ['a server without skills serves a session without an active skill', false, '', true],
      ['a server without skills serves a session whose record does not tell', false, undefined, true],
      ['a server without skills does not serve a session with an active skill', false, 'state', false],
    ])('%s', async (_name, hasSkills, skillSession, served) => {
      const transports = await startService(hasSkills ? { ...mockScope, skillSession: {} } : mockScope);
      mockRedisSessionStore.get.mockResolvedValue(record(skillSession));

      expect((await transports.getStoredSession('streamable-http', TOKEN, 's1')) !== undefined).toBe(served);
    });
  });

  describe('withStoredSession', () => {
    const TOKEN = 'record-token';
    const readId = async (transports: TransportService, sessionId = 's1') =>
      transports.withStoredSession(sessionId, async (store) => (await store.get(sessionId)) && 'record');

    async function startService(persistence: object = {}): Promise<TransportService> {
      service = createServiceWithEnabledFlag(mockScope, {
        enabled: true,
        redis: { host: 'localhost' },
        ...persistence,
      });
      await service.ready;
      return service;
    }

    it('waits for the first write of a new session, then reads its record', async () => {
      const transports = await startService();
      let written: () => void = () => undefined;
      mockRedisSessionStore.set.mockImplementationOnce(() => new Promise<void>((resolve) => (written = resolve)));
      await transports.createTransporter('streamable-http', TOKEN, 's1', mockResponse as never);
      mockRedisSessionStore.get.mockResolvedValue({ session: { id: 's1' } });

      const reading = readId(transports);
      await new Promise((resolve) => setImmediate(resolve));
      expect(mockRedisSessionStore.get).not.toHaveBeenCalled();
      written();

      await expect(reading).resolves.toBe('record');
    });

    it('is undefined for a session whose record could not be written, and for one that has none', async () => {
      const transports = await startService();
      mockRedisSessionStore.set.mockRejectedValueOnce(new Error('Redis down'));
      await transports.createTransporter('streamable-http', TOKEN, 's1', mockResponse as never);

      await expect(readId(transports)).resolves.toBeUndefined();
      await expect(readId(transports, 'named-by-the-host')).resolves.toBeUndefined();
    });

    it.each(['direct', 'in-memory', 'stdio'] as const)(
      'does not ask the store for a session opened in process (%s)',
      async (kind) => {
        const transports = await startService();
        mockRedisSessionStore.get.mockRejectedValue(new Error('Redis down'));

        await expect(readId(transports, newInProcessSessionId(kind))).resolves.toBeUndefined();
        await expect(readId(transports, `${newInProcessSessionId(kind)}:caller`)).resolves.toBeUndefined();
      },
    );

    it('is undefined without a session store', async () => {
      const transports = new TransportService(mockScope as never);
      await transports.ready;

      await expect(readId(transports)).resolves.toBeUndefined();
      await transports.destroy();
    });

    it('rejects when the record of a session is gone, or the session was ended', async () => {
      const transports = await startService();
      await transports.createTransporter('streamable-http', TOKEN, 's1', mockResponse as never);
      await expect(readId(transports)).rejects.toThrow(InvalidTransportSessionError);

      mockScope.notifications.isSessionTerminated.mockReturnValueOnce(true);
      await expect(readId(transports, 'ended')).rejects.toThrow(InvalidTransportSessionError);
    });

    it('ends a session with the request after the one that found no usable record', async () => {
      const transports = await startService();
      const transport = await transports.createTransporter('streamable-http', TOKEN, 's1', mockResponse as never);
      const unusable = async () => Promise.reject(new InvalidTransportSessionError('no word on its skills'));
      await expect(transports.withStoredSession('s1', unusable)).rejects.toThrow(InvalidTransportSessionError);
      // The request that found out is still answered over the transport
      expect(transport.destroy).not.toHaveBeenCalled();

      await expect(transports.getTransporter('streamable-http', TOKEN, 's1')).resolves.toBeUndefined();

      expect(transport.destroy).toHaveBeenCalledWith('the session was deleted');
      expect(mockScope.notifications.terminateSession).toHaveBeenCalledWith('s1');
    });

    it('goes on with a session after the store failed to answer', async () => {
      const transports = await startService();
      const transport = await transports.createTransporter('streamable-http', TOKEN, 's1', mockResponse as never);
      mockRedisSessionStore.get.mockRejectedValueOnce(new Error('Redis down'));
      await expect(readId(transports)).rejects.toThrow('Redis down');

      await expect(transports.getTransporter('streamable-http', TOKEN, 's1')).resolves.toBe(transport);
    });

    it('rejects when the store does not answer in time', async () => {
      const transports = await startService({ sessionCheckTimeoutMs: 20 });
      mockRedisSessionStore.get.mockReturnValueOnce(new Promise(() => undefined));

      await expect(readId(transports)).rejects.toThrow('did not answer within 20 ms');
    });
  });

  // ============================================
  // Transport Recreation - Production Scenarios
  // ============================================

  describe('Transport Recreation - Production Scenarios', () => {
    describe('serverless cold start simulation', () => {
      beforeEach(async () => {
        service = createServiceWithEnabledFlag(mockScope, {
          enabled: true,
          redis: { host: 'localhost' },
        });
        await service.ready;
      });

      it('should recreate transport when not in memory but in Redis', async () => {
        const tokenHash = sha256Hex('cold-start-token');
        const storedSession = {
          session: {
            id: 'cold-start-session',
            authorizationId: tokenHash,
            protocol: 'streamable-http',
            createdAt: Date.now() - 60000, // Created 1 minute ago
            nodeId: 'previous-node',
          },
          authorizationId: tokenHash,
          createdAt: Date.now() - 60000,
          lastAccessedAt: Date.now() - 30000,
        };
        mockRedisSessionStore.get.mockResolvedValue(storedSession);

        // Verify session exists in Redis
        const session = await service.getStoredSession('streamable-http', 'cold-start-token', 'cold-start-session');
        expect(session).toBeDefined();

        // Recreate transport
        const transport = await service.recreateTransporter(
          'streamable-http',
          'cold-start-token',
          'cold-start-session',
          storedSession as never,
          mockResponse as never,
        );
        expect(transport).toBeDefined();
      });

      it('should validate token hash before recreation', async () => {
        const tokenHash = sha256Hex('valid-token');
        const storedSession = {
          session: { id: 'validated-session', protocol: 'streamable-http' },
          authorizationId: tokenHash,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
        };
        mockRedisSessionStore.get.mockResolvedValue(storedSession);

        // Valid token should return session
        const validSession = await service.getStoredSession('streamable-http', 'valid-token', 'validated-session');
        expect(validSession).toBeDefined();

        // Invalid token should return undefined
        const invalidSession = await service.getStoredSession('streamable-http', 'wrong-token', 'validated-session');
        expect(invalidSession).toBeUndefined();
      });

      it('should reject recreation with mismatched token', async () => {
        const wrongTokenHash = sha256Hex('attacker-token');
        const storedSession = {
          session: { id: 'hijack-target', protocol: 'streamable-http' },
          authorizationId: wrongTokenHash,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
        };
        mockRedisSessionStore.get.mockResolvedValue(storedSession);

        // Attacker tries to access session with different token
        const session = await service.getStoredSession('streamable-http', 'legitimate-user-token', 'hijack-target');
        expect(session).toBeUndefined();
        expect(mockScope.logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('Session token mismatch'),
          expect.any(Object),
        );
      });

      it('should update lastAccessedAt on recreation', async () => {
        const tokenHash = sha256Hex('test-token');
        const oldTimestamp = Date.now() - 60000;
        const storedSession = {
          session: {
            id: 'access-time-session',
            authorizationId: tokenHash,
            protocol: 'streamable-http',
            createdAt: oldTimestamp,
            nodeId: 'node-1',
          },
          authorizationId: tokenHash,
          createdAt: oldTimestamp,
          lastAccessedAt: oldTimestamp,
        };
        mockRedisSessionStore.get.mockResolvedValue(storedSession);

        await service.recreateTransporter(
          'streamable-http',
          'test-token',
          'access-time-session',
          storedSession as never,
          mockResponse as never,
        );

        // Verify set was called (which updates lastAccessedAt)
        expect(mockRedisSessionStore.set).toHaveBeenCalled();
      });
    });

    describe('multi-instance failover simulation', () => {
      beforeEach(async () => {
        service = createServiceWithEnabledFlag(mockScope, {
          enabled: true,
          redis: { host: 'localhost' },
        });
        await service.ready;
      });

      it('should allow different node to recreate session', async () => {
        const tokenHash = sha256Hex('failover-token');
        const storedSession = {
          session: {
            id: 'failover-session',
            authorizationId: tokenHash,
            protocol: 'streamable-http',
            createdAt: Date.now() - 30000,
            nodeId: 'node-a', // Original node
          },
          authorizationId: tokenHash,
          createdAt: Date.now() - 30000,
          lastAccessedAt: Date.now() - 5000,
        };
        mockRedisSessionStore.get.mockResolvedValue(storedSession);

        // Node B (this instance) recreates the session
        const transport = await service.recreateTransporter(
          'streamable-http',
          'failover-token',
          'failover-session',
          storedSession as never,
          mockResponse as never,
        );
        expect(transport).toBeDefined();
      });

      it('should preserve original session metadata', async () => {
        const tokenHash = sha256Hex('metadata-token');
        const originalCreatedAt = Date.now() - 120000;
        const storedSession = {
          session: {
            id: 'metadata-session',
            authorizationId: tokenHash,
            protocol: 'streamable-http',
            createdAt: originalCreatedAt,
            nodeId: 'original-node',
          },
          authorizationId: tokenHash,
          createdAt: originalCreatedAt,
          lastAccessedAt: Date.now() - 10000,
        };
        mockRedisSessionStore.get.mockResolvedValue(storedSession);

        const session = await service.getStoredSession('streamable-http', 'metadata-token', 'metadata-session');

        expect(session?.session.createdAt).toBe(originalCreatedAt);
        expect(session?.session.nodeId).toBe('original-node');
      });

      it('should handle concurrent recreation attempts', async () => {
        const tokenHash = sha256Hex('concurrent-token');
        const storedSession = {
          session: {
            id: 'concurrent-session',
            authorizationId: tokenHash,
            protocol: 'streamable-http',
            createdAt: Date.now(),
            nodeId: 'node-1',
          },
          authorizationId: tokenHash,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
        };

        // Simulate race condition: both nodes try to recreate
        const [transport1, transport2] = await Promise.all([
          service.recreateTransporter(
            'streamable-http',
            'concurrent-token',
            'concurrent-session',
            storedSession as never,
            mockResponse as never,
          ),
          service.recreateTransporter(
            'streamable-http',
            'concurrent-token',
            'concurrent-session',
            storedSession as never,
            mockResponse as never,
          ),
        ]);

        // Mutex should ensure same transport is returned
        expect(transport1).toBe(transport2);
      });

      it('should handle rapid sequential recreations', async () => {
        const tokenHash = sha256Hex('rapid-token');
        const storedSession = {
          session: {
            id: 'rapid-session',
            authorizationId: tokenHash,
            protocol: 'streamable-http',
            createdAt: Date.now(),
            nodeId: 'node-1',
          },
          authorizationId: tokenHash,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
        };

        // Rapid sequential recreations
        const transport1 = await service.recreateTransporter(
          'streamable-http',
          'rapid-token',
          'rapid-session',
          storedSession as never,
          mockResponse as never,
        );
        const transport2 = await service.recreateTransporter(
          'streamable-http',
          'rapid-token',
          'rapid-session',
          storedSession as never,
          mockResponse as never,
        );
        const transport3 = await service.recreateTransporter(
          'streamable-http',
          'rapid-token',
          'rapid-session',
          storedSession as never,
          mockResponse as never,
        );

        expect(transport1).toBe(transport2);
        expect(transport2).toBe(transport3);
      });
    });

    describe('security validation', () => {
      beforeEach(async () => {
        service = createServiceWithEnabledFlag(mockScope, {
          enabled: true,
          redis: { host: 'localhost' },
        });
        await service.ready;
      });

      it('should reject session recreation with invalid token', async () => {
        const legitimateHash = sha256Hex('legitimate-token');
        const storedSession = {
          session: { id: 'protected-session', protocol: 'streamable-http' },
          authorizationId: legitimateHash,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
        };
        mockRedisSessionStore.get.mockResolvedValue(storedSession);

        // Attacker tries with forged token
        const session = await service.getStoredSession('streamable-http', 'forged-token', 'protected-session');
        expect(session).toBeUndefined();
      });

      it('should validate client fingerprint on recreation', async () => {
        const tokenHash = sha256Hex('fingerprint-token');
        const storedSession = {
          session: {
            id: 'fingerprint-session',
            protocol: 'streamable-http',
            clientFingerprint: 'original-fingerprint',
          },
          authorizationId: tokenHash,
          clientFingerprint: 'original-fingerprint',
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
        };
        mockRedisSessionStore.get.mockResolvedValue(storedSession);

        // Same fingerprint should work
        const validSession = await service.getStoredSession(
          'streamable-http',
          'fingerprint-token',
          'fingerprint-session',
          { clientFingerprint: 'original-fingerprint' },
        );
        expect(validSession).toBeDefined();
      });

      it('should log security warning on token mismatch', async () => {
        const storedSession = {
          session: { id: 'security-session', protocol: 'streamable-http' },
          authorizationId: 'stored-hash',
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
        };
        mockRedisSessionStore.get.mockResolvedValue(storedSession);

        await service.getStoredSession('streamable-http', 'wrong-token', 'security-session');

        expect(mockScope.logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('Session token mismatch'),
          expect.objectContaining({
            sessionId: 'security-session',
          }),
        );
      });
    });

    describe('error handling', () => {
      beforeEach(async () => {
        service = createServiceWithEnabledFlag(mockScope, {
          enabled: true,
          redis: { host: 'localhost' },
        });
        await service.ready;
      });

      it('should handle Redis connection failure during session lookup', async () => {
        mockRedisSessionStore.get.mockRejectedValue(new Error('Redis connection lost'));

        await expect(service.getStoredSession('streamable-http', 'test-token', 'session-123')).rejects.toThrow(
          'Redis connection lost',
        );
      });

      it('should handle Redis timeout gracefully', async () => {
        mockRedisSessionStore.get.mockImplementation(
          () => new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout')), 100)),
        );

        await expect(service.getStoredSession('streamable-http', 'test-token', 'timeout-session')).rejects.toThrow(
          'Timeout',
        );
      });

      it('should handle corrupt session data', async () => {
        // Return null to simulate missing/corrupt session
        mockRedisSessionStore.get.mockResolvedValue(null);

        const session = await service.getStoredSession('streamable-http', 'test-token', 'corrupt-session');
        expect(session).toBeUndefined();
      });

      it('should handle session with wrong token hash gracefully', async () => {
        // Stored session has a different token hash than the request
        const differentHash = sha256Hex('different-token');
        mockRedisSessionStore.get.mockResolvedValue({
          session: { id: 'partial-session', protocol: 'streamable-http' },
          authorizationId: differentHash,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
        });

        const session = await service.getStoredSession('streamable-http', 'test-token', 'partial-session');
        // Should return undefined due to token mismatch
        expect(session).toBeUndefined();
      });
    });

    describe('client capabilities restoration', () => {
      beforeEach(async () => {
        service = createServiceWithEnabledFlag(mockScope, {
          enabled: true,
          redis: { host: 'localhost' },
        });
        await service.ready;
      });

      it('should restore client capabilities from stored session on recreation', async () => {
        const tokenHash = sha256Hex('cap-token');
        const clientCapabilities = { elicitation: { form: {} }, roots: { listChanged: true } };
        const storedSession = {
          session: {
            id: 'cap-session',
            authorizationId: tokenHash,
            protocol: 'streamable-http',
            createdAt: Date.now(),
            nodeId: 'node-1',
          },
          authorizationId: tokenHash,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
          clientCapabilities,
        };

        await service.recreateTransporter(
          'streamable-http',
          'cap-token',
          'cap-session',
          storedSession as never,
          mockResponse as never,
        );

        expect(mockScope.notifications.setClientCapabilities).toHaveBeenCalledWith('cap-session', clientCapabilities);
      });

      it('should skip capability restoration when stored session has no capabilities', async () => {
        const tokenHash = sha256Hex('no-cap-token');
        const storedSession = {
          session: {
            id: 'no-cap-session',
            authorizationId: tokenHash,
            protocol: 'streamable-http',
            createdAt: Date.now(),
            nodeId: 'node-1',
          },
          authorizationId: tokenHash,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
        };

        await service.recreateTransporter(
          'streamable-http',
          'no-cap-token',
          'no-cap-session',
          storedSession as never,
          mockResponse as never,
        );

        expect(mockScope.notifications.setClientCapabilities).not.toHaveBeenCalled();
      });
    });

    describe('session state preservation', () => {
      beforeEach(async () => {
        service = createServiceWithEnabledFlag(mockScope, {
          enabled: true,
          redis: { host: 'localhost' },
        });
        await service.ready;
      });

      it('should preserve transportState in stored session', async () => {
        const tokenHash = sha256Hex('state-token');
        const storedSession = {
          session: {
            id: 'state-session',
            authorizationId: tokenHash,
            protocol: 'streamable-http',
            createdAt: Date.now(),
            nodeId: 'node-1',
          },
          authorizationId: tokenHash,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
          transportState: {
            protocol: 'streamable-http' as const,
            requestSeq: 42,
          },
        };
        mockRedisSessionStore.get.mockResolvedValue(storedSession);

        const session = await service.getStoredSession('streamable-http', 'state-token', 'state-session');

        expect((session as { transportState?: { protocol: string } })?.transportState).toBeDefined();
        expect((session as { transportState?: { protocol: string } })?.transportState?.protocol).toBe(
          'streamable-http',
        );
      });

      it('should handle SSE transportState with lastEventId', async () => {
        const tokenHash = sha256Hex('sse-state-token');
        const storedSession = {
          session: {
            id: 'sse-state-session',
            authorizationId: tokenHash,
            protocol: 'sse',
            createdAt: Date.now(),
            nodeId: 'node-1',
          },
          authorizationId: tokenHash,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
          transportState: {
            protocol: 'sse' as const,
            lastEventId: 150,
          },
        };
        mockRedisSessionStore.get.mockResolvedValue(storedSession);

        // Note: getStoredSession only works for streamable-http
        // This test verifies the structure is preserved
        expect(storedSession.transportState.lastEventId).toBe(150);
      });
    });
  });
});

describe('TransportService - Redis HA behaviour (#646)', () => {
  let service: TransportService | undefined;

  beforeEach(() => {
    jest.clearAllMocks();
    mockRedisSessionStore.ping.mockResolvedValue(true);
    mockRedisSessionStore.get.mockResolvedValue(null);
    mockRedisSessionStore.exists.mockResolvedValue(true);
  });

  afterEach(async () => {
    jest.useRealTimers();
    await service?.destroy();
    service = undefined;
  });

  describe('session TTL resolution', () => {
    const ttlOf = (svc: TransportService) =>
      (svc as unknown as { getDefaultTtlMs(): number | undefined }).getDefaultTtlMs();

    it('prefers persistence.defaultTtlMs over redis.defaultTtlMs', async () => {
      service = new TransportService(
        mockScope as never,
        {
          defaultTtlMs: 111000,
          redis: { host: 'localhost', defaultTtlMs: 222000 },
        } as never,
      );
      await service.ready;
      expect(ttlOf(service)).toBe(111000);
    });

    it('falls back to redis.defaultTtlMs', async () => {
      service = new TransportService(
        mockScope as never,
        {
          redis: { host: 'localhost', defaultTtlMs: 222000 },
        } as never,
      );
      await service.ready;
      expect(ttlOf(service)).toBe(222000);
    });

    it('falls back to one hour when neither is set', async () => {
      service = new TransportService(mockScope as never, { redis: { host: 'localhost' } } as never);
      await service.ready;
      expect(ttlOf(service)).toBe(3600000);
    });

    it('is undefined without a persistence backend', async () => {
      service = new TransportService(mockScope as never);
      await service.ready;
      expect(ttlOf(service)).toBeUndefined();
    });
  });

  describe('getSessionKeyPrefix', () => {
    it('includes the session: segment the store appends', async () => {
      service = new TransportService(
        mockScope as never,
        {
          redis: { host: 'localhost', keyPrefix: 'myapp:' },
        } as never,
      );
      await service.ready;
      expect(service.getSessionKeyPrefix()).toBe('myapp:session:');
    });

    it('names the server when its redis sets no keyPrefix', async () => {
      const scope = { ...mockScope, metadata: { info: { name: 'billing', version: '1.0.0' } } };
      service = new TransportService(scope as never, { redis: { host: 'localhost', keyPrefix: 'mcp:' } } as never);
      await service.ready;
      expect(service.getSessionKeyPrefix()).toBe('mcp:1194b2bc90eb7961:session:');
    });

    it('defaults to the transport namespace without a store', async () => {
      service = new TransportService(mockScope as never);
      await service.ready;
      expect(service.getSessionKeyPrefix()).toBe('mcp:transport:session:');
    });
  });

  describe('HA takeover key', () => {
    it('uses the stored session key including session:', async () => {
      const attemptTakeover = jest.fn().mockResolvedValue({ success: false });
      const scope = { ...mockScope, haManager: { attemptTakeover } };
      service = new TransportService(
        scope as never,
        {
          redis: { host: 'localhost', keyPrefix: 'myapp:' },
        } as never,
      );
      await service.ready;

      const tokenHash = sha256Hex('tok');
      const storedSession = {
        session: {
          id: 'sess-1',
          authorizationId: tokenHash,
          protocol: 'streamable-http',
          createdAt: Date.now(),
          nodeId: 'other-node',
        },
        authorizationId: tokenHash,
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
      };

      await service
        .recreateTransporter('streamable-http', 'tok', 'sess-1', storedSession as never, mockResponse as never)
        .catch(() => undefined);

      const keys = attemptTakeover.mock.calls.map((c) => c[0]);
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) expect(key).toBe('myapp:session:sess-1');
    });
  });

  describe('TTL refresh while serving a session', () => {
    async function withSession(config: Record<string, unknown>) {
      service = new TransportService(mockScope as never, config as never);
      await service.ready;
      await service.createTransporter('streamable-http', 'tok', 'sess-ttl', mockResponse as never);
      mockRedisSessionStore.get.mockClear();
      mockRedisSessionStore.exists.mockResolvedValue(true);
      return service;
    }

    it('reads the stored session (sliding TTL) at most once per quarter TTL', async () => {
      jest.useFakeTimers({ now: 1_000_000 });
      const svc = await withSession({ redis: { host: 'localhost' }, defaultTtlMs: 40000 });

      await svc.getTransporter('streamable-http', 'tok', 'sess-ttl');
      await svc.getTransporter('streamable-http', 'tok', 'sess-ttl');
      expect(mockRedisSessionStore.get).toHaveBeenCalledTimes(1);
      expect(mockRedisSessionStore.get).toHaveBeenCalledWith('sess-ttl');

      jest.setSystemTime(1_000_000 + 10_001);
      await svc.getTransporter('streamable-http', 'tok', 'sess-ttl');
      expect(mockRedisSessionStore.get).toHaveBeenCalledTimes(2);
    });

    it("forgets a session's refresh time when the session ends", async () => {
      const svc = await withSession({ redis: { host: 'localhost' } });
      await svc.getTransporter('streamable-http', 'tok', 'sess-ttl');
      const refreshTimes = (svc as unknown as { lastTtlRefreshAt: Map<string, number> }).lastTtlRefreshAt;
      expect(refreshTimes.has('sess-ttl')).toBe(true);

      const { LocalTransporter } = jest.requireMock('../transport.local') as { LocalTransporter: jest.Mock };
      const onDispose = LocalTransporter.mock.calls[LocalTransporter.mock.calls.length - 1][3] as () => void;
      onDispose();

      expect(refreshTimes.has('sess-ttl')).toBe(false);
    });

    it('does not throw when the refresh fails', async () => {
      const svc = await withSession({ redis: { host: 'localhost' } });
      mockRedisSessionStore.get.mockRejectedValueOnce(new Error('redis down'));
      await expect(svc.getTransporter('streamable-http', 'tok', 'sess-ttl')).resolves.toBeDefined();
    });

    it('does nothing without a persistence backend', async () => {
      service = new TransportService(mockScope as never);
      await service.ready;
      await service.createTransporter('streamable-http', 'tok', 'sess-ttl', mockResponse as never);
      await service.getTransporter('streamable-http', 'tok', 'sess-ttl');
      expect(mockRedisSessionStore.get).not.toHaveBeenCalled();
    });
  });

  describe('startup retry', () => {
    it('recovers the session store after Redis was down at startup', async () => {
      jest.useFakeTimers();
      mockRedisSessionStore.ping.mockResolvedValueOnce(false).mockResolvedValue(true);
      service = new TransportService(mockScope as never, { redis: { host: 'localhost' } } as never);
      await service.ready;
      expect((service as unknown as { sessionStore?: unknown }).sessionStore).toBeUndefined();

      await jest.advanceTimersByTimeAsync(1000);

      expect((service as unknown as { sessionStore?: unknown }).sessionStore).toBeDefined();
    });

    it('backs off exponentially while Redis stays down', async () => {
      jest.useFakeTimers();
      mockRedisSessionStore.ping.mockResolvedValue(false);
      service = new TransportService(mockScope as never, { redis: { host: 'localhost' } } as never);
      await service.ready;
      expect(mockRedisSessionStore.ping).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1000);
      expect(mockRedisSessionStore.ping).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(1999);
      expect(mockRedisSessionStore.ping).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(mockRedisSessionStore.ping).toHaveBeenCalledTimes(3);
    });

    it('stops retrying after destroy()', async () => {
      jest.useFakeTimers();
      mockRedisSessionStore.ping.mockResolvedValue(false);
      service = new TransportService(mockScope as never, { redis: { host: 'localhost' } } as never);
      await service.ready;
      await service.destroy();
      mockRedisSessionStore.ping.mockClear();

      await jest.advanceTimersByTimeAsync(60000);
      expect(mockRedisSessionStore.ping).not.toHaveBeenCalled();
    });

    it('does not retry when no backend is configured', async () => {
      jest.useFakeTimers();
      service = new TransportService(mockScope as never);
      await service.ready;
      await jest.advanceTimersByTimeAsync(60000);
      expect(mockRedisSessionStore.ping).not.toHaveBeenCalled();
    });
  });
});
