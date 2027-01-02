/** `encryption.earlierValues`: what the stores do with values that a version before 2.0.0 wrote. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { DEFAULT_EARLIER_VALUES } from '@frontmcp/utils';

import { deriveEncryptionKey, encryptValue, SqliteEarlierValueError } from '../encryption';
import { openNodeSqlite } from '../node-sqlite';
import { useSqliteDriver } from '../sqlite-driver';
import { SqliteEventStore } from '../sqlite-event.store';
import { SqliteKvStore } from '../sqlite-kv.store';
import { SqliteSessionStore } from '../sqlite-session.store';
import { SqliteTaskStore, type TaskRecord } from '../sqlite-task.store';
import type { SqliteStorageOptions } from '../sqlite.options';

const secret = 'test-encryption-secret-key-32chars!!';
const earlier = (value: string) => encryptValue(deriveEncryptionKey(secret), value);

const task: TaskRecord = {
  taskId: 'task-1',
  sessionId: 'session-1',
  status: 'completed',
  createdAt: new Date().toISOString(),
  lastUpdatedAt: new Date().toISOString(),
  ttlMs: 60_000,
  expiresAt: Date.now() + 60_000,
  request: { method: 'tools/call', params: {} },
};

describe('values of an earlier version', () => {
  let folder: string;
  let warn: jest.SpyInstance;

  const optionsWith = (earlierValues?: 'refuse' | 'rewrite'): SqliteStorageOptions => ({
    path: path.join(folder, 'store.sqlite'),
    encryption: { secret, earlierValues },
    ttlCleanupIntervalMs: 0,
  });

  function using<T>(earlierValues: 'refuse' | 'rewrite' | undefined, use: (store: SqliteKvStore) => T): T {
    const store = new SqliteKvStore(optionsWith(earlierValues));
    try {
      return use(store);
    } finally {
      store.close();
    }
  }

  const writeEarlier = (keys: string[], value = 'kept') =>
    using('refuse', (store) => {
      for (const key of keys) {
        store.set(key, 'placeholder', 60_000);
        store.getDatabase().prepare('UPDATE kv SET value = ? WHERE key = ?').run(earlier(value), key);
      }
    });

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'earlier-values-'));
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('is refused by default', () => {
    expect(DEFAULT_EARLIER_VALUES).toBe('refuse');
    writeEarlier(['a']);
    expect(() => using(undefined, (store) => store.get('a'))).toThrow(SqliteEarlierValueError);
  });

  it("does not open with 'refuse'", () => {
    writeEarlier(['a']);
    expect(() => using('refuse', (store) => store.get('a'))).toThrow("set encryption.earlierValues: 'rewrite'");
    expect(() => using('refuse', (store) => store.get('a'))).toThrow('connected again, replaces it for good');
  });

  it("opens after one start with 'rewrite', with the expiry it had, and the count is logged", () => {
    const keys = Array.from({ length: 1201 }, (_unused, index) => `key-${index}`);
    writeEarlier(keys);
    using('rewrite', (store) => expect(store.get('key-1200')).toBe('kept'));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('rewrote 1201 values of an earlier version.'));

    using('refuse', (store) => {
      expect(new Set(keys.map((key) => store.get(key)))).toEqual(new Set(['kept']));
      expect(store.ttl('key-0')).toBeGreaterThan(30_000);
    });
  });

  it("rewrites and counts the rows of a page again when another connection's read holds up its commit", () => {
    const keys = Array.from({ length: 501 }, (_unused, index) => `key-${index}`);
    const options = { ...optionsWith('rewrite'), walMode: false, busyTimeoutMs: 1 };
    const failedCommits: unknown[] = [];
    useSqliteDriver(openNodeSqlite);
    const seeding = new SqliteKvStore({ ...options, encryption: { secret } });
    for (const key of keys) seeding.set(key, 'placeholder');
    seeding.getDatabase().prepare('UPDATE kv SET value = ?').run(earlier('kept'));
    seeding.close();
    const reader = openNodeSqlite(options.path);
    reader.exec('BEGIN');
    reader.prepare('SELECT COUNT(*) FROM kv').get();
    useSqliteDriver((databasePath) => {
      const database = openNodeSqlite(databasePath);
      const openTransaction = database.transaction.bind(database);
      const transaction: typeof database.transaction = (operation) => ({
        immediate: () => {
          try {
            return openTransaction(operation).immediate();
          } catch (error) {
            failedCommits.push(error);
            reader.exec('COMMIT');
            throw error;
          }
        },
      });
      return Object.assign(database, { transaction });
    });
    try {
      const store = new SqliteKvStore(options);
      expect(failedCommits).toEqual([expect.objectContaining({ errcode: 5 })]);
      expect(new Set(keys.map((key) => store.get(key)))).toEqual(new Set(['kept']));
      store.close();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('rewrote 501 values of an earlier version.'));
    } finally {
      useSqliteDriver(undefined);
      reader.close();
    }
  });

  it("logs nothing with 'rewrite' when there is nothing to rewrite", () => {
    using('rewrite', (store) => store.set('a', 'bound'));
    using('rewrite', (store) => expect(store.get('a')).toBe('bound'));
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves a value that does not open with the secret as it is', () => {
    using('refuse', (store) => {
      store.set('a', 'placeholder');
      store.getDatabase().prepare('UPDATE kv SET value = ?').run('plain text');
    });
    using('rewrite', (store) => {
      expect(store.getDatabase().prepare('SELECT value FROM kv').get()).toEqual({ value: 'plain text' });
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('1 did not open with the secret'));
  });

  it("ends a session with 'refuse', and keeps it with 'rewrite'", async () => {
    writeEarlier(['mcp:session:one'], JSON.stringify({ user: 'ada' }));
    const refusing = new SqliteSessionStore(optionsWith('refuse'));
    expect(await refusing.get('one')).toBeNull();
    expect(await refusing.get('one')).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    refusing.close();

    const rewriting = new SqliteSessionStore(optionsWith('rewrite'));
    expect(await rewriting.get('one')).toEqual({ user: 'ada' });
    rewriting.close();
  });

  it("replays an event and reads a task of an earlier version after a start with 'rewrite' only", async () => {
    const replayOf = async (events: SqliteEventStore) => {
      const sent: unknown[] = [];
      await events.replayEventsAfter('stream:1', { send: async (_id, message) => void sent.push(message) });
      events.close();
      return sent;
    };
    const events = new SqliteEventStore(optionsWith('refuse'));
    const logger = { warn: jest.fn() };
    const tasks = new SqliteTaskStore({ ...optionsWith('refuse'), logger });
    await events.storeEvent('stream', { step: 1 });
    await events.storeEvent('stream', { step: 2 });
    await tasks.create(task);
    await tasks.create({ ...task, taskId: 'task-2' });
    const database = events.getDatabase();
    database.prepare('UPDATE events SET message = ?').run(earlier(JSON.stringify({ step: 2 })));
    database
      .prepare("UPDATE mcp_tasks SET record_json = ? WHERE task_id = 'task-1'")
      .run(earlier(JSON.stringify(task)));

    expect(await replayOf(events)).toEqual([]);
    await expect(tasks.get('task-1', 'session-1')).rejects.toThrow(SqliteEarlierValueError);
    expect((await tasks.list('session-1')).tasks.map(({ taskId }) => taskId)).toEqual(['task-2']);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('left out of a list'));
    await tasks.destroy();

    expect(await replayOf(new SqliteEventStore(optionsWith('rewrite')))).toEqual([{ step: 2 }]);
    const rewriting = new SqliteTaskStore({ ...optionsWith('rewrite'), logger });
    expect(await rewriting.get('task-1', 'session-1')).toEqual(task);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('SqliteTaskStore: rewrote 1 values'));
    await rewriting.destroy();
  });

  it("does not count a running task of an earlier version among its owner's tasks", async () => {
    const tasks = new SqliteTaskStore(optionsWith('refuse'));
    const running = (taskId: string): TaskRecord => ({ ...task, taskId, status: 'working' });
    await tasks.create(running('earlier'));
    tasks
      .getDatabase()
      .prepare('UPDATE mcp_tasks SET record_json = ?')
      .run(earlier(JSON.stringify(running('earlier'))));

    expect(await tasks.createWithinLimit(running('first'), 1)).toBe(true);
    expect(await tasks.createWithinLimit(running('second'), 1)).toBe(false);
    expect((await tasks.list('session-1')).tasks.map(({ taskId }) => taskId)).toEqual(['first']);
    await tasks.destroy();
  });
});
