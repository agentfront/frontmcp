/** `UnremovedSessions`: what a server does with the record of an ended session that its session store keeps. */
import type { SessionStore, StoredSession } from '@frontmcp/auth';

import { UnremovedSessions } from '../unremoved-sessions';

function recordOf(sessionId: string, createdAt = Date.now()): StoredSession {
  const session = { id: sessionId, authorizationId: '', protocol: 'sse' as const, createdAt, nodeId: 'node' };
  return { session, authorizationId: '', createdAt, lastAccessedAt: createdAt } as StoredSession;
}

/** A store in memory that refuses the operations named in `refused`. */
function storeWith(...ids: string[]) {
  const records = new Map(ids.map((id) => [id, recordOf(id)]));
  const refused = new Set<'delete' | 'update'>();
  const refuse = (operation: 'delete' | 'update') => {
    if (refused.has(operation)) throw new Error(`${operation} is refused`);
  };
  const isOver = (record: StoredSession) => (record.session.expiresAt ?? Infinity) < Date.now();
  const store = {
    get: jest.fn(async (id: string) => {
      const record = records.get(id);
      return record && !isOver(record) ? record : null;
    }),
    delete: jest.fn(async (id: string) => {
      refuse('delete');
      records.delete(id);
    }),
    update: jest.fn(async (id: string, change: (record: StoredSession) => StoredSession) => {
      refuse('update');
      const record = records.get(id);
      if (record) records.set(id, change(record));
      return record !== undefined;
    }),
  };
  return { store: store as unknown as SessionStore & typeof store, records, refused };
}

describe('UnremovedSessions', () => {
  const logger = { warn: jest.fn(), info: jest.fn() };
  let sessions: UnremovedSessions;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    sessions = new UnremovedSessions(logger);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('removes a record, and has the session only until then', async () => {
    const { store, records } = storeWith('a');
    const removing = sessions.remove(store, 'a');
    expect(sessions.has('a')).toBe(true);
    await removing;

    expect(sessions.has('a')).toBe(false);
    expect(records.size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('tries a refused removal again with longer waits, and warns once', async () => {
    const { store, records, refused } = storeWith('a', 'b');
    refused.add('delete').add('update');
    await expect(sessions.remove(store, 'a')).rejects.toThrow('delete is refused');
    await expect(sessions.remove(store, 'b')).rejects.toThrow('delete is refused');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('did not remove the record of an ended session'),
      expect.objectContaining({ sessionId: 'a', error: 'delete is refused' }),
    );

    await jest.advanceTimersByTimeAsync(1_000);
    expect(sessions.has('a')).toBe(true);
    refused.clear();
    await jest.advanceTimersByTimeAsync(1_900);
    expect(records.size).toBe(2);
    await jest.advanceTimersByTimeAsync(100);

    expect(records.size).toBe(0);
    expect([sessions.has('a'), sessions.has('b')]).toEqual([false, false]);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('writes the record as one that is over where the store takes a write', async () => {
    const { store, refused } = storeWith('a');
    refused.add('delete');
    await sessions.remove(store, 'a');

    expect(await store.get('a')).toBeNull();
    expect(store.update).toHaveBeenCalledWith('a', expect.any(Function), 1);
    expect(sessions.has('a')).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1_000);
    expect(sessions.has('a')).toBe(false);
  });

  it('leaves the record of a session that is open again under the id', async () => {
    const { store, records, refused } = storeWith('here', 'elsewhere');
    refused.add('delete').add('update');
    for (const id of ['here', 'elsewhere']) await sessions.remove(store, id).catch(() => undefined);
    sessions.forget('here');
    records.set('elsewhere', recordOf('elsewhere', Date.now() + 500));
    refused.clear();
    await jest.advanceTimersByTimeAsync(1_000);

    expect([...records.keys()]).toEqual(['here', 'elsewhere']);
    expect(sessions.has('elsewhere')).toBe(false);
  });

  it('does not write the record of a session that is open again under the id as one that is over', async () => {
    const { store, records, refused } = storeWith('elsewhere');
    refused.add('delete');
    store.delete.mockImplementationOnce(async () => {
      // Another instance opens a session under the id before this one goes on
      records.set('elsewhere', recordOf('elsewhere', Date.now() + 500));
      throw new Error('delete is refused');
    });
    await sessions.remove(store, 'elsewhere').catch(() => undefined);
    await jest.advanceTimersByTimeAsync(1_000);

    expect(await store.get('elsewhere')).not.toBeNull();
    expect(sessions.has('elsewhere')).toBe(false);
  });

  it('tries once more when the server stops, and not after', async () => {
    const { store, records, refused } = storeWith('a', 'b');
    refused.add('delete').add('update');
    await sessions.remove(store, 'a').catch(() => undefined);
    refused.clear();
    await sessions.close(store, 500);
    expect([...records.keys()]).toEqual(['b']);

    refused.add('delete').add('update');
    await sessions.remove(store, 'b').catch(() => undefined);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('gives up the oldest removal past 10,000, and says so once', async () => {
    const { store, refused } = storeWith();
    refused.add('delete').add('update');
    for (let index = 0; index <= 10_001; index++) await sessions.remove(store, `s${index}`).catch(() => undefined);

    expect(['s0', 's1', 's2'].map((id) => sessions.has(id))).toEqual([false, false, true]);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenLastCalledWith(expect.stringContaining('more than 10000 ended sessions'), {
      sessionId: 's0',
    });
  });

  it('gives up a record that is written as over without a word: it goes by itself', async () => {
    const { store, refused } = storeWith();
    refused.add('delete');
    for (let index = 0; index <= 10_000; index++) await sessions.remove(store, `s${index}`);

    expect(sessions.has('s0')).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('stops within the time it is given when the store does not answer', async () => {
    const { store, refused } = storeWith('a');
    refused.add('delete').add('update');
    await sessions.remove(store, 'a').catch(() => undefined);
    store.get.mockReturnValue(new Promise(() => undefined));
    const closing = sessions.close(store, 500);
    await jest.advanceTimersByTimeAsync(500);

    await expect(closing).resolves.toBeUndefined();
  });
});
