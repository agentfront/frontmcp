/**
 * Encrypted Elicitation Store Tests
 *
 * Tests for the encrypted wrapper around ElicitationStore.
 */

import { SqliteElicitationStore } from '@frontmcp/storage-sqlite';
import { createMemoryStorage, type RootStorage } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../../../common';
import type { ElicitResult, FallbackExecutionResult, PendingElicitFallback } from '../../elicitation.types';
import type { ElicitationStore, PendingElicitRecord } from '../elicitation.store';
import { EncryptedElicitationStore } from '../encrypted-elicitation.store';
import { StorageElicitationStore } from '../storage-elicitation.store';

/**
 * Creates a deferred promise that can be resolved externally.
 * Used for promise-based waiting in tests instead of fixed timeouts.
 */
function createDeferredPromise<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('EncryptedElicitationStore', () => {
  const testSecret = 'test-server-secret-for-encryption';
  const testSessionId1 = 'session-abc-123';
  const testSessionId2 = 'session-def-456';

  let storage: RootStorage;
  let baseStore: StorageElicitationStore;
  let encryptedStore: EncryptedElicitationStore;

  beforeEach(async () => {
    storage = createMemoryStorage({ prefix: 'test:elicit:' });
    await storage.connect();
    baseStore = new StorageElicitationStore(storage);
    encryptedStore = new EncryptedElicitationStore(baseStore, { secret: testSecret });
  });

  afterEach(async () => {
    await encryptedStore.destroy();
    await storage.disconnect();
  });

  it("deletes the session's latest record as it is stored, without reading what it says", async () => {
    const record: PendingElicitRecord = {
      elicitId: 'elicit-1',
      sessionId: testSessionId1,
      createdAt: Date.now(),
      expiresAt: Date.now() + 300_000,
      message: 'Weiter? \u2192 "ja" \ud83d\ude00 \ud800',
      mode: 'form',
      requestedSchema: { type: 'object', properties: { '10': { minimum: -0 }, '9': { multipleOf: 1e-7 } } },
    };
    for (const store of [baseStore, encryptedStore]) {
      await store.setPending(record);
      expect(await storage.count('*')).toBe(2);

      await store.deletePending(testSessionId1, 'elicit-1');

      expect(await storage.count('*')).toBe(0);
    }
  });

  it('deletes the question it is told, and keeps another one under the same elicitation ID', async () => {
    const record: PendingElicitRecord = {
      elicitId: 'elicit-1',
      sessionId: testSessionId1,
      createdAt: Date.now(),
      expiresAt: Date.now() + 300_000,
      message: 'Go on now?',
      mode: 'form',
      questionId: 'question 2',
    };
    await encryptedStore.setPending(record);

    await encryptedStore.deletePending(testSessionId1, 'elicit-1', 'question 1');
    expect(await encryptedStore.getPending(testSessionId1, 'elicit-1')).toEqual(record);

    await encryptedStore.deletePending(testSessionId1, 'elicit-1', 'question 2');
    expect(await storage.count('*')).toBe(0);
  });

  describe('setPending / getPending', () => {
    it('should store and retrieve pending record', async () => {
      const record: PendingElicitRecord = {
        elicitId: 'elicit-123',
        sessionId: testSessionId1,
        createdAt: Date.now(),
        expiresAt: Date.now() + 300000,
        message: 'Test message',
        mode: 'form',
      };

      await encryptedStore.setPending(record);
      const retrieved = await encryptedStore.getPending(testSessionId1);

      expect(retrieved).toEqual(record);
    });

    it('should encrypt data in storage (only minimal metadata stored in plaintext)', async () => {
      const record: PendingElicitRecord = {
        elicitId: 'elicit-123',
        sessionId: testSessionId1,
        createdAt: Date.now(),
        expiresAt: Date.now() + 300000,
        message: 'Secret message',
        mode: 'form',
      };

      await encryptedStore.setPending(record);

      // Read directly from base store - should have encrypted blob
      const rawRecord = await baseStore.getPending(testSessionId1);
      expect(rawRecord).toBeTruthy();

      // The raw record should have __encrypted field
      const rawWithEncrypted = rawRecord as unknown as { __encrypted?: unknown };
      expect(rawWithEncrypted.__encrypted).toBeTruthy();

      // Only minimal metadata should be stored in plaintext (for storage key and TTL)
      expect(rawRecord?.sessionId).toBe(record.sessionId);
      expect(rawRecord?.elicitId).toBe(record.elicitId);
      expect(rawRecord?.createdAt).toBe(record.createdAt);
      expect(rawRecord?.expiresAt).toBe(record.expiresAt);

      // Sensitive fields should NOT be stored in plaintext (they're inside the encrypted blob)
      expect(rawRecord?.message).toBeUndefined();
      expect(rawRecord?.mode).toBeUndefined();
    });

    it('should not decrypt with wrong session', async () => {
      const record: PendingElicitRecord = {
        elicitId: 'elicit-123',
        sessionId: testSessionId1,
        createdAt: Date.now(),
        expiresAt: Date.now() + 300000,
        message: 'Test message',
        mode: 'form',
      };

      await encryptedStore.setPending(record);

      // Try to get with different session - should fail to decrypt
      const retrieved = await encryptedStore.getPending(testSessionId2);
      expect(retrieved).toBeNull();
    });
  });

  describe('setPendingFallback / getPendingFallback', () => {
    it('should store and retrieve pending fallback', async () => {
      const record: PendingElicitFallback = {
        elicitId: 'elicit-fallback-123',
        sessionId: testSessionId1,
        toolName: 'testTool',
        toolInput: { param: 'value' },
        elicitMessage: 'Please confirm',
        elicitSchema: { type: 'object' },
        createdAt: Date.now(),
        expiresAt: Date.now() + 300000,
      };

      await encryptedStore.setPendingFallback(record);
      const retrieved = await encryptedStore.getPendingFallback(record.elicitId, testSessionId1);

      expect(retrieved).toEqual(record);
    });

    it('should use sessionId from stored record if not provided', async () => {
      const record: PendingElicitFallback = {
        elicitId: 'elicit-fallback-123',
        sessionId: testSessionId1,
        toolName: 'testTool',
        toolInput: { param: 'value' },
        elicitMessage: 'Please confirm',
        elicitSchema: { type: 'object' },
        createdAt: Date.now(),
        expiresAt: Date.now() + 300000,
      };

      await encryptedStore.setPendingFallback(record);

      // Get without passing sessionId - should still work because sessionId is preserved
      const retrieved = await encryptedStore.getPendingFallback(record.elicitId);
      expect(retrieved).toEqual(record);
    });
  });

  describe('setResolvedResult / getResolvedResult', () => {
    it('should store and retrieve resolved result', async () => {
      const elicitId = 'elicit-resolved-123';
      const result: ElicitResult<unknown> = {
        status: 'accept',
        content: { confirmed: true },
      };

      await encryptedStore.setResolvedResult(elicitId, result, testSessionId1);
      const retrieved = await encryptedStore.getResolvedResult(elicitId, testSessionId1);

      expect(retrieved).toBeTruthy();
      expect(retrieved?.elicitId).toBe(elicitId);
      expect(retrieved?.result).toEqual(result);
    });

    it('should not decrypt with wrong session', async () => {
      const elicitId = 'elicit-resolved-123';
      const result: ElicitResult<unknown> = {
        status: 'accept',
        content: { secret: 'data' },
      };

      await encryptedStore.setResolvedResult(elicitId, result, testSessionId1);
      const retrieved = await encryptedStore.getResolvedResult(elicitId, testSessionId2);

      expect(retrieved).toBeNull();
    });

    it('opens a result from the SQLite store, for its own question only', async () => {
      const sqliteStore = new SqliteElicitationStore({ path: ':memory:' });
      const overSqlite = new EncryptedElicitationStore(sqliteStore as unknown as ElicitationStore, {
        secret: testSecret,
      });
      const result: ElicitResult<unknown> = { status: 'accept', content: { confirmed: true } };
      try {
        await overSqlite.setResolvedResult('pay', result, testSessionId1);
        const stored = await sqliteStore.getResolvedResult('pay');
        await sqliteStore.setResolvedResult('refund', { status: 'accept', ...stored });
        await sqliteStore.setResolvedResult('plain', { status: 'accept' });

        expect(await overSqlite.getResolvedResult('pay', testSessionId1)).toMatchObject({ elicitId: 'pay', result });
        expect(await overSqlite.getResolvedResult('pay', testSessionId2)).toBeNull();
        expect(await overSqlite.getResolvedResult('refund', testSessionId1)).toBeNull();
        expect(await overSqlite.getResolvedResult('plain', testSessionId1)).toBeNull();
      } finally {
        await overSqlite.destroy();
      }
    });

    it.each(['text', 7, true])('reads %j, a stored result that is no object, as missing', async (value) => {
      const sqliteStore = new SqliteElicitationStore({ path: ':memory:' });
      const overSqlite = new EncryptedElicitationStore(sqliteStore as unknown as ElicitationStore, {
        secret: testSecret,
      });
      try {
        await sqliteStore.setResolvedResult('pay', value as never);
        expect(await overSqlite.getResolvedResult('pay', testSessionId1)).toBeNull();
      } finally {
        await overSqlite.destroy();
      }
    });
  });

  describe('a subscriber that throws', () => {
    const throwing = () => {
      throw new Error('subscriber failed');
    };

    it.each([testSessionId1, undefined])('leaves the store running, subscribed with session %s', async (sessionId) => {
      const error = jest.fn();
      const logger = { error, warn: jest.fn(), debug: jest.fn() } as unknown as FrontMcpLogger;
      const store = new EncryptedElicitationStore(baseStore, { secret: testSecret, logger });
      const subscribeResult = jest.spyOn(baseStore, 'subscribeResult').mockResolvedValue(async () => undefined);
      const subscribeFallback = jest
        .spyOn(baseStore, 'subscribeFallbackResult')
        .mockResolvedValue(async () => undefined);
      const publishResult = jest.spyOn(baseStore, 'publishResult');
      const publishFallback = jest.spyOn(baseStore, 'publishFallbackResult');
      await store.subscribeResult('pay', throwing, sessionId);
      await store.subscribeFallbackResult('pay', throwing, sessionId);
      await store.publishResult('pay', testSessionId1, { status: 'accept' });
      await store.publishFallbackResult('pay', testSessionId1, { success: true });

      await subscribeResult.mock.calls[0][1](publishResult.mock.calls[0][2]);
      await subscribeFallback.mock.calls[0][1](publishFallback.mock.calls[0][2]);

      const logged = expect.objectContaining({ elicitId: 'pay', error: 'subscriber failed' });
      expect(error.mock.calls).toEqual([
        [expect.any(String), logged],
        [expect.any(String), logged],
      ]);
    });
  });

  describe('publishResult / subscribeResult', () => {
    it('should publish and receive encrypted result', async () => {
      const elicitId = 'elicit-pubsub-123';
      const expectedResult: ElicitResult<{ data: string }> = {
        status: 'accept',
        content: { data: 'test-value' },
      };

      const { promise: receivedPromise, resolve: resolveReceived } = createDeferredPromise<ElicitResult<unknown>>();

      // Subscribe first
      const unsubscribe = await encryptedStore.subscribeResult(
        elicitId,
        (result) => {
          resolveReceived(result);
        },
        testSessionId1,
      );

      // Publish result
      await encryptedStore.publishResult(elicitId, testSessionId1, expectedResult);

      // Wait for pub/sub using promise
      const receivedResult = await receivedPromise;

      // Check received
      expect(receivedResult).toEqual(expectedResult);

      await unsubscribe();
    });
  });

  describe('cross-session isolation', () => {
    it('should isolate pending records between sessions', async () => {
      const record1: PendingElicitRecord = {
        elicitId: 'elicit-1',
        sessionId: testSessionId1,
        createdAt: Date.now(),
        expiresAt: Date.now() + 300000,
        message: 'Session 1 message',
        mode: 'form',
      };

      const record2: PendingElicitRecord = {
        elicitId: 'elicit-2',
        sessionId: testSessionId2,
        createdAt: Date.now(),
        expiresAt: Date.now() + 300000,
        message: 'Session 2 message',
        mode: 'form',
      };

      await encryptedStore.setPending(record1);
      await encryptedStore.setPending(record2);

      // Each session can only access its own record
      const retrieved1 = await encryptedStore.getPending(testSessionId1);
      const retrieved2 = await encryptedStore.getPending(testSessionId2);

      expect(retrieved1).toEqual(record1);
      expect(retrieved2).toEqual(record2);

      // Cross-session access fails (trying to decrypt with wrong key)
      // Note: This test is implicit because getPending uses the sessionId for both lookup and decryption
    });

    it('should isolate resolved results between sessions', async () => {
      const elicitId1 = 'elicit-result-1';
      const elicitId2 = 'elicit-result-2';

      const result1: ElicitResult<unknown> = { status: 'accept', content: { session: 1 } };
      const result2: ElicitResult<unknown> = { status: 'accept', content: { session: 2 } };

      await encryptedStore.setResolvedResult(elicitId1, result1, testSessionId1);
      await encryptedStore.setResolvedResult(elicitId2, result2, testSessionId2);

      // Each session can only access its own result
      const retrieved1 = await encryptedStore.getResolvedResult(elicitId1, testSessionId1);
      const retrieved2 = await encryptedStore.getResolvedResult(elicitId2, testSessionId2);

      expect(retrieved1?.result).toEqual(result1);
      expect(retrieved2?.result).toEqual(result2);

      // Cross-session access fails
      const cross1 = await encryptedStore.getResolvedResult(elicitId1, testSessionId2);
      const cross2 = await encryptedStore.getResolvedResult(elicitId2, testSessionId1);

      expect(cross1).toBeNull();
      expect(cross2).toBeNull();
    });
  });

  describe('records that are not encrypted', () => {
    it('should read a pending record that is not encrypted as missing', async () => {
      const record: PendingElicitRecord = {
        elicitId: 'elicit-unencrypted',
        sessionId: testSessionId1,
        createdAt: Date.now(),
        expiresAt: Date.now() + 300000,
        message: 'Unencrypted message',
        mode: 'form',
      };

      await baseStore.setPending(record);

      expect(await encryptedStore.getPending(testSessionId1)).toBeNull();
    });

    it('should read a fallback record that is not encrypted as missing', async () => {
      const record: PendingElicitFallback = {
        elicitId: 'elicit-unencrypted-fallback',
        sessionId: testSessionId1,
        toolName: 'unencryptedTool',
        toolInput: {},
        elicitMessage: 'Unencrypted message',
        elicitSchema: {},
        createdAt: Date.now(),
        expiresAt: Date.now() + 300000,
      };

      await baseStore.setPendingFallback(record);

      expect(await encryptedStore.getPendingFallback(record.elicitId, testSessionId1)).toBeNull();
    });

    it('should read a resolved result that is not encrypted as missing', async () => {
      const elicitId = 'elicit-unencrypted-resolved';
      const result: ElicitResult<unknown> = {
        status: 'accept',
        content: { data: 'unencrypted' },
      };

      // Store unencrypted result directly in base store
      await baseStore.setResolvedResult(elicitId, result);

      expect(await encryptedStore.getResolvedResult(elicitId, testSessionId1)).toBeNull();
    });
  });

  it('hands a published answer to the subscribers of its own question', async () => {
    const heard: string[] = [];
    const listen = (elicitId: string, questionId?: string) =>
      encryptedStore.subscribeResult(
        elicitId,
        (result) => void heard.push(`${elicitId} ${questionId}: ${result.status}`),
        testSessionId1,
        questionId,
      );
    await listen('pay', 'first');
    await listen('pay', 'second');
    await listen('refund');

    await encryptedStore.publishResult('pay', testSessionId1, { status: 'decline' }, 'second');
    await encryptedStore.publishResult('refund', testSessionId1, { status: 'accept' });
    for (let tries = 0; heard.length < 2 && tries < 200; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(heard.sort()).toEqual(['pay second: decline', 'refund undefined: accept']);
  });

  describe('publishFallbackResult / subscribeFallbackResult', () => {
    it('should publish and receive encrypted fallback result', async () => {
      const elicitId = 'elicit-fallback-pubsub-123';
      const expectedResult: FallbackExecutionResult = {
        success: true,
        result: {
          content: [{ type: 'text', text: 'Tool executed successfully' }],
        },
      };

      const { promise: receivedPromise, resolve: resolveReceived } = createDeferredPromise<FallbackExecutionResult>();

      // Subscribe first
      const unsubscribe = await encryptedStore.subscribeFallbackResult(
        elicitId,
        (result) => {
          resolveReceived(result);
        },
        testSessionId1,
      );

      // Publish result
      await encryptedStore.publishFallbackResult(elicitId, testSessionId1, expectedResult);

      // Wait for pub/sub using promise
      const receivedResult = await receivedPromise;

      // Check received
      expect(receivedResult).toEqual(expectedResult);

      await unsubscribe();
    });

    it('should publish and receive error fallback result', async () => {
      const elicitId = 'elicit-fallback-error-123';
      const expectedResult: FallbackExecutionResult = {
        success: false,
        error: 'Tool execution failed',
      };

      const { promise: receivedPromise, resolve: resolveReceived } = createDeferredPromise<FallbackExecutionResult>();

      const unsubscribe = await encryptedStore.subscribeFallbackResult(
        elicitId,
        (result) => {
          resolveReceived(result);
        },
        testSessionId1,
      );

      await encryptedStore.publishFallbackResult(elicitId, testSessionId1, expectedResult);

      const receivedResult = await receivedPromise;

      expect(receivedResult).toEqual(expectedResult);

      await unsubscribe();
    });

    it('should handle multiple subscribers to same elicitId', async () => {
      const elicitId = 'elicit-fallback-multi-123';
      const expectedResult: FallbackExecutionResult = {
        success: true,
        result: { content: [] },
      };

      // For multiple subscribers, use two deferred promises
      const { promise: receivedPromise1, resolve: resolveReceived1 } = createDeferredPromise<FallbackExecutionResult>();
      const { promise: receivedPromise2, resolve: resolveReceived2 } = createDeferredPromise<FallbackExecutionResult>();

      const unsubscribe1 = await encryptedStore.subscribeFallbackResult(
        elicitId,
        (result) => {
          resolveReceived1(result);
        },
        testSessionId1,
      );

      const unsubscribe2 = await encryptedStore.subscribeFallbackResult(
        elicitId,
        (result) => {
          resolveReceived2(result);
        },
        testSessionId1,
      );

      await encryptedStore.publishFallbackResult(elicitId, testSessionId1, expectedResult);

      // Wait for both subscribers to receive the result
      const [receivedResult1, receivedResult2] = await Promise.all([receivedPromise1, receivedPromise2]);

      expect(receivedResult1).toEqual(expectedResult);
      expect(receivedResult2).toEqual(expectedResult);

      await unsubscribe1();
      await unsubscribe2();
    });
  });

  describe('destroy', () => {
    it('should clean up underlying store', async () => {
      // Create a spy on the base store destroy method
      const destroySpy = jest.spyOn(baseStore, 'destroy');

      await encryptedStore.destroy();

      expect(destroySpy).toHaveBeenCalled();
    });
  });
});
