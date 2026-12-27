import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { SqliteElicitationStore, type PendingElicitRecord } from '../sqlite-elicitation.store';

function tmpDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-elicit-'));
  return path.join(dir, 'test.sqlite');
}

function cleanup(dbPath: string): void {
  try {
    const dir = path.dirname(dbPath);
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

describe('SqliteElicitationStore', () => {
  let store: SqliteElicitationStore;
  let dbPath: string;

  beforeEach(() => {
    dbPath = tmpDbPath();
    store = new SqliteElicitationStore({
      path: dbPath,
      ttlCleanupIntervalMs: 0,
    });
  });

  afterEach(async () => {
    await store.destroy();
    cleanup(dbPath);
  });

  describe('pending elicitations', () => {
    const record: PendingElicitRecord = {
      elicitId: 'elicit-1',
      sessionId: 'session-1',
      createdAt: Date.now(),
      expiresAt: Date.now() + 300000,
      message: 'Confirm action?',
      mode: 'form',
    };

    it('should store and retrieve pending elicitation', async () => {
      await store.setPending(record);
      const result = await store.getPending('session-1');
      expect(result).toEqual(record);
    });

    it('should return null for non-existent pending', async () => {
      const result = await store.getPending('nonexistent');
      expect(result).toBeNull();
    });

    it.each([
      ['with its elicitation ID', 'elicit-1'],
      ['by the question alone', undefined],
    ])('deletes the question it is told %s, and keeps another one under the same ID', async (_how, elicitId) => {
      const again = { ...record, message: 'Confirm it now?', questionId: 'question 2' };
      await store.setPending(again);

      await store.deletePending('session-1', elicitId, 'question 1');
      expect(await store.getPending('session-1')).toEqual(again);
      expect(await store.getPending('session-1', 'elicit-1')).toEqual(again);

      await store.deletePending('session-1', elicitId, 'question 2');
      expect(await store.getPending('session-1')).toBeNull();
      expect(await store.getPending('session-1', 'elicit-1')).toBeNull();
    });

    it('should delete pending elicitation', async () => {
      await store.setPending(record);
      await store.deletePending('session-1');
      const result = await store.getPending('session-1');
      expect(result).toBeNull();
    });

    it('should not store records with expired TTL', async () => {
      const expiredRecord = {
        ...record,
        expiresAt: Date.now() - 1000, // Already expired
      };
      await store.setPending(expiredRecord);
      const result = await store.getPending('session-1');
      expect(result).toBeNull();
    });

    it('keeps each open elicitation of a session under its own id', async () => {
      const second: PendingElicitRecord = { ...record, elicitId: 'elicit-2', message: 'Pick a count' };
      await store.setPending(record);
      await store.setPending(second);

      expect(await store.getPending('session-1')).toEqual(second);
      expect(await store.getPending('session-1', 'elicit-1')).toEqual(record);

      await store.publishResult('elicit-1', 'session-1', { status: 'accept' });
      expect(await store.getPending('session-1', 'elicit-1')).toBeNull();
      expect(await store.getPending('session-1')).toEqual(second);

      await store.deletePending('session-1');
      expect(await store.getPending('session-1')).toBeNull();
      expect(await store.getPending('session-1', 'elicit-2')).toBeNull();
    });
  });

  describe('pub/sub via EventEmitter', () => {
    it('should publish and subscribe to results', async () => {
      const resultPromise = new Promise<unknown>((resolve) => {
        void store.subscribeResult(
          'elicit-1',
          (result) => {
            resolve(result);
          },
          'session-1',
        );
      });

      await store.publishResult('elicit-1', 'session-1', {
        status: 'accept',
        content: { confirmed: true },
      });

      const result = await resultPromise;
      expect(result).toEqual({
        status: 'accept',
        content: { confirmed: true },
      });
    });

    it('should support unsubscribe', async () => {
      let callCount = 0;
      const unsubscribe = await store.subscribeResult(
        'elicit-2',
        () => {
          callCount++;
        },
        'session-1',
      );

      await store.publishResult('elicit-2', 'session-1', { status: 'accept' });
      expect(callCount).toBe(1);

      await unsubscribe();
      await store.publishResult('elicit-2', 'session-1', { status: 'accept' });
      expect(callCount).toBe(1); // No additional call
    });

    it('should clean up pending record on publish', async () => {
      const record: PendingElicitRecord = {
        elicitId: 'elicit-3',
        sessionId: 'session-3',
        createdAt: Date.now(),
        expiresAt: Date.now() + 300000,
        message: 'Test',
        mode: 'form',
      };

      await store.setPending(record);
      await store.publishResult('elicit-3', 'session-3', { status: 'accept' });

      const pending = await store.getPending('session-3');
      expect(pending).toBeNull();
    });
  });

  describe('fallback elicitation', () => {
    it('should store and retrieve fallback records', async () => {
      const fallback = { elicitId: 'fb-1', toolName: 'test-tool', args: { key: 'value' } };
      await store.setPendingFallback(fallback);

      const result = await store.getPendingFallback('fb-1');
      expect(result).toEqual(fallback);
    });

    it('should delete fallback records', async () => {
      await store.setPendingFallback({ elicitId: 'fb-2', data: 'test' });
      expect(await store.deletePendingFallback('fb-2')).toBe(true);
      expect(await store.deletePendingFallback('fb-2')).toBe(false);

      const result = await store.getPendingFallback('fb-2');
      expect(result).toBeNull();
    });
  });

  describe('resolved results', () => {
    it('should store and retrieve resolved results', async () => {
      const result = { status: 'accept', content: { value: 42 } };
      await store.setResolvedResult('elicit-5', result);

      const retrieved = await store.getResolvedResult('elicit-5');
      expect(retrieved).toEqual(result);
    });

    it('should delete resolved results', async () => {
      await store.setResolvedResult('elicit-6', { status: 'accept' });
      await store.deleteResolvedResult('elicit-6');

      const result = await store.getResolvedResult('elicit-6');
      expect(result).toBeNull();
    });
  });

  describe('fallback pub/sub', () => {
    it('should publish and subscribe to fallback results', async () => {
      const resultPromise = new Promise<unknown>((resolve) => {
        void store.subscribeFallbackResult(
          'fb-3',
          (result) => {
            resolve(result);
          },
          'session-1',
        );
      });

      await store.publishFallbackResult('fb-3', 'session-1', { toolResult: 'success' });

      const result = await resultPromise;
      expect(result).toEqual({ toolResult: 'success' });
    });
  });

  describe('results reach only the session that asked', () => {
    it('an answer in one session does not resolve another session waiting on the same elicitation ID', async () => {
      const asking: unknown[] = [];
      const other: unknown[] = [];
      await store.subscribeResult('elicit-1', (result) => asking.push(result), 'session-a');
      await store.subscribeResult('elicit-1', (result) => other.push(result), 'session-b');

      await store.publishResult('elicit-1', 'session-a', { status: 'accept', content: { answer: 'from a' } });

      expect(asking).toEqual([{ status: 'accept', content: { answer: 'from a' } }]);
      expect(other).toEqual([]);
    });

    it('a fallback result in one session does not reach another session waiting on the same elicitation ID', async () => {
      const asking: unknown[] = [];
      const other: unknown[] = [];
      await store.subscribeFallbackResult('fb-1', (result) => asking.push(result), 'session-a');
      await store.subscribeFallbackResult('fb-1', (result) => other.push(result), 'session-b');

      await store.publishFallbackResult('fb-1', 'session-a', { success: true });

      expect(asking).toEqual([{ success: true }]);
      expect(other).toEqual([]);
    });

    it('a session ID containing the separator does not share a route with another session', async () => {
      const other: unknown[] = [];
      await store.subscribeResult('b:elicit-1', (result) => other.push(result), 'a');

      await store.publishResult('elicit-1', 'a:b', { status: 'accept' });

      expect(other).toEqual([]);
    });

    it('subscribing without the session ID of the elicitation is refused', async () => {
      await expect(store.subscribeResult('elicit-1', () => undefined)).rejects.toThrow(/session ID/);
      await expect(store.subscribeFallbackResult('fb-1', () => undefined)).rejects.toThrow(/session ID/);
    });
  });

  describe('destroy', () => {
    it('should clean up resources on destroy', async () => {
      await store.destroy();
      // Store should be unusable after destroy
      // A second destroy should be safe
      // Note: the afterEach will try to destroy again, which should be safe
    });
  });
});
