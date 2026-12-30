// file: plugins/plugin-approval/src/__tests__/approval-storage.store.spec.ts

import 'reflect-metadata';

import { createMemoryStorage, createStorage } from '@frontmcp/utils';

import { ApprovalStorageStore, createApprovalMemoryStore } from '../stores/approval-storage.store';
import { ApprovalScope, ApprovalState, type ApprovalRecord } from '../types';

// Mock @frontmcp/utils
jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  return {
    ...actual,
    createStorage: jest.fn().mockResolvedValue({
      namespace: jest.fn().mockReturnValue({
        set: jest.fn(),
        get: jest.fn(),
        delete: jest.fn(),
        exists: jest.fn(),
        keys: jest.fn(),
        mget: jest.fn(),
        mdelete: jest.fn(),
        root: { disconnect: jest.fn() },
      }),
    }),
    createMemoryStorage: jest.fn().mockReturnValue({
      namespace: jest.fn().mockReturnValue({
        set: jest.fn(),
        get: jest.fn(),
        delete: jest.fn(),
        exists: jest.fn(),
        keys: jest.fn(),
        mget: jest.fn(),
        mdelete: jest.fn(),
        root: { disconnect: jest.fn() },
      }),
    }),
  };
});

describe('ApprovalStorageStore', () => {
  let store: ApprovalStorageStore;
  let mockStorage: {
    set: jest.Mock;
    get: jest.Mock;
    delete: jest.Mock;
    exists: jest.Mock;
    keys: jest.Mock;
    mget: jest.Mock;
    mdelete: jest.Mock;
    deleteIfEquals: jest.Mock;
    prefix: string;
    root: { disconnect: jest.Mock; set: jest.Mock; get: jest.Mock };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();

    mockStorage = {
      set: jest.fn(),
      get: jest.fn(),
      delete: jest.fn(),
      exists: jest.fn(),
      keys: jest.fn().mockResolvedValue([]),
      mget: jest.fn().mockResolvedValue([]),
      mdelete: jest.fn().mockResolvedValue(0),
      deleteIfEquals: jest.fn().mockResolvedValue(true),
      prefix: 'approval:',
      root: { disconnect: jest.fn(), set: jest.fn(), get: jest.fn() },
    };

    const mockRootStorage = {
      namespace: jest.fn().mockReturnValue(mockStorage),
    };

    (createStorage as jest.Mock).mockResolvedValue(mockRootStorage);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('constructor', () => {
    it('should create store with default options', () => {
      store = new ApprovalStorageStore();
      expect(store).toBeDefined();
    });

    it('should create store with custom options', () => {
      store = new ApprovalStorageStore({
        namespace: 'custom-approval',
        cleanupIntervalSeconds: 120,
      });
      expect(store).toBeDefined();
    });

    it('should create store with storage instance', () => {
      const mockInstance = {
        namespace: jest.fn().mockReturnValue(mockStorage),
      };
      store = new ApprovalStorageStore({
        storageInstance: mockInstance as any,
      });
      expect(store).toBeDefined();
    });
  });

  describe('initialize', () => {
    it('should initialize with auto storage config', async () => {
      store = new ApprovalStorageStore();
      await store.initialize();

      expect(createStorage).toHaveBeenCalledWith({ type: 'auto' });
    });

    it('should initialize with storage instance', async () => {
      const mockInstance = {
        namespace: jest.fn().mockReturnValue(mockStorage),
      };
      store = new ApprovalStorageStore({
        storageInstance: mockInstance as any,
      });

      await store.initialize();

      expect(mockInstance.namespace).toHaveBeenCalledWith('approval');
    });

    it('should not reinitialize if already initialized', async () => {
      store = new ApprovalStorageStore();
      await store.initialize();
      await store.initialize();

      expect(createStorage).toHaveBeenCalledTimes(1);
    });

    it('should set up cleanup interval', async () => {
      store = new ApprovalStorageStore({ cleanupIntervalSeconds: 60 });
      await store.initialize();

      // Advance timers to trigger cleanup
      jest.advanceTimersByTime(60000);

      expect(mockStorage.keys).toHaveBeenCalled();
    });

    it('should run the next cleanup after one the store failed', async () => {
      store = new ApprovalStorageStore({ cleanupIntervalSeconds: 60 });
      await store.initialize();
      mockStorage.keys.mockRejectedValueOnce(new Error('connection refused'));

      // Jest fails the test for a rejection nobody handles
      await jest.advanceTimersByTimeAsync(60000);
      expect(mockStorage.keys).toHaveBeenCalledTimes(1);
      expect(mockStorage.mget).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(60000);

      expect(mockStorage.keys).toHaveBeenCalledTimes(2);
      expect(mockStorage.mget).toHaveBeenCalledTimes(1);
    });

    it('should not set up cleanup interval if disabled', async () => {
      store = new ApprovalStorageStore({ cleanupIntervalSeconds: 0 });
      await store.initialize();

      // Keys should not be called from cleanup
      mockStorage.keys.mockClear();
      jest.advanceTimersByTime(60000);

      expect(mockStorage.keys).not.toHaveBeenCalled();
    });
  });

  describe('grantApproval', () => {
    beforeEach(async () => {
      store = new ApprovalStorageStore();
      await store.initialize();
    });

    it('should throw if not initialized', async () => {
      const uninitStore = new ApprovalStorageStore();

      await expect(
        uninitStore.grantApproval({
          toolId: 'tool-1',
          scope: ApprovalScope.SESSION,
          sessionId: 'session-1',
          grantedBy: 'user',
        }),
      ).rejects.toThrow('not initialized');
    });

    it('should grant session approval', async () => {
      const result = await store.grantApproval({
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        sessionId: 'session-1',
        grantedBy: 'user',
      });

      expect(result.toolId).toBe('tool-1');
      expect(result.scope).toBe(ApprovalScope.SESSION);
      expect(result.state).toBe(ApprovalState.APPROVED);
      expect(mockStorage.set).toHaveBeenCalled();
    });

    it('should grant user approval', async () => {
      const result = await store.grantApproval({
        toolId: 'tool-1',
        scope: ApprovalScope.USER,
        userId: 'user-1',
        grantedBy: 'admin',
      });

      expect(result.scope).toBe(ApprovalScope.USER);
      expect(result.userId).toBe('user-1');
    });

    it('should grant time-limited approval', async () => {
      const result = await store.grantApproval({
        toolId: 'tool-1',
        scope: ApprovalScope.TIME_LIMITED,
        sessionId: 'session-1',
        ttlMs: 60000,
        grantedBy: 'policy',
      });

      expect(result.ttlMs).toBe(60000);
      expect(result.expiresAt).toBeDefined();
      expect(mockStorage.set).toHaveBeenCalledWith('tool-1:session:session-1:scope:time_limited', expect.any(String), {
        ttlSeconds: 60,
      });
    });

    it('should store a time-limited approval of a session and a user under a time-limited key of its own', async () => {
      await store.grantApproval({
        toolId: 'tool-1',
        scope: ApprovalScope.TIME_LIMITED,
        sessionId: 'session-1',
        userId: 'user-1',
        ttlMs: 60000,
      });

      expect(mockStorage.set).toHaveBeenCalledWith(
        'tool-1:session:session-1:user:user-1:scope:time_limited',
        expect.any(String),
        { ttlSeconds: 60 },
      );
    });

    it('should grant context-specific approval', async () => {
      const context = { type: 'file', identifier: '/path/to/file.txt' };
      const result = await store.grantApproval({
        toolId: 'tool-1',
        scope: ApprovalScope.CONTEXT_SPECIFIC,
        sessionId: 'session-1',
        context,
        grantedBy: 'user',
      });

      expect(result.context).toEqual(context);
    });

    it('should include reason and metadata', async () => {
      const result = await store.grantApproval({
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        sessionId: 'session-1',
        grantedBy: 'user',
        reason: 'User approved via UI',
        metadata: { source: 'dashboard' },
      });

      expect(result.reason).toBe('User approved via UI');
      expect(result.metadata).toEqual({ source: 'dashboard' });
    });

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
      'should reject ttlMs %p instead of storing an approval that never expires',
      async (ttlMs) => {
        await expect(
          store.grantApproval({ toolId: 'tool-1', scope: ApprovalScope.SESSION, sessionId: 'session-1', ttlMs }),
        ).rejects.toThrow('ttlMs must be a positive number');
        expect(mockStorage.set).not.toHaveBeenCalled();
      },
    );

    it('should reject a time-limited approval without ttlMs', async () => {
      await expect(
        store.grantApproval({ toolId: 'tool-1', scope: ApprovalScope.TIME_LIMITED, sessionId: 'session-1' }),
      ).rejects.toThrow('a time-limited approval needs ttlMs');
    });
  });

  describe('getApprovals', () => {
    beforeEach(async () => {
      store = new ApprovalStorageStore();
      await store.initialize();
    });

    it("should read the caller's session, user, time-limited and context keys", async () => {
      mockStorage.get.mockResolvedValue(null);

      await store.getApprovals('tool-1', 'session-1', 'user-1', { type: 'repo', identifier: 'acme' });

      expect(mockStorage.get.mock.calls.map(([key]) => key)).toEqual([
        'tool-1:session:session-1',
        'tool-1:session:session-1:scope:time_limited',
        'tool-1:user:user-1',
        'tool-1:user:user-1:scope:time_limited',
        'tool-1:session:session-1:user:user-1',
        'tool-1:session:session-1:user:user-1:scope:time_limited',
        'tool-1:session:session-1:ctx:repo:acme',
        'tool-1:session:session-1:user:user-1:ctx:repo:acme',
      ]);
    });

    it('should read only the session context key for a caller without a user', async () => {
      mockStorage.get.mockResolvedValue(null);

      await store.getApprovals('tool-1', 'session-1', undefined, { type: 'repo', identifier: 'acme' });

      expect(mockStorage.get.mock.calls.map(([key]) => key)).toEqual([
        'tool-1:session:session-1',
        'tool-1:session:session-1:scope:time_limited',
        'tool-1:session:session-1:ctx:repo:acme',
      ]);
    });

    it('should read only the session keys for a caller without a user or context', async () => {
      mockStorage.get.mockResolvedValue(null);

      await store.getApprovals('tool-1', 'session-1');

      expect(mockStorage.get.mock.calls.map(([key]) => key)).toEqual([
        'tool-1:session:session-1',
        'tool-1:session:session-1:scope:time_limited',
      ]);
    });

    it('should ignore a record stored for another tool under the key', async () => {
      mockStorage.get.mockResolvedValue(
        JSON.stringify({
          toolId: 'other-tool',
          scope: ApprovalScope.SESSION,
          state: ApprovalState.APPROVED,
          sessionId: 'session-1',
          grantedAt: Date.now(),
          grantedBy: { source: 'user' },
        }),
      );

      expect(await store.getApprovals('tool-1', 'session-1')).toEqual([]);
    });
  });

  describe('getApproval', () => {
    beforeEach(async () => {
      store = new ApprovalStorageStore();
      await store.initialize();
    });

    it('should throw if not initialized', async () => {
      const uninitStore = new ApprovalStorageStore();
      await expect(uninitStore.getApproval('tool-1', 'session-1')).rejects.toThrow('not initialized');
    });

    it('should return session approval', async () => {
      const record = {
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        state: ApprovalState.APPROVED,
        sessionId: 'session-1',
        grantedAt: Date.now(),
        grantedBy: { source: 'user' },
      };
      mockStorage.get.mockResolvedValue(JSON.stringify(record));

      const result = await store.getApproval('tool-1', 'session-1');

      expect(result?.toolId).toBe('tool-1');
    });

    it('should return user approval if session not found', async () => {
      const userRecord = {
        toolId: 'tool-1',
        scope: ApprovalScope.USER,
        state: ApprovalState.APPROVED,
        userId: 'user-1',
        grantedAt: Date.now(),
        grantedBy: { source: 'admin' },
      };
      mockStorage.get.mockImplementation(async (key: string) =>
        key === 'tool-1:user:user-1' ? JSON.stringify(userRecord) : null,
      );

      const result = await store.getApproval('tool-1', 'session-1', 'user-1');

      expect(result?.scope).toBe(ApprovalScope.USER);
    });

    it('should return a user-level denial over a session approval (GHSA-r848-p7wf-96rc)', async () => {
      const sessionApproval = {
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        state: ApprovalState.APPROVED,
        sessionId: 'session-1',
        grantedAt: Date.now(),
        grantedBy: { source: 'user' },
      };
      const userDenial = {
        toolId: 'tool-1',
        scope: ApprovalScope.USER,
        state: ApprovalState.DENIED,
        userId: 'user-1',
        grantedAt: Date.now(),
        grantedBy: { source: 'admin' },
      };
      const byKey: Record<string, string> = {
        'tool-1:session:session-1': JSON.stringify(sessionApproval),
        'tool-1:user:user-1': JSON.stringify(userDenial),
      };
      mockStorage.get.mockImplementation(async (key: string) => byKey[key] ?? null);

      const result = await store.getApproval('tool-1', 'session-1', 'user-1');

      expect(result?.state).toBe(ApprovalState.DENIED);
    });

    it('should return undefined if not found', async () => {
      mockStorage.get.mockResolvedValue(null);

      const result = await store.getApproval('tool-1', 'session-1');

      expect(result).toBeUndefined();
    });

    it('should skip expired approvals', async () => {
      const expiredRecord = {
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        state: ApprovalState.APPROVED,
        sessionId: 'session-1',
        grantedAt: Date.now() - 60000,
        expiresAt: Date.now() - 1000, // Expired
        grantedBy: { source: 'user' },
      };
      mockStorage.get.mockResolvedValue(JSON.stringify(expiredRecord));

      const result = await store.getApproval('tool-1', 'session-1');

      expect(result).toBeUndefined();
    });

    it('should return undefined for invalid JSON', async () => {
      mockStorage.get.mockResolvedValue('invalid-json{');

      const result = await store.getApproval('tool-1', 'session-1');

      expect(result).toBeUndefined();
    });
  });

  describe('isApproved', () => {
    beforeEach(async () => {
      store = new ApprovalStorageStore();
      await store.initialize();
    });

    it('should throw if not initialized', async () => {
      const uninitStore = new ApprovalStorageStore();
      await expect(uninitStore.isApproved('tool-1', 'session-1')).rejects.toThrow('not initialized');
    });

    it('should return true for session approval', async () => {
      const record: ApprovalRecord = {
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        state: ApprovalState.APPROVED,
        sessionId: 'session-1',
        grantedAt: Date.now(),
        grantedBy: { source: 'user' },
      };
      mockStorage.get.mockResolvedValue(JSON.stringify(record));

      const result = await store.isApproved('tool-1', 'session-1');

      expect(result).toBe(true);
    });

    it('should return true for user approval', async () => {
      const userRecord: ApprovalRecord = {
        toolId: 'tool-1',
        scope: ApprovalScope.USER,
        state: ApprovalState.APPROVED,
        userId: 'user-1',
        grantedAt: Date.now(),
        grantedBy: { source: 'admin' },
      };
      mockStorage.get.mockImplementation(async (key: string) =>
        key === 'tool-1:user:user-1' ? JSON.stringify(userRecord) : null,
      );

      const result = await store.isApproved('tool-1', 'session-1', 'user-1');

      expect(result).toBe(true);
    });

    it('should return true for context approval', async () => {
      const contextRecord: ApprovalRecord = {
        toolId: 'tool-1',
        scope: ApprovalScope.CONTEXT_SPECIFIC,
        state: ApprovalState.APPROVED,
        sessionId: 'session-1',
        context: { type: 'file', identifier: '/path/file.txt' },
        grantedAt: Date.now(),
        grantedBy: { source: 'user' },
      };
      mockStorage.get.mockResolvedValue(JSON.stringify(contextRecord));

      const result = await store.isApproved('tool-1', 'session-1', undefined, {
        type: 'file',
        identifier: '/path/file.txt',
      });

      expect(result).toBe(true);
    });

    it('should return false if not approved', async () => {
      mockStorage.get.mockResolvedValue(null);

      const result = await store.isApproved('tool-1', 'session-1');

      expect(result).toBe(false);
    });

    it('should return false if expired', async () => {
      const expiredRecord: ApprovalRecord = {
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        state: ApprovalState.APPROVED,
        sessionId: 'session-1',
        grantedAt: Date.now() - 60000,
        expiresAt: Date.now() - 1000,
        grantedBy: { source: 'user' },
      };
      mockStorage.get.mockResolvedValue(JSON.stringify(expiredRecord));

      const result = await store.isApproved('tool-1', 'session-1');

      expect(result).toBe(false);
    });

    it('should return false if state is not APPROVED', async () => {
      const pendingRecord: ApprovalRecord = {
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        state: ApprovalState.PENDING,
        sessionId: 'session-1',
        grantedAt: Date.now(),
        grantedBy: { source: 'user' },
      };
      mockStorage.get.mockResolvedValue(JSON.stringify(pendingRecord));

      const result = await store.isApproved('tool-1', 'session-1');

      expect(result).toBe(false);
    });
  });

  describe('revokeApproval', () => {
    beforeEach(async () => {
      store = new ApprovalStorageStore();
      await store.initialize();
    });

    it('should throw if not initialized', async () => {
      const uninitStore = new ApprovalStorageStore();
      await expect(uninitStore.revokeApproval({ toolId: 'tool-1', sessionId: 'session-1' })).rejects.toThrow(
        'not initialized',
      );
    });

    const deletedKeys = () => mockStorage.deleteIfEquals.mock.calls.map(([key]) => key);

    const stored = (record: Partial<ApprovalRecord>) =>
      JSON.stringify({
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        state: ApprovalState.APPROVED,
        grantedAt: Date.now(),
        grantedBy: { source: 'user' },
        ...record,
      });

    it('should revoke existing approval', async () => {
      mockStorage.keys.mockResolvedValue(['tool-1:session:session-1']);
      mockStorage.mget.mockResolvedValue([stored({ sessionId: 'session-1' })]);

      const result = await store.revokeApproval({
        toolId: 'tool-1',
        sessionId: 'session-1',
      });

      expect(result).toBe(true);
      expect(mockStorage.keys).toHaveBeenCalledWith('tool-1:*');
      expect(deletedKeys()).toEqual(['tool-1:session:session-1']);
    });

    it('should revoke every approval of the tool stored for the session or the user', async () => {
      mockStorage.keys.mockResolvedValue([
        'tool-1:session:session-1',
        'tool-1:user:user-1',
        'tool-1:session:session-1:user:user-1',
        'tool-1:session:session-1:user:user-1:ctx:repo:acme',
        'tool-1:session:session-2',
        'tool-1:user:user-2',
      ]);
      mockStorage.mget.mockResolvedValue([
        stored({ sessionId: 'session-1' }),
        stored({ scope: ApprovalScope.USER, userId: 'user-1' }),
        stored({
          scope: ApprovalScope.TIME_LIMITED,
          sessionId: 'session-1',
          userId: 'user-1',
          expiresAt: Date.now() + 1000,
        }),
        stored({
          scope: ApprovalScope.CONTEXT_SPECIFIC,
          sessionId: 'session-1',
          userId: 'user-1',
          context: { type: 'repo', identifier: 'acme' },
        }),
        stored({ sessionId: 'session-2' }),
        stored({ scope: ApprovalScope.USER, userId: 'user-2' }),
      ]);

      const result = await store.revokeApproval({ toolId: 'tool-1', sessionId: 'session-1', userId: 'user-1' });

      expect(result).toBe(true);
      expect(deletedKeys()).toEqual([
        'tool-1:session:session-1',
        'tool-1:user:user-1',
        'tool-1:session:session-1:user:user-1',
        'tool-1:session:session-1:user:user-1:ctx:repo:acme',
      ]);
    });

    it('should revoke only the given context approval when a context is given', async () => {
      mockStorage.keys.mockResolvedValue([
        'tool-1:session:session-1',
        'tool-1:session:session-1:ctx:repo:acme',
        'tool-1:session:session-1:ctx:repo:other',
      ]);
      mockStorage.mget.mockResolvedValue([
        stored({ sessionId: 'session-1' }),
        stored({
          scope: ApprovalScope.CONTEXT_SPECIFIC,
          sessionId: 'session-1',
          context: { type: 'repo', identifier: 'acme' },
        }),
        stored({
          scope: ApprovalScope.CONTEXT_SPECIFIC,
          sessionId: 'session-1',
          context: { type: 'repo', identifier: 'other' },
        }),
      ]);

      const result = await store.revokeApproval({
        toolId: 'tool-1',
        sessionId: 'session-1',
        context: { type: 'repo', identifier: 'acme' },
      });

      expect(result).toBe(true);
      expect(deletedKeys()).toEqual(['tool-1:session:session-1:ctx:repo:acme']);
    });

    it('should keep denials and records of other tools', async () => {
      mockStorage.keys.mockResolvedValue(['tool-1:session:session-1', 'tool-1:x:session:session-1', 'tool-1:bad']);
      mockStorage.mget.mockResolvedValue([
        stored({ sessionId: 'session-1', state: ApprovalState.DENIED }),
        stored({ toolId: 'tool-1:x', sessionId: 'session-1' }),
        'not json',
      ]);

      const result = await store.revokeApproval({ toolId: 'tool-1', sessionId: 'session-1' });

      expect(result).toBe(false);
      expect(mockStorage.deleteIfEquals).not.toHaveBeenCalled();
    });

    it('should return false without a session, user or context', async () => {
      const result = await store.revokeApproval({ toolId: 'tool-1' });

      expect(result).toBe(false);
      expect(mockStorage.keys).not.toHaveBeenCalled();
    });

    it('should return false if not exists', async () => {
      const result = await store.revokeApproval({
        toolId: 'tool-1',
        sessionId: 'session-1',
      });

      expect(result).toBe(false);
    });
  });

  describe('queryApprovals', () => {
    beforeEach(async () => {
      store = new ApprovalStorageStore();
      await store.initialize();
    });

    it('should throw if not initialized', async () => {
      const uninitStore = new ApprovalStorageStore();
      await expect(uninitStore.queryApprovals({})).rejects.toThrow('not initialized');
    });

    it('should return matching approvals', async () => {
      const record: ApprovalRecord = {
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        state: ApprovalState.APPROVED,
        sessionId: 'session-1',
        grantedAt: Date.now(),
        grantedBy: { source: 'user' },
      };
      mockStorage.keys.mockResolvedValue(['tool-1:session:session-1']);
      mockStorage.mget.mockResolvedValue([JSON.stringify(record)]);

      const results = await store.queryApprovals({
        sessionId: 'session-1',
      });

      expect(results).toHaveLength(1);
      expect(results[0].toolId).toBe('tool-1');
    });

    it('should filter by toolId', async () => {
      const record: ApprovalRecord = {
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        state: ApprovalState.APPROVED,
        sessionId: 'session-1',
        grantedAt: Date.now(),
        grantedBy: { source: 'user' },
      };
      mockStorage.keys.mockResolvedValue(['tool-1:session:session-1']);
      mockStorage.mget.mockResolvedValue([JSON.stringify(record)]);

      const results = await store.queryApprovals({
        toolId: 'tool-2', // Different toolId
      });

      expect(results).toHaveLength(0);
    });

    it('should filter by scope', async () => {
      const record: ApprovalRecord = {
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        state: ApprovalState.APPROVED,
        sessionId: 'session-1',
        grantedAt: Date.now(),
        grantedBy: { source: 'user' },
      };
      mockStorage.keys.mockResolvedValue(['tool-1:session:session-1']);
      mockStorage.mget.mockResolvedValue([JSON.stringify(record)]);

      const results = await store.queryApprovals({
        scope: ApprovalScope.USER, // Different scope
      });

      expect(results).toHaveLength(0);
    });

    it('should skip expired unless includeExpired', async () => {
      const expiredRecord: ApprovalRecord = {
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        state: ApprovalState.APPROVED,
        sessionId: 'session-1',
        grantedAt: Date.now() - 60000,
        expiresAt: Date.now() - 1000,
        grantedBy: { source: 'user' },
      };
      mockStorage.keys.mockResolvedValue(['tool-1:session:session-1']);
      mockStorage.mget.mockResolvedValue([JSON.stringify(expiredRecord)]);

      const results = await store.queryApprovals({});

      expect(results).toHaveLength(0);
    });

    it('should include expired if requested', async () => {
      const expiredRecord: ApprovalRecord = {
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        state: ApprovalState.APPROVED,
        sessionId: 'session-1',
        grantedAt: Date.now() - 60000,
        expiresAt: Date.now() - 1000,
        grantedBy: { source: 'user' },
      };
      mockStorage.keys.mockResolvedValue(['tool-1:session:session-1']);
      mockStorage.mget.mockResolvedValue([JSON.stringify(expiredRecord)]);

      const results = await store.queryApprovals({
        includeExpired: true,
      });

      expect(results).toHaveLength(1);
    });
  });

  describe('clearSessionApprovals', () => {
    beforeEach(async () => {
      store = new ApprovalStorageStore();
      await store.initialize();
    });

    it('should throw if not initialized', async () => {
      const uninitStore = new ApprovalStorageStore();
      await expect(uninitStore.clearSessionApprovals('session-1')).rejects.toThrow('not initialized');
    });

    it('should delete session approvals', async () => {
      const grantedAt = Date.now();
      const recordOf = (toolId: string) =>
        JSON.stringify({
          toolId,
          scope: ApprovalScope.SESSION,
          state: ApprovalState.APPROVED,
          sessionId: 'session-1',
          grantedAt,
          grantedBy: { source: 'user' },
        });
      mockStorage.keys.mockResolvedValue(['tool-1:session:session-1', 'tool-2:session:session-1']);
      mockStorage.mget.mockResolvedValue([recordOf('tool-1'), recordOf('tool-2')]);

      const count = await store.clearSessionApprovals('session-1');

      expect(count).toBe(2);
      expect(mockStorage.deleteIfEquals).toHaveBeenCalledWith('tool-1:session:session-1', recordOf('tool-1'));
      expect(mockStorage.deleteIfEquals).toHaveBeenCalledWith('tool-2:session:session-1', recordOf('tool-2'));
    });

    it('should return 0 if no keys found', async () => {
      mockStorage.keys.mockResolvedValue([]);

      const count = await store.clearSessionApprovals('session-1');

      expect(count).toBe(0);
      expect(mockStorage.mdelete).not.toHaveBeenCalled();
    });

    it('should escape glob metacharacters in sessionId', async () => {
      mockStorage.keys.mockResolvedValue([]);

      await store.clearSessionApprovals('session*[test]?');

      expect(mockStorage.keys).toHaveBeenCalledWith(expect.stringContaining('session\\*\\[test\\]\\?'));
    });

    it('should match the session id exactly, not as a prefix of a longer id', async () => {
      mockStorage.keys.mockResolvedValue([]);

      await store.clearSessionApprovals('session-1');

      expect(mockStorage.keys.mock.calls.map(([pattern]) => pattern)).toEqual([
        '*:session:session-1',
        '*:session:session-1:*',
      ]);
    });
  });

  describe('clearExpiredApprovals', () => {
    beforeEach(async () => {
      store = new ApprovalStorageStore();
      await store.initialize();
    });

    it('should throw if not initialized', async () => {
      const uninitStore = new ApprovalStorageStore();
      await expect(uninitStore.clearExpiredApprovals()).rejects.toThrow('not initialized');
    });

    it('should delete expired approvals', async () => {
      const expiredRecord: ApprovalRecord = {
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        state: ApprovalState.APPROVED,
        sessionId: 'session-1',
        grantedAt: Date.now() - 60000,
        expiresAt: Date.now() - 1000,
        grantedBy: { source: 'user' },
      };
      mockStorage.keys.mockResolvedValue(['tool-1:session:session-1']);
      mockStorage.mget.mockResolvedValue([JSON.stringify(expiredRecord)]);

      const count = await store.clearExpiredApprovals();

      expect(count).toBe(1);
      expect(mockStorage.deleteIfEquals).toHaveBeenCalledWith(
        'tool-1:session:session-1',
        JSON.stringify(expiredRecord),
      );
    });

    it('should not delete non-expired approvals', async () => {
      const record: ApprovalRecord = {
        toolId: 'tool-1',
        scope: ApprovalScope.SESSION,
        state: ApprovalState.APPROVED,
        sessionId: 'session-1',
        grantedAt: Date.now(),
        expiresAt: Date.now() + 60000, // Not expired
        grantedBy: { source: 'user' },
      };
      mockStorage.keys.mockResolvedValue(['tool-1:session:session-1']);
      mockStorage.mget.mockResolvedValue([JSON.stringify(record)]);

      const count = await store.clearExpiredApprovals();

      expect(count).toBe(0);
      expect(mockStorage.deleteIfEquals).not.toHaveBeenCalled();
    });
  });

  describe('getStats', () => {
    beforeEach(async () => {
      store = new ApprovalStorageStore();
      await store.initialize();
    });

    it('should throw if not initialized', async () => {
      const uninitStore = new ApprovalStorageStore();
      await expect(uninitStore.getStats()).rejects.toThrow('not initialized');
    });

    it('should return approval statistics', async () => {
      const records = [
        {
          toolId: 'tool-1',
          scope: ApprovalScope.SESSION,
          state: ApprovalState.APPROVED,
          grantedAt: Date.now(),
          grantedBy: { source: 'user' },
        },
        {
          toolId: 'tool-2',
          scope: ApprovalScope.USER,
          state: ApprovalState.APPROVED,
          grantedAt: Date.now(),
          grantedBy: { source: 'admin' },
        },
        {
          toolId: 'tool-3',
          scope: ApprovalScope.SESSION,
          state: ApprovalState.PENDING,
          grantedAt: Date.now(),
          grantedBy: { source: 'user' },
        },
      ];
      mockStorage.keys.mockResolvedValue(['tool-1:session:s1', 'tool-2:user:u1', 'tool-3:session:s1']);
      mockStorage.mget.mockResolvedValue(records.map((r) => JSON.stringify(r)));

      const stats = await store.getStats();

      expect(stats.totalApprovals).toBe(3);
      expect(stats.byScope[ApprovalScope.SESSION]).toBe(2);
      expect(stats.byScope[ApprovalScope.USER]).toBe(1);
      expect(stats.byState[ApprovalState.APPROVED]).toBe(2);
      expect(stats.byState[ApprovalState.PENDING]).toBe(1);
    });
  });

  describe('close', () => {
    it('should disconnect owned storage', async () => {
      store = new ApprovalStorageStore();
      await store.initialize();

      await store.close();

      expect(mockStorage.root.disconnect).toHaveBeenCalled();
    });

    it('should not disconnect external storage', async () => {
      const externalStorage = {
        namespace: jest.fn().mockReturnValue(mockStorage),
      };
      store = new ApprovalStorageStore({
        storageInstance: externalStorage as any,
      });
      await store.initialize();

      await store.close();

      expect(mockStorage.root.disconnect).not.toHaveBeenCalled();
    });

    it('should clear cleanup interval', async () => {
      store = new ApprovalStorageStore({ cleanupIntervalSeconds: 60 });
      await store.initialize();

      await store.close();

      // Verify interval is cleared by advancing time
      mockStorage.keys.mockClear();
      jest.advanceTimersByTime(120000);
      expect(mockStorage.keys).not.toHaveBeenCalled();
    });
  });
});

describe('createApprovalMemoryStore', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should create store with memory storage', () => {
    const store = createApprovalMemoryStore();
    expect(store).toBeInstanceOf(ApprovalStorageStore);
    expect(createMemoryStorage).toHaveBeenCalled();
  });

  it('should pass options to store', () => {
    const store = createApprovalMemoryStore({
      namespace: 'custom',
      cleanupIntervalSeconds: 120,
    });
    expect(store).toBeInstanceOf(ApprovalStorageStore);
  });
});

describe('parseRecord edge cases', () => {
  let store: ApprovalStorageStore;
  let mockStorage: {
    set: jest.Mock;
    get: jest.Mock;
    delete: jest.Mock;
    exists: jest.Mock;
    keys: jest.Mock;
    mget: jest.Mock;
    mdelete: jest.Mock;
    root: { disconnect: jest.Mock };
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.useFakeTimers();

    mockStorage = {
      set: jest.fn(),
      get: jest.fn(),
      delete: jest.fn(),
      exists: jest.fn(),
      keys: jest.fn().mockResolvedValue([]),
      mget: jest.fn().mockResolvedValue([]),
      mdelete: jest.fn().mockResolvedValue(0),
      root: { disconnect: jest.fn() },
    };

    const mockRootStorage = {
      namespace: jest.fn().mockReturnValue(mockStorage),
    };

    (createStorage as jest.Mock).mockResolvedValue(mockRootStorage);

    store = new ApprovalStorageStore({ cleanupIntervalSeconds: 0 });
    await store.initialize();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('should return undefined for invalid JSON from storage', async () => {
    mockStorage.get.mockResolvedValue('not-valid-json{{{');

    const result = await store.getApproval('tool-1', 'session-1');
    expect(result).toBeUndefined();
  });

  it('should return undefined for valid JSON that fails schema validation', async () => {
    mockStorage.get.mockResolvedValue(JSON.stringify({ invalid: 'record', missing: 'fields' }));

    const result = await store.getApproval('tool-1', 'session-1');
    expect(result).toBeUndefined();
  });

  it('should return undefined for null value from storage', async () => {
    mockStorage.get.mockResolvedValue(null);

    const result = await store.getApproval('tool-1', 'session-1');
    expect(result).toBeUndefined();
  });
});
