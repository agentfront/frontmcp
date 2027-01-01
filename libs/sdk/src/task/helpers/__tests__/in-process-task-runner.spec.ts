/** A task that runs in a server's own process says that it is alive: once the process is gone, whoever reads it ends it. */
import { createMemoryStorage, type RootStorage } from '@frontmcp/utils';

import { StorageTaskStore } from '../../store/storage-task.store';
import { TaskRegistry } from '../../task.registry';
import type { TaskRecord } from '../../task.types';
import { InProcessTaskRunner } from '../in-process-task-runner';
import type { TaskNotifier } from '../task-notifier';

const OWNER = 'principal:ann';
const MINUTE = 60_000;

function newTask(ttlMs = 60 * MINUTE): TaskRecord {
  const now = Date.now();
  return {
    taskId: 'task-1',
    sessionId: OWNER,
    status: 'working',
    createdAt: new Date(now).toISOString(),
    lastUpdatedAt: new Date(now).toISOString(),
    ttlMs,
    expiresAt: now + ttlMs,
    request: { method: 'tools/call', params: { name: 'export_report', arguments: {} } },
  };
}

describe('a task in the process of a server', () => {
  let storage: RootStorage;
  let itsServer: StorageTaskStore;
  let otherServer: StorageTaskStore;
  let tool: jest.Mock;

  async function start(ttlMs?: number): Promise<void> {
    const record = newTask(ttlMs);
    await itsServer.createWithinLimit(record, 1);
    const runner = new InProcessTaskRunner({
      scope: { runFlowForOutput: tool } as never,
      store: itsServer,
      registry: new TaskRegistry(),
      notifier: { sendStatus: jest.fn() } as unknown as TaskNotifier,
    });
    await runner.run(record, { cleanedRequestParams: record.request.params, ctx: {} });
    await jest.advanceTimersByTimeAsync(0);
    expect(tool).toHaveBeenCalledTimes(1);
  }

  beforeEach(async () => {
    jest.useFakeTimers();
    storage = createMemoryStorage({ prefix: 'mcp:task:' });
    await storage.connect();
    itsServer = new StorageTaskStore(storage);
    otherServer = new StorageTaskStore(storage);
    tool = jest.fn(() => new Promise(() => undefined));
  });

  afterEach(async () => {
    jest.clearAllTimers();
    jest.useRealTimers();
    await storage.disconnect();
  });

  it('ends as failed once its process is gone, says why, frees its place and is not run again', async () => {
    await start();
    // The process ends: nothing of it runs any more
    jest.clearAllTimers();

    await jest.advanceTimersByTimeAsync(30_000);
    expect(await otherServer.get('task-1', OWNER)).toMatchObject({ status: 'working' });
    await jest.advanceTimersByTimeAsync(MINUTE + 1_000);

    const message = 'The server that ran the task stopped before it finished. The task is not run again.';
    expect(await otherServer.get('task-1', OWNER)).toMatchObject({
      status: 'failed',
      statusMessage: message,
      outcome: { kind: 'error', error: { code: -32603, message } },
    });
    expect(await otherServer.createWithinLimit({ ...newTask(), taskId: 'task-2' }, 1)).toBe(true);
    expect(tool).toHaveBeenCalledTimes(1);
  });

  it('is not lost while its process lives, however long it takes', async () => {
    await start();

    await jest.advanceTimersByTimeAsync(20 * MINUTE);

    expect(await otherServer.get('task-1', OWNER)).toMatchObject({ status: 'working' });
  });

  it('is not lost to its own server after its tool kept the event loop busy', async () => {
    await start();

    jest.setSystemTime(Date.now() + 10 * MINUTE);

    expect(await itsServer.get('task-1', OWNER)).toMatchObject({ status: 'working' });
  });

  it('is not lost while it waits for the input of its client', async () => {
    await start();
    jest.clearAllTimers();
    await itsServer.update('task-1', OWNER, { status: 'input_required', inputRequests: { a: { method: 'x' } } });

    await jest.advanceTimersByTimeAsync(10 * MINUTE);

    expect(await otherServer.get('task-1', OWNER)).toMatchObject({ status: 'input_required' });
  });

  it('is kept with its place for as long as it runs past its ttl, and a minute after its end', async () => {
    let finish: (result: object) => void = () => undefined;
    tool.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await start(MINUTE);
    const another = (taskId: string) => otherServer.createWithinLimit({ ...newTask(), taskId }, 1);

    await jest.advanceTimersByTimeAsync(120 * MINUTE);
    expect(await otherServer.get('task-1', OWNER)).toMatchObject({ status: 'working', ttlMs: MINUTE });
    expect((await otherServer.list(OWNER)).tasks).toHaveLength(1);
    expect(await another('task-2')).toBe(false);

    finish({ content: [] });
    await jest.advanceTimersByTimeAsync(0);
    expect(await another('task-3')).toBe(true);
    await jest.advanceTimersByTimeAsync(MINUTE - 1_000);
    expect(await otherServer.get('task-1', OWNER)).toMatchObject({ status: 'completed' });
    await jest.advanceTimersByTimeAsync(2_000);
    expect(await otherServer.get('task-1', OWNER)).toBeNull();
  });

  it('is kept for its ttl when it ends before', async () => {
    tool.mockResolvedValue({ content: [] });
    await start(MINUTE);

    await jest.advanceTimersByTimeAsync(MINUTE - 1_000);
    expect(await otherServer.get('task-1', OWNER)).toMatchObject({ status: 'completed' });
    await jest.advanceTimersByTimeAsync(2_000);
    expect(await otherServer.get('task-1', OWNER)).toBeNull();
  });

  it('gives its place back when its process is gone, also past its ttl', async () => {
    await start(MINUTE);
    await jest.advanceTimersByTimeAsync(10 * MINUTE);
    const now = Date.now();
    jest.clearAllTimers();
    // Clearing the timers sets the clock back to its start
    jest.setSystemTime(now);

    await jest.advanceTimersByTimeAsync(91_000);

    expect(await otherServer.createWithinLimit({ ...newTask(), taskId: 'task-2' }, 1)).toBe(true);
    expect(await otherServer.get('task-1', OWNER)).toMatchObject({ status: 'failed' });
  });

  it('says no more that it is alive once it ended', async () => {
    let finish: (result: object) => void = () => undefined;
    tool.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await start();
    finish({ content: [] });
    await jest.advanceTimersByTimeAsync(0);
    const update = jest.spyOn(itsServer, 'update');

    await jest.advanceTimersByTimeAsync(5 * MINUTE);

    expect(await otherServer.get('task-1', OWNER)).toMatchObject({ status: 'completed' });
    expect(update).not.toHaveBeenCalled();
  });
});
