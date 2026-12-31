/**
 * #1750: `update()` checks the stored status in the same step as its write. A `tasks/cancel` that lands between a
 * runner's read and its write keeps the task cancelled: the runner's pause is refused, and the task never resumes.
 */
import { createMemoryStorage, type RootStorage } from '@frontmcp/utils';

import type { TaskRecord } from '../../task.types';
import { StorageTaskStore } from '../storage-task.store';

function workingRecord(): TaskRecord {
  const now = Date.now();
  return {
    taskId: 'task-1',
    sessionId: 'session-A',
    status: 'working',
    createdAt: new Date(now).toISOString(),
    lastUpdatedAt: new Date(now).toISOString(),
    ttlMs: 60_000,
    expiresAt: now + 60_000,
    request: { method: 'tools/call', params: { name: 'ask', arguments: {} } },
  };
}

const PAUSE = { status: 'input_required' as const, inputRequests: { name: { method: 'elicitation/create' } } };

describe('StorageTaskStore.update(), conditional on the stored status', () => {
  let storage: RootStorage;
  let store: StorageTaskStore;

  beforeEach(async () => {
    storage = createMemoryStorage({ prefix: 'test:task:' });
    await storage.connect();
    store = new StorageTaskStore(storage);
    await store.create(workingRecord());
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await store.destroy();
    await storage.disconnect();
  });

  /** Runs `cancel` once, after the next update has read the record and before it writes. */
  function cancelBetweenReadAndWrite(): void {
    const setIfEquals = storage.root.setIfEquals?.bind(storage.root) as NonNullable<typeof storage.root.setIfEquals>;
    let cancelled = false;
    jest.spyOn(storage.root, 'setIfEquals').mockImplementation(async (key, expected, value, options) => {
      if (!cancelled) {
        cancelled = true;
        await store.update('task-1', 'session-A', { status: 'cancelled', statusMessage: 'cancelled by request' });
      }
      return setIfEquals(key, expected, value, options);
    });
  }

  it('keeps a task cancelled when the cancel lands between the pause check and its write', async () => {
    cancelBetweenReadAndWrite();

    const paused = await store.update('task-1', 'session-A', PAUSE, { ifStatus: ['working'] });

    expect(paused).toBeNull();
    await expect(store.get('task-1', 'session-A')).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('never changes a terminal task, also without a condition', async () => {
    await store.update('task-1', 'session-A', { status: 'cancelled' });

    await expect(store.update('task-1', 'session-A', { status: 'completed' })).resolves.toBeNull();
    await expect(store.update('task-1', 'session-A', { status: 'working' })).resolves.toBeNull();
    await expect(store.get('task-1', 'session-A')).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('resumes a task waiting for input once, when two updates race', async () => {
    await store.update('task-1', 'session-A', PAUSE);

    const resumes = await Promise.all([
      store.update('task-1', 'session-A', { status: 'working' }, { ifStatus: ['input_required'] }),
      store.update('task-1', 'session-A', { status: 'working' }, { ifStatus: ['input_required'] }),
    ]);

    expect(resumes.filter((resumed) => resumed !== null)).toHaveLength(1);
  });

  it('changes a task only while it asks one of the input requests ifAsked names', async () => {
    const answer = (key: string) =>
      store.update('task-1', 'session-A', { status: 'working', inputRequests: undefined }, { ifAsked: [key, 'other'] });
    await expect(answer('name')).resolves.toBeNull();
    await store.update('task-1', 'session-A', PAUSE);

    await expect(answer('toString')).resolves.toBeNull();
    await expect(answer('name')).resolves.toMatchObject({ status: 'working' });
    await expect(answer('name')).resolves.toBeNull();
  });

  it('applies a change made between its read and its write before it writes, keeping both', async () => {
    const setIfEquals = storage.root.setIfEquals?.bind(storage.root) as NonNullable<typeof storage.root.setIfEquals>;
    let interleaved = false;
    jest.spyOn(storage.root, 'setIfEquals').mockImplementation(async (key, expected, value, options) => {
      if (!interleaved) {
        interleaved = true;
        await store.update('task-1', 'session-A', { executor: { host: 'in-process' } });
      }
      return setIfEquals(key, expected, value, options);
    });

    const updated = await store.update('task-1', 'session-A', { statusMessage: 'halfway' });

    expect(updated).toMatchObject({ statusMessage: 'halfway', executor: { host: 'in-process' } });
  });

  it('keeps a record that another write renewed after an update found it expired', async () => {
    const start = Date.now();
    const deleteIfEquals = storage.root.deleteIfEquals?.bind(storage.root) as NonNullable<
      typeof storage.root.deleteIfEquals
    >;
    const now = jest.spyOn(Date, 'now');
    jest.spyOn(storage.root, 'deleteIfEquals').mockImplementationOnce(async (...args) => {
      now.mockReturnValue(start);
      await store.update('task-1', 'session-A', { status: 'completed', expiresAt: start + 600_000 });
      now.mockReturnValue(start + 60_500);
      return deleteIfEquals(...args);
    });
    await store.update('task-1', 'session-A', { expiresAt: start + 60_400 });
    now.mockReturnValue(start + 60_500);

    await expect(store.update('task-1', 'session-A', { statusMessage: 'late' })).resolves.toBeNull();

    await expect(store.get('task-1', 'session-A')).resolves.toMatchObject({ status: 'completed' });
  });

  describe('ending a task whose server stopped saying that it runs it', () => {
    const lost = { host: 'in-process' as const, endsBy: Date.now() - 120_000 };
    const renewed = { host: 'in-process' as const, endsBy: Date.now() + 30_000 };
    const sayAlive = () => store.update('task-1', 'session-A', { executor: renewed });
    let published: jest.SpyInstance[];

    beforeEach(async () => {
      await store.update('task-1', 'session-A', { executor: lost });
      published = [jest.spyOn(store, 'publishTerminal'), jest.spyOn(store, 'publishCancel')];
    });

    it('leaves it running when the server says so again after the read', async () => {
      const update = store.update.bind(store);
      jest.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
        await update('task-1', 'session-A', { executor: renewed });
        return update(...args);
      });

      const found = await store.get('task-1', 'session-A');

      expect(found).toMatchObject({ status: 'working', executor: renewed });
      for (const publish of published) expect(publish).not.toHaveBeenCalled();
    });

    it('leaves it running when the server says so again just before the write', async () => {
      const setIfEquals = storage.root.setIfEquals?.bind(storage.root) as NonNullable<typeof storage.root.setIfEquals>;
      jest.spyOn(storage.root, 'setIfEquals').mockImplementationOnce(async (...args) => {
        await sayAlive();
        return setIfEquals(...args);
      });

      const found = await store.get('task-1', 'session-A');

      expect(found).toMatchObject({ status: 'working', executor: renewed });
      for (const publish of published) expect(publish).not.toHaveBeenCalled();
    });

    it('fails it, and tells its server to stop, when nothing was said since', async () => {
      await expect(store.get('task-1', 'session-A')).resolves.toMatchObject({ status: 'failed' });

      for (const publish of published) expect(publish).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps the record expiring with the task', async () => {
    await store.update('task-1', 'session-A', { statusMessage: 'halfway' });

    const ttl = await storage.namespace('records').ttl('session-A:task-1');
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  it('writes the record and its expiry in one compare-and-set, with no separate expiry write', async () => {
    const setIfEquals = jest.spyOn(storage.root, 'setIfEquals');
    const expireIfEquals = jest.spyOn(storage.root, 'expireIfEquals').mockRejectedValue(new Error('connection reset'));

    const cancelled = await store.update('task-1', 'session-A', { status: 'cancelled' });

    expect(cancelled).toMatchObject({ status: 'cancelled' });
    expect(expireIfEquals).not.toHaveBeenCalled();
    expect(setIfEquals).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ ttlSeconds: expect.any(Number) }),
    );
    const ttl = await storage.namespace('records').ttl('session-A:task-1');
    expect(ttl).toBeGreaterThan(0);
  });

  it('releases the concurrency slot once, when the cancel wins the race', async () => {
    await store.delete('task-1', 'session-A');
    await expect(store.createWithinLimit(workingRecord(), 1)).resolves.toBe(true);
    cancelBetweenReadAndWrite();

    await store.update('task-1', 'session-A', PAUSE, { ifStatus: ['working'] });

    await expect(store.createWithinLimit({ ...workingRecord(), taskId: 'task-2' }, 1)).resolves.toBe(true);
    await expect(store.createWithinLimit({ ...workingRecord(), taskId: 'task-3' }, 1)).resolves.toBe(false);
  });
});
