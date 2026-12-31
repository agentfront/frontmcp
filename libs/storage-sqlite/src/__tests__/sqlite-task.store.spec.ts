import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { getHostname } from '@frontmcp/utils';

import { SqliteTaskStore, type SqliteTaskLogger, type TaskRecord } from '../sqlite-task.store';

function tmpDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-task-'));
  return path.join(dir, 'test.sqlite');
}

function cleanup(dbPath: string): void {
  try {
    const dir = path.dirname(dbPath);
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function makeRecord(overrides: Partial<TaskRecord> = {}): TaskRecord {
  const now = Date.now();
  return {
    taskId: 't-1',
    sessionId: 's-1',
    status: 'working',
    createdAt: new Date(now).toISOString(),
    lastUpdatedAt: new Date(now).toISOString(),
    ttlMs: 60_000,
    expiresAt: now + 60_000,
    request: { method: 'tools/call', params: { name: 'echo', arguments: { msg: 'hi' } } },
    ...overrides,
  };
}

describe('SqliteTaskStore', () => {
  let store: SqliteTaskStore;
  let dbPath: string;

  beforeEach(() => {
    dbPath = tmpDbPath();
    store = new SqliteTaskStore({
      path: dbPath,
      ttlCleanupIntervalMs: 0,
    });
  });

  afterEach(async () => {
    await store.destroy();
    cleanup(dbPath);
  });

  describe('constructor', () => {
    it('throws on an unwritable db path', () => {
      expect(
        () =>
          new SqliteTaskStore({
            path: '/this/path/should/not/exist/db.sqlite',
            ttlCleanupIntervalMs: 0,
          }),
      ).toThrow(/failed to (create directory|open database)/i);
    });

    it('honors walMode=false', () => {
      const p = tmpDbPath();
      const s = new SqliteTaskStore({ path: p, ttlCleanupIntervalMs: 0, walMode: false });
      const mode = s.getDatabase().pragma('journal_mode', { simple: true }) as string;
      expect(mode.toLowerCase()).not.toBe('wal');
      void s.destroy();
      cleanup(p);
    });

    it('defaults to WAL mode when walMode is omitted', () => {
      const p = tmpDbPath();
      const s = new SqliteTaskStore({ path: p, ttlCleanupIntervalMs: 0 });
      const mode = s.getDatabase().pragma('journal_mode', { simple: true }) as string;
      expect(mode.toLowerCase()).toBe('wal');
      void s.destroy();
      cleanup(p);
    });

    it('starts cleanup timer when ttlCleanupIntervalMs > 0', async () => {
      jest.useFakeTimers();
      const p = tmpDbPath();
      const s = new SqliteTaskStore({ path: p, ttlCleanupIntervalMs: 100 });
      const expired = makeRecord({ taskId: 'expired-1', expiresAt: Date.now() + 1 });
      await s.create(expired);
      // Advance past expiration + cleanup interval
      jest.advanceTimersByTime(200);
      // Run pending timers
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
      await s.destroy();
      cleanup(p);
    });
  });

  describe('create', () => {
    it('persists a task record', async () => {
      const rec = makeRecord();
      await store.create(rec);
      const got = await store.get(rec.taskId, rec.sessionId);
      expect(got).toEqual(rec);
    });

    it('skips records that are already expired', async () => {
      const warn = jest.fn();
      const p = tmpDbPath();
      const s = new SqliteTaskStore({
        path: p,
        ttlCleanupIntervalMs: 0,
        logger: { warn } as SqliteTaskLogger,
      });
      const rec = makeRecord({ taskId: 'expired', expiresAt: Date.now() - 1 });
      await s.create(rec);
      const got = await s.get(rec.taskId, rec.sessionId);
      expect(got).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('already expired'),
        expect.objectContaining({ taskId: 'expired' }),
      );
      await s.destroy();
      cleanup(p);
    });

    it('serializes executor pid in the indexed column', async () => {
      const rec = makeRecord({ executor: { host: 'cli', pid: 4242 } });
      await store.create(rec);
      const row = store
        .getDatabase()
        .prepare('SELECT executor_pid FROM mcp_tasks WHERE task_id = ?')
        .get(rec.taskId) as { executor_pid: number };
      expect(row.executor_pid).toBe(4242);
    });

    it('stores null executor_pid when missing', async () => {
      const rec = makeRecord();
      await store.create(rec);
      const row = store
        .getDatabase()
        .prepare('SELECT executor_pid FROM mcp_tasks WHERE task_id = ?')
        .get(rec.taskId) as { executor_pid: number | null };
      expect(row.executor_pid).toBeNull();
    });
  });

  describe('get', () => {
    it('returns null when task not found', async () => {
      expect(await store.get('missing', 'no-session')).toBeNull();
    });

    it('returns null and deletes when row is expired', async () => {
      const rec = makeRecord({ expiresAt: Date.now() + 50 });
      await store.create(rec);
      // Move past expiry by directly mutating DB
      store
        .getDatabase()
        .prepare('UPDATE mcp_tasks SET expires_at = ? WHERE task_id = ?')
        .run(Date.now() - 1, rec.taskId);
      expect(await store.get(rec.taskId, rec.sessionId)).toBeNull();
      const count = (
        store.getDatabase().prepare('SELECT COUNT(*) as n FROM mcp_tasks WHERE task_id = ?').get(rec.taskId) as {
          n: number;
        }
      ).n;
      expect(count).toBe(0);
    });

    it('orphan-detects dead CLI executor and transitions to failed', async () => {
      const dead = jest.fn().mockReturnValue(false);
      const p = tmpDbPath();
      const s = new SqliteTaskStore({
        path: p,
        ttlCleanupIntervalMs: 0,
        livenessProbe: dead,
      });
      const rec = makeRecord({
        status: 'working',
        executor: { host: 'cli', pid: 9999 },
      });
      await s.create(rec);

      const terminalEvents: TaskRecord[] = [];
      await s.subscribeTerminal(rec.taskId, rec.sessionId, (r) => terminalEvents.push(r));

      const got = await s.get(rec.taskId, rec.sessionId);
      expect(got?.status).toBe('failed');
      expect(got?.statusMessage).toMatch(/runner exited/i);
      expect(dead).toHaveBeenCalledWith(9999);

      // Wait for emitter
      await new Promise((r) => setImmediate(r));
      expect(terminalEvents).toHaveLength(1);
      expect(terminalEvents[0]?.status).toBe('failed');

      await s.destroy();
      cleanup(p);
    });

    it('does not orphan-detect when executor is in-process', async () => {
      const probe = jest.fn().mockReturnValue(false);
      const p = tmpDbPath();
      const s = new SqliteTaskStore({
        path: p,
        ttlCleanupIntervalMs: 0,
        livenessProbe: probe,
      });
      const rec = makeRecord({
        status: 'working',
        executor: { host: 'in-process', pid: 1 },
      });
      await s.create(rec);
      const got = await s.get(rec.taskId, rec.sessionId);
      expect(got?.status).toBe('working');
      expect(probe).not.toHaveBeenCalled();
      await s.destroy();
      cleanup(p);
    });

    it('fails a task whose server stopped saying that it runs it, and frees its place', async () => {
      const p = tmpDbPath();
      const s = new SqliteTaskStore({ path: p, ttlCleanupIntervalMs: 0 });
      const lost = { host: 'in-process' as const, endsBy: Date.now() - 61_000 };
      const alive = { host: 'in-process' as const, endsBy: Date.now() - 55_000 };
      const session = { sessionId: 'session-lost' };
      await s.create(makeRecord({ ...session, taskId: 'lost', executor: lost }));
      await s.create(makeRecord({ ...session, taskId: 'alive', executor: alive }));
      await s.create(makeRecord({ ...session, taskId: 'asking', status: 'input_required', executor: lost }));
      await s.create(makeRecord({ ...session, taskId: 'here', executor: lost }));
      await s.subscribeCancel('here', 'session-lost', () => undefined);

      expect(await s.createWithinLimit(makeRecord({ ...session, taskId: 'next' }), 4)).toBe(true);
      const message = 'The server that ran the task stopped before it finished. The task is not run again.';
      expect(await s.get('lost', 'session-lost')).toMatchObject({
        status: 'failed',
        statusMessage: message,
        outcome: { kind: 'error', error: { code: -32603, message } },
      });
      expect((await s.get('alive', 'session-lost'))?.status).toBe('working');
      expect((await s.get('asking', 'session-lost'))?.status).toBe('input_required');
      expect((await s.get('here', 'session-lost'))?.status).toBe('working');
      await s.destroy();
      cleanup(p);
    });

    it('does not orphan-detect when status is terminal', async () => {
      const probe = jest.fn().mockReturnValue(false);
      const p = tmpDbPath();
      const s = new SqliteTaskStore({
        path: p,
        ttlCleanupIntervalMs: 0,
        livenessProbe: probe,
      });
      const rec = makeRecord({
        status: 'completed',
        executor: { host: 'cli', pid: 9999 },
      });
      await s.create(rec);
      const got = await s.get(rec.taskId, rec.sessionId);
      expect(got?.status).toBe('completed');
      expect(probe).not.toHaveBeenCalled();
      await s.destroy();
      cleanup(p);
    });

    it('does not orphan-detect when CLI executor pid is alive', async () => {
      const alive = jest.fn().mockReturnValue(true);
      const p = tmpDbPath();
      const s = new SqliteTaskStore({
        path: p,
        ttlCleanupIntervalMs: 0,
        livenessProbe: alive,
      });
      const rec = makeRecord({
        status: 'working',
        executor: { host: 'cli', pid: 1234 },
      });
      await s.create(rec);
      const got = await s.get(rec.taskId, rec.sessionId);
      expect(got?.status).toBe('working');
      expect(alive).toHaveBeenCalledWith(1234);
      await s.destroy();
      cleanup(p);
    });

    it('leaves a task that waits for input alone, whose worker ended', async () => {
      const dead = jest.fn().mockReturnValue(false);
      const p = tmpDbPath();
      const s = new SqliteTaskStore({ path: p, ttlCleanupIntervalMs: 0, livenessProbe: dead });
      const paused = makeRecord({ status: 'input_required', executor: { host: 'cli', pid: 9999 } });
      await s.createWithinLimit(paused, 1);

      // The task also counts as one of its owner's, so there is no room for another
      expect(await s.createWithinLimit(makeRecord({ taskId: 'another', sessionId: paused.sessionId }), 1)).toBe(false);
      expect((await s.list(paused.sessionId)).tasks.map(({ status }) => status)).toEqual(['input_required']);
      expect((await s.get(paused.taskId, paused.sessionId))?.status).toBe('input_required');
      expect(dead).not.toHaveBeenCalled();
      await s.destroy();
      cleanup(p);
    });

    it('does not orphan-detect when CLI executor pid is missing', async () => {
      const probe = jest.fn().mockReturnValue(false);
      const p = tmpDbPath();
      const s = new SqliteTaskStore({
        path: p,
        ttlCleanupIntervalMs: 0,
        livenessProbe: probe,
      });
      const rec = makeRecord({
        status: 'working',
        executor: { host: 'cli' },
      });
      await s.create(rec);
      const got = await s.get(rec.taskId, rec.sessionId);
      expect(got?.status).toBe('working');
      expect(probe).not.toHaveBeenCalled();
      await s.destroy();
      cleanup(p);
    });
  });

  describe('default liveness probe', () => {
    it('returns true for the current process', async () => {
      const p = tmpDbPath();
      const s = new SqliteTaskStore({ path: p, ttlCleanupIntervalMs: 0 });
      const rec = makeRecord({
        status: 'working',
        executor: { host: 'cli', pid: process.pid },
      });
      await s.create(rec);
      const got = await s.get(rec.taskId, rec.sessionId);
      // Process is alive — should remain working
      expect(got?.status).toBe('working');
      await s.destroy();
      cleanup(p);
    });

    it('returns false for a guaranteed-dead PID', async () => {
      const p = tmpDbPath();
      const s = new SqliteTaskStore({ path: p, ttlCleanupIntervalMs: 0 });
      // Use PID 1 with a high signal that we don't have permission to send,
      // OR use a large bogus PID. PID 0 / negative are special — pick a huge number.
      const rec = makeRecord({
        status: 'working',
        executor: { host: 'cli', pid: 2_147_483_640 },
      });
      await s.create(rec);
      const got = await s.get(rec.taskId, rec.sessionId);
      // Default liveness probe will throw ESRCH and report dead → orphan-detect
      expect(got?.status).toBe('failed');
      await s.destroy();
      cleanup(p);
    });
  });

  describe('update', () => {
    it('returns null when task does not exist', async () => {
      const result = await store.update('missing', 's', { status: 'completed' });
      expect(result).toBeNull();
    });

    it('returns null and deletes when row is expired before patch', async () => {
      const rec = makeRecord();
      await store.create(rec);
      store
        .getDatabase()
        .prepare('UPDATE mcp_tasks SET expires_at = ? WHERE task_id = ?')
        .run(Date.now() - 1, rec.taskId);
      const result = await store.update(rec.taskId, rec.sessionId, { status: 'completed' });
      expect(result).toBeNull();
      const count = (store.getDatabase().prepare('SELECT COUNT(*) as n FROM mcp_tasks').get() as { n: number }).n;
      expect(count).toBe(0);
    });

    it('returns null and deletes when patched expiresAt has already passed', async () => {
      const rec = makeRecord();
      await store.create(rec);
      const result = await store.update(rec.taskId, rec.sessionId, {
        expiresAt: Date.now() - 1,
      });
      expect(result).toBeNull();
      const count = (store.getDatabase().prepare('SELECT COUNT(*) as n FROM mcp_tasks').get() as { n: number }).n;
      expect(count).toBe(0);
    });

    it('preserves identity fields and refreshes lastUpdatedAt', async () => {
      const rec = makeRecord();
      await store.create(rec);
      const before = await store.get(rec.taskId, rec.sessionId);
      // tiny wait so lastUpdatedAt is strictly newer
      await new Promise((r) => setTimeout(r, 5));
      const updated = await store.update(rec.taskId, rec.sessionId, {
        status: 'completed',
        outcome: { kind: 'ok', data: { result: 42 } },
        // even if caller tries to clobber identity, store should ignore
        taskId: 'CLOBBER',
        sessionId: 'CLOBBER',
        createdAt: 'CLOBBER',
      } as Partial<TaskRecord>);
      expect(updated).not.toBeNull();
      expect(updated?.taskId).toBe(rec.taskId);
      expect(updated?.sessionId).toBe(rec.sessionId);
      expect(updated?.createdAt).toBe(rec.createdAt);
      expect(updated?.status).toBe('completed');
      expect(updated?.outcome).toEqual({ kind: 'ok', data: { result: 42 } });
      expect(new Date(updated!.lastUpdatedAt).getTime()).toBeGreaterThanOrEqual(
        new Date(before!.lastUpdatedAt).getTime(),
      );
    });

    it('persists executor.pid through updates', async () => {
      const rec = makeRecord({ executor: { host: 'cli', pid: 1111 } });
      await store.create(rec);
      const updated = await store.update(rec.taskId, rec.sessionId, {
        executor: { host: 'cli', pid: 2222 },
      });
      expect(updated?.executor?.pid).toBe(2222);
      const row = store
        .getDatabase()
        .prepare('SELECT executor_pid FROM mcp_tasks WHERE task_id = ?')
        .get(rec.taskId) as { executor_pid: number };
      expect(row.executor_pid).toBe(2222);
    });

    it('writes null executor_pid when executor cleared', async () => {
      const rec = makeRecord({ executor: { host: 'cli', pid: 1111 } });
      await store.create(rec);
      const updated = await store.update(rec.taskId, rec.sessionId, { executor: undefined });
      expect(updated?.executor).toBeUndefined();
      const row = store
        .getDatabase()
        .prepare('SELECT executor_pid FROM mcp_tasks WHERE task_id = ?')
        .get(rec.taskId) as { executor_pid: number | null };
      expect(row.executor_pid).toBeNull();
    });
  });

  describe('delete', () => {
    it('removes the task', async () => {
      const rec = makeRecord();
      await store.create(rec);
      await store.delete(rec.taskId, rec.sessionId);
      expect(await store.get(rec.taskId, rec.sessionId)).toBeNull();
    });

    it('is a no-op for non-existent task', async () => {
      await expect(store.delete('missing', 's')).resolves.toBeUndefined();
    });
  });

  describe('list', () => {
    it('returns empty page when no tasks', async () => {
      const page = await store.list('s-1');
      expect(page.tasks).toEqual([]);
      expect(page.nextCursor).toBeUndefined();
    });

    it('returns tasks for the given session only', async () => {
      await store.create(makeRecord({ taskId: 'a', sessionId: 's-1' }));
      await store.create(makeRecord({ taskId: 'b', sessionId: 's-2' }));
      const page = await store.list('s-1');
      expect(page.tasks.map((t) => t.taskId)).toEqual(['a']);
    });

    it('paginates and returns nextCursor when more rows remain', async () => {
      const now = Date.now();
      for (let i = 0; i < 5; i++) {
        await store.create(
          makeRecord({
            taskId: `t-${i}`,
            sessionId: 's-1',
            createdAt: new Date(now + i).toISOString(),
          }),
        );
      }
      const page1 = await store.list('s-1', { pageSize: 2 });
      expect(page1.tasks.map((t) => t.taskId)).toEqual(['t-0', 't-1']);
      expect(page1.nextCursor).toBeDefined();

      const page2 = await store.list('s-1', { pageSize: 2, cursor: page1.nextCursor });
      expect(page2.tasks.map((t) => t.taskId)).toEqual(['t-2', 't-3']);
      expect(page2.nextCursor).toBeDefined();

      const page3 = await store.list('s-1', { pageSize: 2, cursor: page2.nextCursor });
      expect(page3.tasks.map((t) => t.taskId)).toEqual(['t-4']);
      expect(page3.nextCursor).toBeUndefined();
    });

    it('clamps pageSize to bounds', async () => {
      await store.create(makeRecord({ taskId: 'only', sessionId: 's-1' }));
      const lo = await store.list('s-1', { pageSize: 0 });
      expect(lo.tasks).toHaveLength(1); // clamped to 1, only 1 task
      const hi = await store.list('s-1', { pageSize: 1000 });
      expect(hi.tasks).toHaveLength(1);
    });

    it('falls back to offset 0 for an unparseable cursor', async () => {
      await store.create(makeRecord({ taskId: 'only', sessionId: 's-1' }));
      const page = await store.list('s-1', { cursor: 'totally-not-base64!!!' });
      expect(page.tasks).toHaveLength(1);
    });

    it('falls back to offset 0 when cursor decodes to a negative offset', async () => {
      await store.create(makeRecord({ taskId: 'only', sessionId: 's-1' }));
      const bogus = Buffer.from(JSON.stringify({ offset: -5 })).toString('base64url');
      const page = await store.list('s-1', { cursor: bogus });
      expect(page.tasks).toHaveLength(1);
    });

    it('falls back to offset 0 when cursor decodes to a non-integer offset', async () => {
      await store.create(makeRecord({ taskId: 'only', sessionId: 's-1' }));
      const bogus = Buffer.from(JSON.stringify({ offset: 1.5 })).toString('base64url');
      const page = await store.list('s-1', { cursor: bogus });
      expect(page.tasks).toHaveLength(1);
    });

    it('excludes expired rows from results', async () => {
      const now = Date.now();
      await store.create(makeRecord({ taskId: 'fresh', sessionId: 's-1', expiresAt: now + 60_000 }));
      // bypass the create-side expiry check to force an expired row in the DB
      const expiredRec = makeRecord({ taskId: 'old', sessionId: 's-1' });
      await store.create(expiredRec);
      store
        .getDatabase()
        .prepare('UPDATE mcp_tasks SET expires_at = ? WHERE task_id = ?')
        .run(now - 1, 'old');
      const page = await store.list('s-1');
      expect(page.tasks.map((t) => t.taskId)).toEqual(['fresh']);
    });

    it('orphan-detects dead CLI executor in listed tasks', async () => {
      const dead = jest.fn().mockReturnValue(false);
      const p = tmpDbPath();
      const s = new SqliteTaskStore({
        path: p,
        ttlCleanupIntervalMs: 0,
        livenessProbe: dead,
      });
      const rec = makeRecord({
        taskId: 'orphan',
        status: 'working',
        executor: { host: 'cli', pid: 9999 },
      });
      await s.create(rec);
      const events: TaskRecord[] = [];
      await s.subscribeTerminal(rec.taskId, rec.sessionId, (r) => events.push(r));

      const page = await s.list(rec.sessionId);
      expect(page.tasks).toHaveLength(1);
      expect(page.tasks[0].status).toBe('failed');
      await new Promise((r) => setImmediate(r));
      expect(events).toHaveLength(1);
      await s.destroy();
      cleanup(p);
    });

    it.each([
      ['get', (s: SqliteTaskStore) => s.get('second', 's-1')],
      ['update', (s: SqliteTaskStore) => s.update('second', 's-1', { statusMessage: 'late' })],
      ['list', async (s: SqliteTaskStore) => (await s.list('s-1')).tasks[1]],
    ])(
      '%s keeps a task that another process ended after it was read, past the expiry it had then',
      async (name, run) => {
        const p = tmpDbPath();
        const start = Date.now();
        const now = jest.spyOn(Date, 'now').mockReturnValue(start);
        const other = new SqliteTaskStore({ path: p, ttlCleanupIntervalMs: 0 });
        const s = new SqliteTaskStore({ path: p, ttlCleanupIntervalMs: 0, livenessProbe: (pid) => pid === 2 && ended });
        let ended = false;
        const endSecond = () => {
          if (ended) return;
          ended = true;
          now.mockReturnValue(start);
          const outcome = { kind: 'ok' as const, data: 'done' };
          void other.update('second', 's-1', { status: 'completed', outcome, expiresAt: start + 600_000 });
          now.mockReturnValue(start + 1_001);
        };
        try {
          await s.create(makeRecord({ taskId: 'first', executor: { host: 'cli', pid: 1 } }));
          const createdAt = new Date(start + 1).toISOString();
          const expiresAt = start + 1_000;
          await s.create(makeRecord({ taskId: 'second', createdAt, expiresAt, executor: { host: 'cli', pid: 1 } }));
          if (name === 'list') await s.subscribeTerminal('first', 's-1', endSecond);
          else {
            now.mockReturnValue(start + 1_001);
            const reads = (s as unknown as { stmts: { get: { get: (...key: string[]) => unknown } } }).stmts;
            const read = reads.get;
            reads.get = {
              get: (...key) => {
                const row = read.get(...key);
                endSecond();
                return row;
              },
            };
          }

          const found = await run(s);

          if (name !== 'update') expect(found).toMatchObject({ status: 'completed', outcome: { data: 'done' } });
          expect(await other.get('second', 's-1')).toMatchObject({ status: 'completed', outcome: { data: 'done' } });
        } finally {
          now.mockRestore();
          await other.destroy();
          await s.destroy();
          cleanup(p);
        }
      },
    );

    it('does not orphan-detect listed tasks with non-cli executor', async () => {
      const probe = jest.fn().mockReturnValue(false);
      const p = tmpDbPath();
      const s = new SqliteTaskStore({
        path: p,
        ttlCleanupIntervalMs: 0,
        livenessProbe: probe,
      });
      await s.create(
        makeRecord({
          taskId: 'in-proc',
          status: 'working',
          executor: { host: 'in-process' },
        }),
      );
      const page = await s.list('s-1');
      expect(page.tasks[0].status).toBe('working');
      expect(probe).not.toHaveBeenCalled();
      await s.destroy();
      cleanup(p);
    });
  });

  describe('pub/sub', () => {
    it('subscribeTerminal receives publishTerminal events', async () => {
      const rec = makeRecord();
      const events: TaskRecord[] = [];
      await store.subscribeTerminal(rec.taskId, rec.sessionId, (r) => events.push(r));
      await store.publishTerminal(rec);
      await new Promise((r) => setImmediate(r));
      expect(events).toEqual([rec]);
    });

    it('unsubscribe removes the listener', async () => {
      const rec = makeRecord();
      const events: TaskRecord[] = [];
      const unsub = await store.subscribeTerminal(rec.taskId, rec.sessionId, (r) => events.push(r));
      await unsub();
      await store.publishTerminal(rec);
      await new Promise((r) => setImmediate(r));
      expect(events).toHaveLength(0);
    });

    it('subscribeCancel receives publishCancel events', async () => {
      const cancels: number[] = [];
      await store.subscribeCancel('t-1', 's-1', () => cancels.push(1));
      await store.publishCancel('t-1', 's-1');
      await new Promise((r) => setImmediate(r));
      expect(cancels).toEqual([1]);
    });

    it('cancel unsubscribe removes the listener', async () => {
      const cancels: number[] = [];
      const unsub = await store.subscribeCancel('t-1', 's-1', () => cancels.push(1));
      await unsub();
      await store.publishCancel('t-1', 's-1');
      await new Promise((r) => setImmediate(r));
      expect(cancels).toHaveLength(0);
    });
  });

  describe('purgeExpired', () => {
    it('deletes only expired rows and returns count', async () => {
      const now = Date.now();
      await store.create(makeRecord({ taskId: 'fresh', expiresAt: now + 60_000 }));
      await store.create(makeRecord({ taskId: 'expired-1' }));
      await store.create(makeRecord({ taskId: 'expired-2' }));
      // force two rows to be expired in DB
      store
        .getDatabase()
        .prepare('UPDATE mcp_tasks SET expires_at = ? WHERE task_id IN (?, ?)')
        .run(now - 1, 'expired-1', 'expired-2');
      const purged = store.purgeExpired();
      expect(purged).toBe(2);
      const remaining = (store.getDatabase().prepare('SELECT COUNT(*) as n FROM mcp_tasks').get() as { n: number }).n;
      expect(remaining).toBe(1);
    });

    it('returns 0 and logs when prepared statement throws', async () => {
      const warn = jest.fn();
      const p = tmpDbPath();
      const s = new SqliteTaskStore({
        path: p,
        ttlCleanupIntervalMs: 0,
        logger: { warn } as SqliteTaskLogger,
      });
      // force cleanup statement to throw
      const stmts = (s as unknown as { stmts: { cleanup: { run: () => unknown } } }).stmts;
      stmts.cleanup.run = () => {
        throw new Error('boom');
      };
      const result = s.purgeExpired();
      expect(result).toBe(0);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('purgeExpired failed'),
        expect.objectContaining({ error: 'boom' }),
      );
      await s.destroy();
      cleanup(p);
    });

    it('returns 0 with non-Error throwable', async () => {
      const warn = jest.fn();
      const p = tmpDbPath();
      const s = new SqliteTaskStore({
        path: p,
        ttlCleanupIntervalMs: 0,
        logger: { warn } as SqliteTaskLogger,
      });
      const stmts = (s as unknown as { stmts: { cleanup: { run: () => unknown } } }).stmts;
      stmts.cleanup.run = () => {
        throw 'string-thrown';
      };
      expect(s.purgeExpired()).toBe(0);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('purgeExpired failed'),
        expect.objectContaining({ error: 'string-thrown' }),
      );
      await s.destroy();
      cleanup(p);
    });
  });

  describe('destroy', () => {
    it('clears the cleanup timer when one was started', async () => {
      const p = tmpDbPath();
      const s = new SqliteTaskStore({ path: p, ttlCleanupIntervalMs: 1000 });
      // No assertion needed beyond destroy not throwing — the timer was created internally.
      await expect(s.destroy()).resolves.toBeUndefined();
      cleanup(p);
    });

    it('swallows errors during db.close', async () => {
      const p = tmpDbPath();
      const s = new SqliteTaskStore({ path: p, ttlCleanupIntervalMs: 0 });
      // Replace db.close with a thrower
      const db = s.getDatabase();
      (db as unknown as { close: () => void }).close = () => {
        throw new Error('close failed');
      };
      await expect(s.destroy()).resolves.toBeUndefined();
      cleanup(p);
    });

    it('removes all subscribers', async () => {
      const cb = jest.fn();
      await store.subscribeTerminal('t', 's', cb);
      await store.subscribeCancel('t', 's', cb);
      await store.destroy();
      // Re-create for afterEach to clean up safely
      store = new SqliteTaskStore({ path: dbPath, ttlCleanupIntervalMs: 0 });
    });
  });

  describe('encryption', () => {
    it('round-trips records through encrypted storage', async () => {
      const p = tmpDbPath();
      const s = new SqliteTaskStore({
        path: p,
        ttlCleanupIntervalMs: 0,
        encryption: { secret: 'a-very-long-secret-string-with-enough-entropy' },
      });
      const rec = makeRecord({
        request: { method: 'tools/call', params: { name: 'sensitive', arguments: { token: 'abc' } } },
      });
      await s.create(rec);
      const got = await s.get(rec.taskId, rec.sessionId);
      expect(got?.request.params).toEqual({ name: 'sensitive', arguments: { token: 'abc' } });

      // Verify the on-disk record_json is NOT plaintext JSON
      const raw = (
        s.getDatabase().prepare('SELECT record_json FROM mcp_tasks WHERE task_id = ?').get(rec.taskId) as {
          record_json: string;
        }
      ).record_json;
      expect(raw).not.toContain('sensitive');
      expect(() => JSON.parse(raw)).toThrow();
      await s.destroy();
      cleanup(p);
    });

    it('encrypted updates also round-trip', async () => {
      const p = tmpDbPath();
      const s = new SqliteTaskStore({
        path: p,
        ttlCleanupIntervalMs: 0,
        encryption: { secret: 'another-very-long-test-secret-with-entropy' },
      });
      const rec = makeRecord();
      await s.create(rec);
      const updated = await s.update(rec.taskId, rec.sessionId, {
        status: 'completed',
        outcome: { kind: 'error', error: { code: 1, message: 'nope' } },
      });
      expect(updated?.status).toBe('completed');
      expect(updated?.outcome).toEqual({ kind: 'error', error: { code: 1, message: 'nope' } });
      const reloaded = await s.get(rec.taskId, rec.sessionId);
      expect(reloaded).toEqual(updated);
      await s.destroy();
      cleanup(p);
    });
  });

  describe('prepared statements not initialized', () => {
    it('throws when statements are reset', async () => {
      const p = tmpDbPath();
      const s = new SqliteTaskStore({ path: p, ttlCleanupIntervalMs: 0 });
      (s as unknown as { stmts: unknown }).stmts = null;
      await expect(s.create(makeRecord())).rejects.toThrow(/prepared statements not initialized/);
      // Restore so destroy works
      (s as unknown as { prepareStatements: () => void }).prepareStatements();
      await s.destroy();
      cleanup(p);
    });
  });
});

describe('SqliteTaskStore.createWithinLimit', () => {
  const stores: Array<{ store: SqliteTaskStore; dbPath: string }> = [];

  function openStore(livenessProbe: (pid: number) => boolean = () => true): SqliteTaskStore {
    const dbPath = tmpDbPath();
    const store = new SqliteTaskStore({ path: dbPath, ttlCleanupIntervalMs: 0, livenessProbe });
    stores.push({ store, dbPath });
    return store;
  }

  afterEach(async () => {
    for (const { store, dbPath } of stores.splice(0)) {
      await store.destroy();
      cleanup(dbPath);
    }
  });

  it('refuses a task over the cap, and counts each owner separately', async () => {
    const store = openStore();

    expect(await store.createWithinLimit(makeRecord({ taskId: 'a1' }), 2)).toBe(true);
    expect(await store.createWithinLimit(makeRecord({ taskId: 'a2' }), 2)).toBe(true);
    expect(await store.createWithinLimit(makeRecord({ taskId: 'a3' }), 2)).toBe(false);
    expect(await store.get('a3', 's-1')).toBeNull();
    expect(await store.createWithinLimit(makeRecord({ taskId: 'b1', sessionId: 's-2' }), 2)).toBe(true);
  });

  it('counts a task waiting for input', async () => {
    const store = openStore();
    await store.createWithinLimit(makeRecord({ taskId: 'a1', status: 'input_required' }), 1);

    expect(await store.createWithinLimit(makeRecord({ taskId: 'a2' }), 1)).toBe(false);
  });

  it.each(['completed', 'failed', 'cancelled'] as const)('stops counting a task once it is %s', async (status) => {
    const store = openStore();
    await store.createWithinLimit(makeRecord({ taskId: 'a1' }), 1);
    await store.update('a1', 's-1', { status });

    expect(await store.createWithinLimit(makeRecord({ taskId: 'a2' }), 1)).toBe(true);
  });

  it('stops counting a task once it is deleted', async () => {
    const store = openStore();
    await store.createWithinLimit(makeRecord({ taskId: 'a1' }), 1);
    await store.delete('a1', 's-1');

    expect(await store.createWithinLimit(makeRecord({ taskId: 'a2' }), 1)).toBe(true);
  });

  it('stops counting a task once it expires, before or after cleanup', async () => {
    const store = openStore();
    await store.createWithinLimit(makeRecord({ taskId: 'a1', expiresAt: Date.now() + 50 }), 2);
    await store.createWithinLimit(makeRecord({ taskId: 'a2', expiresAt: Date.now() + 50 }), 2);
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(await store.createWithinLimit(makeRecord({ taskId: 'a3' }), 2)).toBe(true);
    store.purgeExpired();
    expect(await store.createWithinLimit(makeRecord({ taskId: 'a4' }), 2)).toBe(true);
  });

  it('marks a task whose CLI worker died as failed, and stops counting it', async () => {
    const deadPid = 4242;
    const store = openStore((pid) => pid !== deadPid);
    await store.createWithinLimit(makeRecord({ taskId: 'a1', executor: { host: 'cli', pid: deadPid } }), 1);

    expect(await store.createWithinLimit(makeRecord({ taskId: 'a2' }), 1)).toBe(true);
    expect((await store.get('a1', 's-1'))?.status).toBe('failed');
  });

  it('keeps counting a task whose CLI worker is alive', async () => {
    const store = openStore(() => true);
    await store.createWithinLimit(makeRecord({ taskId: 'a1', executor: { host: 'cli', pid: 4242 } }), 1);

    expect(await store.createWithinLimit(makeRecord({ taskId: 'a2' }), 1)).toBe(false);
  });

  it('holds the cap across two stores sharing one database file', async () => {
    const first = openStore();
    const dbPath = stores[0]?.dbPath ?? '';
    const second = new SqliteTaskStore({ path: dbPath, ttlCleanupIntervalMs: 0 });

    const created = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        (index % 2 === 0 ? first : second).createWithinLimit(makeRecord({ taskId: `t${index}` }), 4),
      ),
    );
    await second.destroy();

    expect(created.filter(Boolean)).toHaveLength(4);
  });
});

describe('SqliteTaskStore orphan detection and the worker host', () => {
  const deadPid = 4242;
  const stores: Array<{ store: SqliteTaskStore; dbPath: string }> = [];

  function openStore(): SqliteTaskStore {
    const dbPath = tmpDbPath();
    const store = new SqliteTaskStore({
      path: dbPath,
      ttlCleanupIntervalMs: 0,
      livenessProbe: (pid) => pid !== deadPid,
    });
    stores.push({ store, dbPath });
    return store;
  }

  afterEach(async () => {
    for (const { store, dbPath } of stores.splice(0)) {
      await store.destroy();
      cleanup(dbPath);
    }
  });

  it.each([
    ['on this host', getHostname()],
    ['recorded without a host', undefined],
  ])('marks a task whose CLI worker died %s as failed', async (_label, hostname) => {
    const store = openStore();
    await store.create(makeRecord({ taskId: 'a1', executor: { host: 'cli', pid: deadPid, hostname } }));

    expect((await store.get('a1', 's-1'))?.status).toBe('failed');
  });

  it('leaves a task whose CLI worker runs on another host as it is, on get, list and create', async () => {
    const store = openStore();
    const elsewhere = { host: 'cli' as const, pid: deadPid, hostname: 'another-host.internal' };
    await store.createWithinLimit(makeRecord({ taskId: 'a1', executor: elsewhere }), 1);

    expect((await store.get('a1', 's-1'))?.status).toBe('working');
    expect((await store.list('s-1')).tasks.map((task) => task.status)).toEqual(['working']);
    expect(await store.createWithinLimit(makeRecord({ taskId: 'a2' }), 1)).toBe(false);
  });
});

describe('SqliteTaskStore.update(), conditional on the stored status (#1750)', () => {
  let store: SqliteTaskStore;
  let other: SqliteTaskStore;
  let dbPath: string;
  const pause = { status: 'input_required' as const };

  beforeEach(async () => {
    dbPath = tmpDbPath();
    store = new SqliteTaskStore({ path: dbPath, ttlCleanupIntervalMs: 0 });
    other = new SqliteTaskStore({ path: dbPath, ttlCleanupIntervalMs: 0 });
    await store.create(makeRecord());
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await other.destroy();
    await store.destroy();
    cleanup(dbPath);
  });

  /** Another process cancels the task once, after this store read the row and before it writes. */
  function cancelFromAnotherProcessBeforeTheWrite(): void {
    const target = store as unknown as { rowToRecord: (row: unknown) => TaskRecord };
    const rowToRecord = target.rowToRecord.bind(store);
    let cancelled = false;
    jest.spyOn(target, 'rowToRecord').mockImplementation((row) => {
      const record = rowToRecord(row);
      if (!cancelled) {
        cancelled = true;
        void other.update('t-1', 's-1', { status: 'cancelled' });
      }
      return record;
    });
  }

  it.each(['get', 'list'] as const)(
    'leaves what another process wrote since %s read a task whose worker died',
    async (read) => {
      const dead = new SqliteTaskStore({ path: dbPath, ttlCleanupIntervalMs: 0, livenessProbe: () => false });
      await other.update('t-1', 's-1', { executor: { host: 'cli', pid: 4242 } });
      // The worker stored its question, and ended, after the row was read
      const target = dead as unknown as { isOrphaned: (record: TaskRecord) => boolean };
      const isOrphaned = target.isOrphaned.bind(dead);
      jest.spyOn(target, 'isOrphaned').mockImplementation((record) => {
        void other.update('t-1', 's-1', pause);
        return isOrphaned(record);
      });
      const published = jest.spyOn(dead, 'publishTerminal');

      const found = read === 'get' ? await dead.get('t-1', 's-1') : (await dead.list('s-1')).tasks[0];

      expect(found?.status).toBe('input_required');
      expect(published).not.toHaveBeenCalled();
      await expect(other.get('t-1', 's-1')).resolves.toMatchObject({ status: 'input_required' });
      await dead.destroy();
    },
  );

  it.each(['get', 'list', 'createWithinLimit'] as const)(
    'leaves a task running whose server says so again after %s read it',
    async (read) => {
      const reader = new SqliteTaskStore({ path: dbPath, ttlCleanupIntervalMs: 0 });
      const renewed = { host: 'in-process' as const, endsBy: Date.now() + 30_000 };
      await other.update('t-1', 's-1', { executor: { host: 'in-process', endsBy: Date.now() - 120_000 } });
      const target = reader as unknown as { isOrphaned: (record: TaskRecord) => boolean };
      const isOrphaned = target.isOrphaned.bind(reader);
      const judged = jest.spyOn(target, 'isOrphaned').mockImplementation((record) => {
        const answer = isOrphaned(record);
        void other.update('t-1', 's-1', { executor: renewed });
        return answer;
      });
      const published = jest.spyOn(reader, 'publishTerminal');

      if (read === 'get') await reader.get('t-1', 's-1');
      else if (read === 'list') await reader.list('s-1');
      else expect(await reader.createWithinLimit(makeRecord({ taskId: 't-2', sessionId: 's-1' }), 1)).toBe(false);

      expect(judged).toHaveReturnedWith(true);
      expect(published).not.toHaveBeenCalled();
      await expect(other.get('t-1', 's-1')).resolves.toMatchObject({ status: 'working', executor: renewed });
      await reader.destroy();
    },
  );

  it('keeps a task cancelled when another process cancels it between the check and the write', async () => {
    cancelFromAnotherProcessBeforeTheWrite();

    await expect(store.update('t-1', 's-1', pause, { ifStatus: ['working'] })).resolves.toBeNull();
    await expect(other.get('t-1', 's-1')).resolves.toMatchObject({ status: 'cancelled' });
  });

  it('changes a task only while it asks one of the input requests ifAsked names', async () => {
    const answer = (key: string) =>
      store.update('t-1', 's-1', { status: 'working', inputRequests: undefined }, { ifAsked: [key, 'other'] });
    await expect(answer('name')).resolves.toBeNull();
    await store.update('t-1', 's-1', { status: 'input_required', inputRequests: { name: {} } });

    await expect(answer('toString')).resolves.toBeNull();
    await expect(answer('name')).resolves.toMatchObject({ status: 'working' });
    await expect(answer('name')).resolves.toBeNull();
  });

  it('never changes a terminal task, and changes one only from the statuses ifStatus names', async () => {
    await expect(
      store.update('t-1', 's-1', { status: 'working' }, { ifStatus: ['input_required'] }),
    ).resolves.toBeNull();
    await store.update('t-1', 's-1', { status: 'failed' });

    await expect(store.update('t-1', 's-1', { status: 'completed' })).resolves.toBeNull();
    await expect(store.get('t-1', 's-1')).resolves.toMatchObject({ status: 'failed' });
  });
});
