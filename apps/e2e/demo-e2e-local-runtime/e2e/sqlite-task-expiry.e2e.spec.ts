/**
 * E2E: a task that another process completes and keeps longer stays in the shared SQLite file, also when this process
 * read it before that and finds the expiry it read passed.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { SqliteTaskStore, type SqliteTaskRecord as TaskRecord } from '@frontmcp/storage-sqlite';

const SESSION = 'e2e-session';
const EXPIRES_IN_MS = 8000;

function runningTask(taskId: string, pid: number, createdAt: number, expiresAt: number): TaskRecord {
  const created = new Date(createdAt).toISOString();
  return {
    taskId,
    sessionId: SESSION,
    status: 'working',
    createdAt: created,
    lastUpdatedAt: created,
    ttlMs: expiresAt - createdAt,
    expiresAt,
    request: { method: 'tools/call', params: { name: 'report', arguments: {} } },
    executor: { host: 'cli', pid },
  };
}

function sleepUntil(time: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, time - Date.now()));
}

it('tasks/list keeps a task that another process completed while the list was made', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-runtime-tasks-'));
  const dbPath = path.join(dir, 'tasks.sqlite');
  const start = Date.now();
  const expiresAt = start + EXPIRES_IN_MS;
  const project = path.join(__dirname, '..');
  const completeSecond = () =>
    execFileSync(process.execPath, ['--import', 'tsx', path.join(project, 'fixture', 'task-ender.ts')], {
      cwd: project,
      input: 'go\n',
      env: {
        ...process.env,
        DB_PATH: dbPath,
        TASK_ID: 'second',
        SESSION_ID: SESSION,
        EXPIRES_AT: String(start + 600_000),
      },
    }).toString();
  let reported = '';
  const store = new SqliteTaskStore({
    path: dbPath,
    ttlCleanupIntervalMs: 0,
    livenessProbe: (pid) => {
      if (pid === 1) reported = completeSecond();
      sleepUntil(expiresAt + 1);
      return false;
    },
  });
  try {
    await store.create(runningTask('first', 1, start, start + 600_000));
    await store.create(runningTask('second', 2, start + 1, expiresAt));

    const { tasks } = await store.list(SESSION);

    expect(reported).toContain('result {"status":"completed"}');
    expect(tasks.map(({ taskId, status }) => [taskId, status])).toEqual([
      ['first', 'failed'],
      ['second', 'completed'],
    ]);
    await expect(store.get('second', SESSION)).resolves.toMatchObject({ outcome: { kind: 'ok', data: 'done' } });
  } finally {
    await store.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
