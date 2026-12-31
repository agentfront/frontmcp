import { createMemoryStorage } from '@frontmcp/utils';

import { FlowControl } from '../../../common/interfaces/flow.interface';
import { ToolCredentialsRequiredError } from '../../../errors';
import { onConnection } from '../../../notification/request-connection';
import { MrtrExchange } from '../../../transport/mcp-20260728/mrtr';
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

  it('is told once for a cancelled task: by the cancel in this process, else by the run', async () => {
    const cancel = () => store.update(record.taskId, OWNER, { status: 'cancelled' });

    expect(await toldOf(async () => (await cancel(), registry.abort(record.taskId, 'tasks/cancel')))).toEqual([]);

    await store.delete(record.taskId, OWNER);
    await store.createWithinLimit(record, 1);
    expect(await toldOf(async () => (await cancel(), store.publishCancel(record.taskId, OWNER)))).toEqual([
      ['cancelled', desk],
    ]);
  });

  it('does not run the tool of a task that was cancelled before its start', async () => {
    await store.update(record.taskId, OWNER, { status: 'cancelled' });
    const tool = jest.fn(async () => undefined);

    expect(await toldOf(tool)).toEqual([]);
    expect(tool).not.toHaveBeenCalled();
    expect((await store.get(record.taskId, OWNER))?.status).toBe('cancelled');
  });

  it('runs a task whose record can not be read just before its start', async () => {
    jest.spyOn(store, 'get').mockRejectedValueOnce(new Error('The store is away'));

    expect(await toldOf(async () => undefined)).toEqual([['completed', desk]]);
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
    jest.spyOn(store, 'update').mockRejectedValueOnce(new Error('task store at 10.0.4.7:6379 is unreachable'));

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

describe('runTaskInBackground when the user must connect a credential (D4, #1704)', () => {
  const CONNECT_URL = 'https://server.example/oauth/connect?token=t';
  let store: StorageTaskStore;

  beforeEach(async () => {
    const storage = createMemoryStorage({ prefix: 'mcp:task:' });
    await storage.connect();
    store = new StorageTaskStore(storage);
  });

  afterEach(async () => {
    await store.destroy();
  });

  it.each([
    ['thrown', (error: Error) => error],
    ['passed to this.fail()', (error: Error) => failedWith(error)],
  ])('stores the isError result telling the model what to ask the user, never -32042 (%s)', async (_how, raise) => {
    const task = newTask('task-credentials');
    await store.createWithinLimit(task, 1);
    const error = new ToolCredentialsRequiredError({
      toolId: 'export_report',
      providers: ['github'],
      authUrl: CONNECT_URL,
    });

    await runTaskInBackground({
      record: task,
      cleanedRequestParams: task.request.params,
      // The request that created the task came from a client that declared URL-mode elicitation
      ctx: { mrtrExchange: { supportsElicitation: () => true, resolveElicitation: jest.fn() } },
      scope: { runFlowForOutput: jest.fn().mockRejectedValue(raise(error)) } as never,
      store,
      registry: new TaskRegistry(),
      notifier: { sendStatus: jest.fn() } as unknown as TaskNotifier,
    });

    const record = await store.get(task.taskId, OWNER);
    expect(record?.status).toBe('failed');
    expect(record?.outcome).toEqual({
      kind: 'ok',
      data: expect.objectContaining({
        isError: true,
        content: [{ type: 'text', text: `Connect github to use export_report: ${CONNECT_URL}` }],
        _meta: expect.objectContaining({ code: 'TOOL_CREDENTIALS_REQUIRED', authUrl: CONNECT_URL }),
      }),
    });
  });
});

describe('runTaskInBackground when the tool asks for input', () => {
  it('stores what was asked by then, and the values carried to the run that answers it', async () => {
    const storage = createMemoryStorage({ prefix: 'mcp:task:' });
    await storage.connect();
    const store = new StorageTaskStore(storage);
    const task = newTask('task-asks');
    await store.createWithinLimit(task, 1);
    const exchange = new MrtrExchange({
      clientCapabilities: { elicitation: {} },
      binding: { principal: 'ada', binding: 'export_report' },
    });
    const ask = async (message: string) => exchange.resolveElicitation({ message, requestedSchema: {} });

    await runTaskInBackground({
      record: task,
      cleanedRequestParams: task.request.params,
      ctx: {},
      scope: {
        runFlowForOutput: async () => {
          exchange.carry('note', 'kept');
          await Promise.all([ask('Which month?'), ask('Which format?')]);
        },
      } as never,
      store,
      registry: new TaskRegistry(),
      notifier: { sendStatus: jest.fn() } as unknown as TaskNotifier,
    });

    const record = await store.get(task.taskId, OWNER);
    expect(record?.status).toBe('input_required');
    expect(Object.keys(record?.inputRequests ?? {})).toEqual(['elicitation-1', 'elicitation-2']);
    expect(Object.keys(record?.carriedValues ?? {})).toEqual([
      'note',
      'question:elicitation-1',
      'question:elicitation-2',
    ]);
    await store.destroy();
  });
});

function failedWith(error: Error): FlowControl {
  try {
    FlowControl.fail(error);
  } catch (signal) {
    return signal as FlowControl;
  }
  throw new Error('FlowControl.fail did not throw');
}
