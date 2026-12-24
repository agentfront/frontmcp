import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMemoryStorage, getHostname } from '@frontmcp/utils';

import { StorageTaskStore } from '../../store/storage-task.store';
import type { TaskRecord } from '../../task.types';
import { CliTaskRunner, RUN_TASK_SUBCOMMAND, TASK_WORKER_MARKER } from '../cli-task-runner';

const WORKER_PID = 4242;

function runningTask(executor: TaskRecord['executor']): TaskRecord {
  const now = new Date().toISOString();
  return {
    taskId: 'task-cancel',
    sessionId: 'session-cancel',
    status: 'cancelled',
    createdAt: now,
    lastUpdatedAt: now,
    ttlMs: 60_000,
    expiresAt: Date.now() + 60_000,
    request: { method: 'tools/call', params: { name: 'export_report', arguments: {} } },
    executor,
  };
}

describe('CliTaskRunner.cancel', () => {
  let kill: jest.SpyInstance;
  const logger = { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const runner = new CliTaskRunner({ store: {} as never, logger: logger as never });

  beforeEach(() => {
    kill = jest.spyOn(process, 'kill').mockImplementation(() => true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('sends SIGTERM to a worker on this host', async () => {
    await runner.cancel(runningTask({ host: 'cli', pid: WORKER_PID, hostname: getHostname() }));

    expect(kill).toHaveBeenCalledWith(WORKER_PID, 'SIGTERM');
  });

  it('sends SIGTERM to a worker recorded without a host', async () => {
    await runner.cancel(runningTask({ host: 'cli', pid: WORKER_PID }));

    expect(kill).toHaveBeenCalledWith(WORKER_PID, 'SIGTERM');
  });

  it('signals nothing for a worker on another host', async () => {
    await runner.cancel(runningTask({ host: 'cli', pid: WORKER_PID, hostname: 'another-host.internal' }));

    expect(kill).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining('another host'),
      expect.objectContaining({ taskId: 'task-cancel', hostname: 'another-host.internal' }),
    );
  });
});

describe('CliTaskRunner.run', () => {
  it("records the worker's pid and this host's name", async () => {
    const update = jest.fn(async () => null);
    const runner = new CliTaskRunner({
      store: { update } as never,
      command: { exe: process.execPath, args: ['-e', ''] },
    });

    await runner.run(runningTask(undefined), { cleanedRequestParams: {}, ctx: {} });

    expect(update).toHaveBeenCalledWith(
      'task-cancel',
      'session-cancel',
      expect.objectContaining({
        executor: expect.objectContaining({ host: 'cli', pid: expect.any(Number), hostname: getHostname() }),
      }),
    );
  });

  it('spawns the worker as owned by this process, so an orphaned worker can be reaped', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cli-task-runner-'));
    const seen = join(directory, 'seen.json');
    const script = `require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv.slice(1), owner: process.env.FRONTMCP_OWNER, taskId: process.env.FRONTMCP_RUN_TASK_ID }))`;
    const runner = new CliTaskRunner({
      store: { update: jest.fn(async () => null) } as never,
      command: { exe: process.execPath, args: ['-e', script] },
    });
    try {
      await runner.run(runningTask(undefined), { cleanedRequestParams: {}, ctx: {} });
      const deadline = Date.now() + 10_000;
      let written: string | undefined;
      while (!written && Date.now() < deadline) {
        try {
          written = readFileSync(seen, 'utf8');
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }

      expect(TASK_WORKER_MARKER).toBe('frontmcp-task');
      expect(JSON.parse(written ?? '{}')).toEqual({
        argv: [RUN_TASK_SUBCOMMAND, 'task-cancel', `--frontmcp-owner=frontmcp-task:${process.pid}`],
        owner: `frontmcp-task:${process.pid}`,
        taskId: 'task-cancel',
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

async function until(happened: () => boolean): Promise<void> {
  for (let waited = 0; waited < 20_000 && !happened(); waited += 20) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('CliTaskRunner.run when the store does not record the worker', () => {
  it('goes on with the task, and ends it once that worker ended without an outcome', async () => {
    const working = { ...runningTask(undefined), status: 'working' as const };
    const update = jest.fn(async () => undefined).mockRejectedValueOnce(new Error('store down') as never);
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const runner = new CliTaskRunner({
      store: { get: jest.fn(async () => working), update } as never,
      command: { exe: process.execPath, args: ['-e', ''] },
      logger: logger as never,
    });

    await expect(runner.run(working, { cleanedRequestParams: {}, ctx: {} })).resolves.toBeUndefined();
    await until(() => update.mock.calls.length > 1);

    expect(update.mock.calls).toEqual([
      [working.taskId, working.sessionId, { executor: expect.anything() }],
      [working.taskId, working.sessionId, expect.objectContaining({ status: 'failed' }), { ifStatus: ['working'] }],
    ]);
    expect(logger.warn).toHaveBeenCalledWith('[CliTaskRunner] failed to record the worker', expect.anything());
  }, 30_000);

  it.each([
    ['leaves a task alone that waits for input', 'input_required' as const, 'input_required', false],
    [
      'leaves a task alone that waits for input, also when it cannot read it',
      'input_required' as const,
      'input_required',
      true,
    ],
    ['ends a task that runs, also when it cannot read it', 'working' as const, 'failed', true],
  ])(
    '%s once that worker ended',
    async (_, leftAs, status, readFails) => {
      const storage = createMemoryStorage({ prefix: 'mcp:task:' });
      await storage.connect();
      const store = new StorageTaskStore(storage);
      const working = { ...runningTask(undefined), status: 'working' as const };
      await store.create(working);
      const write = store.update.bind(store);
      // The worker leaves the task as `leftAs`, and the store takes no record of the worker
      const update = jest.spyOn(store, 'update').mockImplementationOnce(async (taskId, sessionId) => {
        await write(taskId, sessionId, { status: leftAs });
        throw new Error('store down');
      });
      if (readFails) jest.spyOn(store, 'get').mockRejectedValueOnce(new Error('store down'));
      const runner = new CliTaskRunner({ store, command: { exe: process.execPath, args: ['-e', ''] } });

      await runner.run(working, { cleanedRequestParams: {}, ctx: {} });
      await until(() => update.mock.calls.length > 1);
      await update.mock.results[1]?.value;

      await expect(store.get(working.taskId, working.sessionId)).resolves.toMatchObject({ status });
      await store.destroy();
      await storage.disconnect();
    },
    30_000,
  );
});

describe('CliTaskRunner.run on a server with limits', () => {
  const context = { cleanedRequestParams: {}, ctx: {} };
  const working = { ...runningTask(undefined), status: 'working' as const };
  const store = { get: jest.fn(async () => working), update: jest.fn(async () => null) };

  const slot = () => {
    const release = jest.fn(async () => undefined);
    return { release, takeLimits: jest.fn(async () => ({ ticket: 'slot', release })) };
  };

  it('answers while the run waits for its slot', async () => {
    const takeLimits = jest.fn(() => new Promise<undefined>(() => undefined));
    const runner = new CliTaskRunner({ store: store as never, takeLimits });

    await expect(runner.run(working, context)).resolves.toBeUndefined();

    expect(takeLimits).toHaveBeenCalledWith(working, context);
  });

  it.each([
    ['ended', { exe: process.execPath, args: ['-e', ''] }],
    ['could not start', { exe: join(tmpdir(), 'no-such-worker') }],
  ])(
    'gives the slot back once the worker %s',
    async (_, command) => {
      const { release, takeLimits } = slot();
      const runner = new CliTaskRunner({ store: store as never, command, takeLimits });

      await runner.run(working, context);
      await until(() => release.mock.calls.length > 0);

      expect(release).toHaveBeenCalledTimes(1);
    },
    30_000,
  );

  it('ends a task whose worker the store took no record of once that worker ended', async () => {
    const { release, takeLimits } = slot();
    const update = jest.fn(async () => undefined).mockRejectedValueOnce(new Error('store down') as never);
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const runner = new CliTaskRunner({
      store: { ...store, update } as never,
      command: { exe: process.execPath, args: ['-e', ''] },
      logger: logger as never,
      takeLimits,
    });

    await runner.run(working, context);
    await until(() => release.mock.calls.length > 0 && update.mock.calls.length > 1);

    expect(update.mock.calls).toEqual([
      [working.taskId, working.sessionId, { executor: expect.anything() }],
      [working.taskId, working.sessionId, expect.objectContaining({ status: 'failed' }), { ifStatus: ['working'] }],
    ]);
    expect(logger.warn).toHaveBeenCalledWith('[CliTaskRunner] failed to record the worker', expect.anything());
  }, 30_000);

  it('leaves a task alone that went on with the input since when a worker without a record ended', async () => {
    const { release, takeLimits } = slot();
    const update = jest.fn(async () => undefined).mockRejectedValueOnce(new Error('store down') as never);
    // The runner reads the task as it is before the spawn, then as another worker runs it with the input
    const get = jest
      .fn(async (): Promise<TaskRecord> => ({ ...working, askedInputs: ['region'] }))
      .mockResolvedValueOnce(working);
    const runner = new CliTaskRunner({
      store: { get, update } as never,
      command: { exe: process.execPath, args: ['-e', ''] },
      takeLimits,
    });

    await runner.run(working, context);
    await until(() => release.mock.calls.length > 0 && get.mock.calls.length > 1);
    await new Promise((resolve) => setImmediate(resolve));

    expect(get).toHaveBeenCalledTimes(2);
    expect(update.mock.calls).toEqual([[working.taskId, working.sessionId, { executor: expect.anything() }]]);
  }, 30_000);

  it('gives the slot back and starts no worker for a task that was cancelled while it waited', async () => {
    const { release, takeLimits } = slot();
    const logger = { info: jest.fn(), error: jest.fn() };
    const runner = new CliTaskRunner({
      store: { ...store, get: jest.fn(async () => runningTask(undefined)) } as never,
      command: { exe: process.execPath, args: ['-e', ''] },
      logger: logger as never,
      takeLimits,
    });

    await runner.run(working, context);
    await until(() => release.mock.calls.length > 0);

    expect(release).toHaveBeenCalledTimes(1);
    expect(logger.info).not.toHaveBeenCalled();
  }, 30_000);
});
