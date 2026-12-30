import { createMemoryStorage } from '@frontmcp/utils';

import { onConnection } from '../../../notification/request-connection';
import { StorageTaskStore } from '../../store/storage-task.store';
import { TaskRegistry } from '../../task.registry';
import type { TaskRecord } from '../../task.types';
import type { TaskNotifier } from '../task-notifier';
import { runTaskInBackground } from '../task-runner';

const OWNER = 'session-runner';

function newTask(taskId: string): TaskRecord {
  const now = Date.now();
  return {
    taskId,
    sessionId: OWNER,
    status: 'working',
    createdAt: new Date(now).toISOString(),
    lastUpdatedAt: new Date(now).toISOString(),
    ttlMs: 60_000,
    expiresAt: now + 60_000,
    request: { method: 'tools/call', params: { name: 'export_report', arguments: {} } },
  };
}

describe('the status of a task', () => {
  const desk = { name: 'desk' } as never;
  const record = newTask('task-of-the-desk');
  const registry = new TaskRegistry();
  let store: StorageTaskStore;

  beforeEach(async () => {
    const storage = createMemoryStorage({ prefix: 'mcp:task:' });
    await storage.connect();
    store = new StorageTaskStore(storage);
    await store.createWithinLimit(record, 1);
  });

  afterEach(async () => {
    await store.destroy();
  });

  /** What is told about the task, and to whom, when its tool does this. */
  async function toldOf(tool: () => Promise<unknown>) {
    const sendStatus = jest.fn();
    await runTaskInBackground({
      record,
      cleanedRequestParams: record.request.params,
      ctx: { authInfo: { transport: onConnection({}, desk) } },
      scope: { runFlowForOutput: async () => (await tool(), { content: [] }) } as never,
      store,
      registry,
      notifier: { sendStatus } as unknown as TaskNotifier,
    });
    return sendStatus.mock.calls.map(([{ status }, connection]) => [status, connection]);
  }

  it('goes to the connection the task was started on, which is forgotten then', async () => {
    expect(await toldOf(async () => undefined)).toEqual([['completed', desk]]);
    expect(registry.connectionOf(record, undefined)).toBeUndefined();
  });

  it('goes there too when the end of the task could not be stored at first', async () => {
    jest.spyOn(store, 'update').mockRejectedValueOnce(new Error('The store is away'));

    expect(await toldOf(async () => undefined)).toEqual([['failed', desk]]);
    expect(registry.connectionOf(record, undefined)).toBeUndefined();
  });

  it('stays cancelled when the cancel lands between the end of the tool and its write', async () => {
    const update = store.update.bind(store);
    jest.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      await update(record.taskId, record.sessionId, { status: 'cancelled' });
      return update(...args);
    });

    expect(await toldOf(async () => undefined)).toEqual([['cancelled', desk]]);
    expect((await store.get(record.taskId, record.sessionId))?.status).toBe('cancelled');
  });

  it.each([
    ['fails', () => Promise.reject(new Error('The store is away'))],
    ['does not find the task yet', () => Promise.resolve(null)],
  ])('is that of its run also when the read before its start %s', async (_case, read) => {
    jest.spyOn(store, 'get').mockImplementationOnce(read);

    expect(await toldOf(async () => undefined)).toEqual([['completed', desk]]);
  });

  it('is told by the cancel alone when the task was cancelled just before its start: its tool does not run', async () => {
    const subscribe = store.subscribeCancel.bind(store);
    jest.spyOn(store, 'subscribeCancel').mockImplementation(async (...args) => {
      await store.update(record.taskId, record.sessionId, { status: 'cancelled' });
      return subscribe(...args);
    });
    const tool = jest.fn(async () => undefined);

    expect(await toldOf(tool)).toEqual([]);
    expect(tool).not.toHaveBeenCalled();
    expect((await store.get(record.taskId, record.sessionId))?.status).toBe('cancelled');
    expect(registry.connectionOf(record, undefined)).toBeUndefined();
  });
});

describe('runTaskInBackground when its own bookkeeping fails', () => {
  const previousNodeEnv = process.env['NODE_ENV'];
  let store: StorageTaskStore;

  beforeEach(async () => {
    process.env['NODE_ENV'] = 'production';
    const storage = createMemoryStorage({ prefix: 'mcp:task:' });
    await storage.connect();
    store = new StorageTaskStore(storage);
  });

  afterEach(async () => {
    process.env['NODE_ENV'] = previousNodeEnv;
    jest.restoreAllMocks();
    await store.destroy();
  });

  it('marks the task failed without the internal message, and frees its concurrency slot', async () => {
    const crashed = newTask('task-crashed');
    await store.createWithinLimit(crashed, 1);
    const unreachable = new Error('task store at 10.0.4.7:6379 is unreachable');
    jest.spyOn(store, 'get').mockRejectedValueOnce(unreachable).mockRejectedValueOnce(unreachable);

    await runTaskInBackground({
      record: crashed,
      cleanedRequestParams: crashed.request.params,
      ctx: {},
      scope: { runFlowForOutput: jest.fn(async () => ({ content: [] })) } as never,
      store,
      registry: new TaskRegistry(),
      notifier: { sendStatus: jest.fn() } as unknown as TaskNotifier,
    });

    const record = await store.get(crashed.taskId, OWNER);
    expect(record?.status).toBe('failed');
    expect(record?.statusMessage).toMatch(/^Internal FrontMCP error/);
    expect(JSON.stringify(record)).not.toContain('10.0.4.7');
    expect(await store.createWithinLimit(newTask('task-next'), 1)).toBe(true);
  });
});
