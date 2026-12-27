/**
 * Storage Elicitation Store Tests
 *
 * Tests for the storage-based elicitation store.
 */

import {
  createMemoryStorage,
  createRootStorage,
  MemoryStorageAdapter,
  StorageNotSupportedError,
  type RootStorage,
} from '@frontmcp/utils';

import type { ElicitResult, FallbackExecutionResult, PendingElicitFallback } from '../../elicitation.types';
import type { PendingElicitRecord } from '../elicitation.store';
import { StorageElicitationStore } from '../storage-elicitation.store';

describe('StorageElicitationStore', () => {
  const testSessionId = 'session-abc-123';

  let storage: RootStorage;
  let store: StorageElicitationStore;

  beforeEach(async () => {
    storage = createMemoryStorage({ prefix: 'test:elicit:' });
    await storage.connect();
    store = new StorageElicitationStore(storage);
  });

  afterEach(async () => {
    await store.destroy();
    await storage.disconnect();
  });

  describe('a question asked while the one before it is deleted', () => {
    const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

    /** Reads or deletes at once, or so late that a test can store something in between. */
    class LateStorage extends MemoryStorageAdapter {
      late: Promise<void> | undefined;

      constructor(
        private readonly isLate: 'reads' | 'deletes',
        private readonly comparesInOneStep: boolean,
        private readonly lateKeys = '',
      ) {
        super();
      }

      override async get(key: string) {
        const value = await super.get(key);
        if (this.isLate === 'reads' && key.includes(this.lateKeys)) await this.late;
        return value;
      }

      override async delete(key: string) {
        if (this.isLate === 'deletes' && key.includes(this.lateKeys)) await this.late;
        return super.delete(key);
      }

      override async deleteIfEquals(key: string, expected: string) {
        if (!this.comparesInOneStep) throw new StorageNotSupportedError('deleteIfEquals', 'this storage');
        if (this.isLate === 'deletes' && key.includes(this.lateKeys)) await this.late;
        return super.deleteIfEquals(key, expected);
      }
    }

    const asked = (elicitId: string, questionId?: string): PendingElicitRecord => ({
      elicitId,
      sessionId: testSessionId,
      createdAt: Date.now(),
      expiresAt: Date.now() + 300_000,
      message: 'Go on?',
      mode: 'form',
      ...(questionId && { questionId }),
    });

    it.each([
      ['reads late', new LateStorage('reads', true), 'first'],
      ['deletes late', new LateStorage('deletes', true), 'first'],
      ['deletes late, and is not told which one to delete', new LateStorage('deletes', true), undefined],
      ['reads late, and has no compare-and-delete', new LateStorage('reads', false), 'first'],
    ])("stays the session's latest in a storage that %s", async (_storage, adapter, elicitId) => {
      await adapter.connect();
      const lateStore = new StorageElicitationStore(createRootStorage(adapter));
      await lateStore.setPending(asked('first'));
      let goOn: () => void = () => undefined;
      adapter.late = new Promise((resolve) => (goOn = resolve));

      const deleted = lateStore.deletePending(testSessionId, elicitId);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const second = asked('second');
      await lateStore.setPending(second);
      goOn();
      await deleted;

      expect(await lateStore.getPending(testSessionId)).toEqual(second);
      expect(await lateStore.getPending(testSessionId, 'first')).toBeNull();
      expect(await lateStore.getPending(testSessionId, 'second')).toEqual(second);
      await adapter.disconnect();
    });

    it.each([
      ['reads late', new LateStorage('reads', true), 'first'],
      ['deletes late', new LateStorage('deletes', true), 'first'],
      ['deletes late, and is not told which one to delete', new LateStorage('deletes', true), undefined],
      ['reads late, and has no compare-and-delete', new LateStorage('reads', false), 'first'],
      ['deletes the record under its id late', new LateStorage('deletes', true, 'pending-elicit'), 'first'],
    ])('is kept when it has the same id, in a storage that %s', async (_storage, adapter, elicitId) => {
      await adapter.connect();
      const lateStore = new StorageElicitationStore(createRootStorage(adapter));
      await lateStore.setPending(asked('first', 'question 1'));
      let goOn: () => void = () => undefined;
      adapter.late = new Promise((resolve) => (goOn = resolve));

      const deleted = lateStore.deletePending(testSessionId, elicitId, elicitId && 'question 1');
      await tick();
      const again = asked('first', 'question 2');
      await lateStore.setPending(again);
      goOn();
      await deleted;

      expect(await lateStore.getPending(testSessionId)).toEqual(again);
      expect(await lateStore.getPending(testSessionId, 'first')).toEqual(again);
      await adapter.disconnect();
    });

    it('is kept when the one before it is read as its time is over', async () => {
      const adapter = new LateStorage('reads', true);
      await adapter.connect();
      const lateStore = new StorageElicitationStore(createRootStorage(adapter));
      const first = { ...asked('first', 'question 1'), expiresAt: Date.now() + 2_000 };
      await lateStore.setPending(first);
      let goOn: () => void = () => undefined;
      adapter.late = new Promise((resolve) => (goOn = resolve));

      const read = lateStore.getPending(testSessionId, 'first');
      await tick();
      const again = asked('first', 'question 2');
      await lateStore.setPending(again);
      const clock = jest.spyOn(Date, 'now').mockReturnValue(first.expiresAt + 1);
      goOn();
      try {
        expect(await read).toBeNull();
      } finally {
        clock.mockRestore();
      }

      expect(await lateStore.getPending(testSessionId)).toEqual(again);
      expect(await lateStore.getPending(testSessionId, 'first')).toEqual(again);
      await adapter.disconnect();
    });

    it.each([
      ['names both ids', 'first'],
      ['names the question alone', undefined],
    ])('is kept when the deletion of the one before it begins later and %s', async (_which, elicitId) => {
      const again = asked('first', 'question 2');
      await store.setPending(asked('first', 'question 1'));
      await store.setPending(again);

      await store.deletePending(testSessionId, elicitId, 'question 1');
      expect(await store.getPending(testSessionId)).toEqual(again);
      expect(await store.getPending(testSessionId, 'first')).toEqual(again);

      await store.deletePending(testSessionId, elicitId, 'question 2');
      expect(await store.getPending(testSessionId)).toBeNull();
      expect(await store.getPending(testSessionId, 'first')).toBeNull();
    });

    it.each([
      ['never ends', () => new Promise<void>(() => undefined)],
      ['fails', () => Promise.reject(new Error('The store is out of reach'))],
    ])('waits for nothing, nor does the answer to the one before it, when its deletion %s', async (_how, late) => {
      const adapter = new LateStorage('deletes', true);
      await adapter.connect();
      const lateStore = new StorageElicitationStore(createRootStorage(adapter));
      await lateStore.setPending(asked('first', 'question 1'));
      const again = asked('first', 'question 2');
      const isStored = new Promise<void>((resolve, reject) => {
        const heard = () => void lateStore.setPending(again).then(resolve, reject);
        void lateStore.subscribeResult('first', heard, testSessionId, 'question 1');
      });
      adapter.late = late();
      adapter.late.catch(() => undefined);

      lateStore.publishResult('first', testSessionId, { status: 'decline' }, 'question 1').catch(() => undefined);

      await isStored;
      expect(await lateStore.getPending(testSessionId, 'first')).toEqual(again);
      await adapter.disconnect();
    });
  });

  it.each([
    ['names the question it answers', 'question 1'],
    ['names none', undefined],
  ])('hands an answer on as it is when it %s', async (_which, questionId) => {
    const heard = jest.fn();
    await store.subscribeResult('elicit-1', heard, testSessionId, 'question 1');

    await store.publishResult('elicit-1', testSessionId, { status: 'accept', content: { count: 1 } }, questionId);

    expect(heard.mock.calls).toEqual([[{ status: 'accept', content: { count: 1 } }]]);
  });

  describe('pending elicitation', () => {
    it('should store and retrieve pending record', async () => {
      const record: PendingElicitRecord = {
        elicitId: 'elicit-123',
        sessionId: testSessionId,
        createdAt: Date.now(),
        expiresAt: Date.now() + 300000,
        message: 'Test message',
        mode: 'form',
      };

      await store.setPending(record);
      const retrieved = await store.getPending(testSessionId);

      expect(retrieved).toEqual(record);
    });

    it('should return null for non-existent record', async () => {
      const retrieved = await store.getPending('non-existent-session');
      expect(retrieved).toBeNull();
    });

    it('should delete pending record', async () => {
      const record: PendingElicitRecord = {
        elicitId: 'elicit-delete-123',
        sessionId: testSessionId,
        createdAt: Date.now(),
        expiresAt: Date.now() + 300000,
        message: 'Test message',
        mode: 'form',
      };

      await store.setPending(record);
      await store.deletePending(testSessionId);
      const retrieved = await store.getPending(testSessionId);

      expect(retrieved).toBeNull();
    });

    it('should not store expired record', async () => {
      const record: PendingElicitRecord = {
        elicitId: 'elicit-expired-123',
        sessionId: testSessionId,
        createdAt: Date.now() - 1000,
        expiresAt: Date.now() - 500, // Already expired
        message: 'Expired message',
        mode: 'form',
      };

      await store.setPending(record);
      const retrieved = await store.getPending(testSessionId);

      expect(retrieved).toBeNull();
    });

    it('keeps each open elicitation of a session under its own id', async () => {
      const first: PendingElicitRecord = {
        elicitId: 'elicit-first',
        sessionId: testSessionId,
        createdAt: Date.now(),
        expiresAt: Date.now() + 300000,
        message: 'Pick a color',
        mode: 'form',
        requestedSchema: { type: 'object', properties: { color: { type: 'string' } } },
      };
      const second: PendingElicitRecord = { ...first, elicitId: 'elicit-second', message: 'Pick a count' };

      await store.setPending(first);
      await store.setPending(second);

      expect(await store.getPending(testSessionId)).toEqual(second);
      expect(await store.getPending(testSessionId, 'elicit-first')).toEqual(first);

      await store.publishResult('elicit-first', testSessionId, { status: 'accept', content: { color: 'red' } });
      expect(await store.getPending(testSessionId, 'elicit-first')).toBeNull();
      expect(await store.getPending(testSessionId)).toEqual(second);
      expect(await store.getPending(testSessionId, 'elicit-second')).toEqual(second);

      await store.deletePending(testSessionId);
      expect(await store.getPending(testSessionId)).toBeNull();
      expect(await store.getPending(testSessionId, 'elicit-second')).toBeNull();
    });
  });

  describe('publishResult / subscribeResult', () => {
    it('should publish and receive result', async () => {
      const elicitId = 'elicit-pubsub-123';
      const expectedResult: ElicitResult<{ data: string }> = {
        status: 'accept',
        content: { data: 'test-value' },
      };

      let receivedResult: ElicitResult<unknown> | null = null;

      const unsubscribe = await store.subscribeResult(
        elicitId,
        (result) => {
          receivedResult = result;
        },
        testSessionId,
      );

      await store.publishResult(elicitId, testSessionId, expectedResult);

      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(receivedResult).toEqual(expectedResult);

      await unsubscribe();
    });

    it('should handle cancel status', async () => {
      const elicitId = 'elicit-cancel-123';
      const expectedResult: ElicitResult<unknown> = {
        status: 'cancel',
      };

      let receivedResult: ElicitResult<unknown> | null = null;

      const unsubscribe = await store.subscribeResult(
        elicitId,
        (result) => {
          receivedResult = result;
        },
        testSessionId,
      );

      await store.publishResult(elicitId, testSessionId, expectedResult);

      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(receivedResult).toEqual(expectedResult);

      await unsubscribe();
    });
  });

  describe('pending fallback', () => {
    it('should store and retrieve pending fallback', async () => {
      const record: PendingElicitFallback = {
        elicitId: 'elicit-fallback-123',
        sessionId: testSessionId,
        toolName: 'testTool',
        toolInput: { param: 'value' },
        elicitMessage: 'Please confirm',
        elicitSchema: { type: 'object' },
        createdAt: Date.now(),
        expiresAt: Date.now() + 300000,
      };

      await store.setPendingFallback(record);
      const retrieved = await store.getPendingFallback(record.elicitId);

      expect(retrieved).toEqual(record);
    });

    it('should delete pending fallback', async () => {
      const record: PendingElicitFallback = {
        elicitId: 'elicit-fallback-delete-123',
        sessionId: testSessionId,
        toolName: 'testTool',
        toolInput: {},
        elicitMessage: 'Please confirm',
        elicitSchema: {},
        createdAt: Date.now(),
        expiresAt: Date.now() + 300000,
      };

      await store.setPendingFallback(record);
      expect(await store.deletePendingFallback(record.elicitId)).toBe(true);
      expect(await store.deletePendingFallback(record.elicitId)).toBe(false);
      const retrieved = await store.getPendingFallback(record.elicitId);

      expect(retrieved).toBeNull();
    });
  });

  describe('resolved result', () => {
    it('should store and retrieve resolved result', async () => {
      const elicitId = 'elicit-resolved-123';
      const result: ElicitResult<unknown> = {
        status: 'accept',
        content: { confirmed: true },
      };

      await store.setResolvedResult(elicitId, result, testSessionId);
      const retrieved = await store.getResolvedResult(elicitId);

      expect(retrieved).toBeTruthy();
      expect(retrieved?.elicitId).toBe(elicitId);
      expect(retrieved?.result).toEqual(result);
    });

    it('should delete resolved result', async () => {
      const elicitId = 'elicit-resolved-delete-123';
      const result: ElicitResult<unknown> = {
        status: 'accept',
        content: {},
      };

      await store.setResolvedResult(elicitId, result);
      await store.deleteResolvedResult(elicitId);
      const retrieved = await store.getResolvedResult(elicitId);

      expect(retrieved).toBeNull();
    });
  });

  describe('publishFallbackResult / subscribeFallbackResult', () => {
    it('should publish and receive fallback result', async () => {
      const elicitId = 'elicit-fallback-pubsub-123';
      const expectedResult: FallbackExecutionResult = {
        success: true,
        result: {
          content: [{ type: 'text', text: 'Tool executed successfully' }],
        },
      };

      let receivedResult: FallbackExecutionResult | null = null;

      const unsubscribe = await store.subscribeFallbackResult(
        elicitId,
        (result) => {
          receivedResult = result;
        },
        testSessionId,
      );

      await store.publishFallbackResult(elicitId, testSessionId, expectedResult);

      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(receivedResult).toEqual(expectedResult);

      await unsubscribe();
    });

    it('should publish and receive error fallback result', async () => {
      const elicitId = 'elicit-fallback-error-123';
      const expectedResult: FallbackExecutionResult = {
        success: false,
        error: 'Tool execution failed',
      };

      let receivedResult: FallbackExecutionResult | null = null;

      const unsubscribe = await store.subscribeFallbackResult(
        elicitId,
        (result) => {
          receivedResult = result;
        },
        testSessionId,
      );

      await store.publishFallbackResult(elicitId, testSessionId, expectedResult);

      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(receivedResult).toEqual(expectedResult);

      await unsubscribe();
    });

    it('should handle multiple subscribers', async () => {
      const elicitId = 'elicit-fallback-multi-123';
      const expectedResult: FallbackExecutionResult = {
        success: true,
        result: { content: [] },
      };

      let receivedResult1: FallbackExecutionResult | null = null;
      let receivedResult2: FallbackExecutionResult | null = null;

      const unsubscribe1 = await store.subscribeFallbackResult(
        elicitId,
        (result) => {
          receivedResult1 = result;
        },
        testSessionId,
      );

      const unsubscribe2 = await store.subscribeFallbackResult(
        elicitId,
        (result) => {
          receivedResult2 = result;
        },
        testSessionId,
      );

      await store.publishFallbackResult(elicitId, testSessionId, expectedResult);

      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(receivedResult1).toEqual(expectedResult);
      expect(receivedResult2).toEqual(expectedResult);

      await unsubscribe1();
      await unsubscribe2();
    });

    it('should unsubscribe correctly', async () => {
      const elicitId = 'elicit-fallback-unsub-123';
      const result1: FallbackExecutionResult = { success: true, result: { data: 1 } };
      const result2: FallbackExecutionResult = { success: true, result: { data: 2 } };

      let receivedCount = 0;

      const unsubscribe = await store.subscribeFallbackResult(
        elicitId,
        () => {
          receivedCount++;
        },
        testSessionId,
      );

      // First publish should be received
      await store.publishFallbackResult(elicitId, testSessionId, result1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(receivedCount).toBe(1);

      // Unsubscribe
      await unsubscribe();

      // Second publish should NOT be received
      await store.publishFallbackResult(elicitId, testSessionId, result2);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(receivedCount).toBe(1); // Still 1
    });

    it('should handle concurrent subscriptions to same channel', async () => {
      const elicitId = 'elicit-fallback-concurrent-123';
      const expectedResult: FallbackExecutionResult = {
        success: true,
        result: { content: [] },
      };

      const results: FallbackExecutionResult[] = [];

      // Subscribe multiple times in parallel
      const [unsub1, unsub2, unsub3] = await Promise.all([
        store.subscribeFallbackResult(elicitId, (r) => results.push(r), testSessionId),
        store.subscribeFallbackResult(elicitId, (r) => results.push(r), testSessionId),
        store.subscribeFallbackResult(elicitId, (r) => results.push(r), testSessionId),
      ]);

      await store.publishFallbackResult(elicitId, testSessionId, expectedResult);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(results.length).toBe(3);
      results.forEach((r) => expect(r).toEqual(expectedResult));

      await unsub1();
      await unsub2();
      await unsub3();
    });
  });

  describe('results reach only the session that asked', () => {
    it('an answer in one session does not resolve another session waiting on the same elicitation ID', async () => {
      const asking: ElicitResult<unknown>[] = [];
      const other: ElicitResult<unknown>[] = [];
      const unsubscribeAsking = await store.subscribeResult('elicit-1', (result) => asking.push(result), 'session-a');
      const unsubscribeOther = await store.subscribeResult('elicit-1', (result) => other.push(result), 'session-b');

      await store.publishResult('elicit-1', 'session-a', { status: 'accept', content: { answer: 'from a' } });

      expect(asking).toEqual([{ status: 'accept', content: { answer: 'from a' } }]);
      expect(other).toEqual([]);
      await unsubscribeAsking();
      await unsubscribeOther();
    });

    it('a fallback result in one session does not reach another session waiting on the same elicitation ID', async () => {
      const asking: FallbackExecutionResult[] = [];
      const other: FallbackExecutionResult[] = [];
      const unsubscribeAsking = await store.subscribeFallbackResult('elicit-1', (result) => asking.push(result), 'a');
      const unsubscribeOther = await store.subscribeFallbackResult('elicit-1', (result) => other.push(result), 'b');

      await store.publishFallbackResult('elicit-1', 'a', { success: true, result: { data: 'for a' } });

      expect(asking).toEqual([{ success: true, result: { data: 'for a' } }]);
      expect(other).toEqual([]);
      await unsubscribeAsking();
      await unsubscribeOther();
    });

    it('a session ID containing the separator does not share a route with another session', async () => {
      const other: ElicitResult<unknown>[] = [];
      const unsubscribe = await store.subscribeResult('b:elicit-1', (result) => other.push(result), 'a');

      await store.publishResult('elicit-1', 'a:b', { status: 'accept', content: { answer: 'from a:b' } });

      expect(other).toEqual([]);
      await unsubscribe();
    });

    it('without pub/sub, an answer still reaches only the session that asked', async () => {
      jest.spyOn(storage, 'supportsPubSub').mockReturnValue(false);
      const asking: ElicitResult<unknown>[] = [];
      const other: ElicitResult<unknown>[] = [];
      await store.subscribeResult('elicit-1', (result) => asking.push(result), 'session-a');
      await store.subscribeResult('elicit-1', (result) => other.push(result), 'session-b');

      await store.publishResult('elicit-1', 'session-a', { status: 'cancel' });

      expect(asking).toEqual([{ status: 'cancel' }]);
      expect(other).toEqual([]);
    });

    it('subscribing without the session ID of the elicitation is refused', async () => {
      await expect(store.subscribeResult('elicit-1', () => undefined)).rejects.toThrow(/session ID/);
      await expect(store.subscribeFallbackResult('elicit-1', () => undefined)).rejects.toThrow(/session ID/);
    });
  });

  describe('destroy', () => {
    it('should clean up all subscriptions', async () => {
      const elicitId1 = 'elicit-destroy-1';
      const elicitId2 = 'elicit-destroy-2';

      // Create some subscriptions
      const unsub1 = await store.subscribeResult(elicitId1, () => {}, testSessionId);
      const unsub2 = await store.subscribeFallbackResult(elicitId2, () => {}, testSessionId);

      // Destroy should clean up without errors
      await store.destroy();

      // Unsubscribing after destroy should not throw
      await expect(unsub1()).resolves.not.toThrow();
      await expect(unsub2()).resolves.not.toThrow();
    });
  });
});
