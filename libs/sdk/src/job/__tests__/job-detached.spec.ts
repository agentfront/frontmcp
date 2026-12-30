/**
 * Detached job runs (proposal 2.2 b): a run that lives in a process of its own, keeps its state in the job
 * store, survives the server that started it, and is read, cancelled and reconciled by any server on that store.
 * The runner's entry runs in this process here, as the second instance a spawned runner would boot.
 */
import 'reflect-metadata';

import { spawn, spawnSync } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { z } from '@frontmcp/lazy-zod';
import { resetRuntimeContext } from '@frontmcp/utils';

import { rejectOnToolError } from '../../__test-utils__/helpers/direct-call.helpers';
import { completionEventsOf } from '../../channel/sources/completion-events';
import { type JobCompletionEvent } from '../../channel/sources/job-completion.source';
import {
  App,
  Channel,
  ChannelContext,
  Job,
  JobContext,
  LogLevel,
  type ChannelNotification,
  type JobPermission,
} from '../../common';
import { type DirectAuthContext, type DirectMcpServer } from '../../direct/direct.types';
import { JobRunnerBusyError, JobRunnerUnavailableError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { detachedRunLimitsOf, JobExecutionManager, type DetachedRunLimits } from '../execution/job-execution.manager';
import { runDetachedJob } from '../runner/detached-job.worker';
import { spawnDetachedRunner, type DetachedRunnerProcess } from '../runner/job-runner';
import { createJobStateStore } from '../store/job-state-store.factory';
import { type JobRunRecord, type JobStateStore } from '../store/job-state.interface';
import { StorageJobStateStore } from '../store/storage-job-state.store';

// A runner of this file's servers would run jest again: every spawn is a stand-in
jest.mock('../runner/job-runner', () => ({
  ...jest.requireActual('../runner/job-runner'),
  spawnDetachedRunner: jest.fn(() => ({ pid: process.pid, once: () => undefined })),
}));

const events: string[] = [];
let openGate: () => void = () => undefined;
let gate: Promise<void> = Promise.resolve();

function closeGate(): void {
  gate = new Promise((resolve) => {
    openGate = resolve;
  });
}

const OPEN: JobPermission[] = [{ action: 'read' }, { action: 'delete' }];

@Job({
  name: 'count_job',
  inputSchema: { to: z.number() },
  outputSchema: { counted: z.number() },
  runner: 'detached',
  timeout: 0,
  permissions: OPEN,
})
class CountJob extends JobContext {
  async execute({ to }: { to: number }) {
    for (let step = 1; step <= to; step++) await this.progress(step, to, `step ${step}`);
    await gate;
    return { counted: to };
  }
}

@Job({
  name: 'wait_job',
  inputSchema: { tag: z.string() },
  outputSchema: {},
  runner: 'detached',
  timeout: 0,
  permissions: OPEN,
  cleanup: (job, reason) => {
    events.push(`${(job.input as { tag: string }).tag}:cleanup:${reason}`);
  },
})
class WaitJob extends JobContext {
  async execute({ tag }: { tag: string }): Promise<Record<string, never>> {
    events.push(`${tag}:started`);
    await new Promise((resolve) => this.signal?.addEventListener('abort', resolve, { once: true }));
    return {};
  }
}

@App({ id: 'detached', name: 'Detached', jobs: [CountJob, WaitJob] })
class DetachedApp {}

const connections: string[] = [];

@Channel({ name: 'inbox', source: { type: 'service', service: 'inbox' } })
class InboxChannel extends ChannelContext {
  override async onConnect(): Promise<void> {
    connections.push(`connect:${process.pid}`);
  }

  async onEvent(payload: unknown): Promise<ChannelNotification> {
    return { content: String(payload) };
  }
}

@App({ id: 'inbox', name: 'Inbox', channels: [InboxChannel] })
class InboxApp {}

const alice: DirectAuthContext = { sessionId: 'alice-session', user: { sub: 'alice' } };
const bob: DirectAuthContext = { sessionId: 'bob-session', user: { sub: 'bob' } };

/** Well before the lease a starting runner holds in the store is over. */
const NOTICED_WITHIN_MS = 15_000;

let dir: string;
let dbPath: string;
const workers: Promise<number>[] = [];
const servers: DirectMcpServer[] = [];

function config() {
  return {
    info: { name: 'detached-jobs', version: '1.0.0' },
    apps: [DetachedApp],
    logging: { level: LogLevel.Off },
    sqlite: { path: dbPath },
  };
}

async function open(): Promise<DirectMcpServer> {
  const server = await FrontMcpInstance.createDirect(config());
  servers.push(server);
  return server;
}

function scopeOf(server: DirectMcpServer): Scope {
  return (server as unknown as { scope: Scope }).scope;
}

function managerOf(server: DirectMcpServer): JobExecutionManager {
  const manager = (scopeOf(server) as unknown as { _jobExecutionManager?: JobExecutionManager })._jobExecutionManager;
  if (!manager) throw new Error('jobs are not enabled');
  return manager;
}

function storeOf(server: DirectMcpServer): JobStateStore {
  const store = (scopeOf(server) as unknown as { _jobStateStore?: JobStateStore })._jobStateStore;
  if (!store) throw new Error('jobs are not enabled');
  return store;
}

function jobOf(server: DirectMcpServer, name: string) {
  const job = scopeOf(server).jobs?.findByName(name);
  if (!job) throw new Error(`${name} is not registered`);
  return job;
}

/** A manager on the server's scope whose detached runs start the runner's entry in this process. */
function starterOn(server: DirectMcpServer): JobExecutionManager {
  const scope = scopeOf(server);
  return new JobExecutionManager(storeOf(server), scope.logger, undefined, scope, {
    findJob: (name) => scope.jobs?.findByName(name),
    spawnDetached: (runId) => {
      workers.push(runDetachedJob(config(), runId));
      return { pid: process.pid, once: () => undefined };
    },
  });
}

async function startDetached(server: DirectMcpServer, name: string, input: Record<string, unknown>) {
  const starter = starterOn(server);
  const handle = await starter.executeJob(jobOf(server, name), input, {
    sessionId: 'alice-session',
    authInfo: { sessionId: 'alice-session', user: { sub: 'alice' } },
  });
  return { starter, handle };
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function stateOf(server: DirectMcpServer, runId: string): Promise<JobRunRecord | null> {
  return storeOf(server).getRun(runId);
}

function deadPid(): number {
  const exited = spawnSync(process.execPath, ['-e', '']);
  return exited.pid;
}

function orphan(runId: string, scopeId: string, overrides: Partial<JobRunRecord> = {}): JobRunRecord {
  return {
    runId,
    jobId: 'wait_job',
    jobName: 'wait_job',
    sessionId: 'alice-session',
    ownerSub: 'alice',
    state: 'running',
    input: { tag: runId },
    startedAt: Date.now(),
    attempt: 1,
    maxAttempts: 1,
    logs: [],
    background: true,
    scopeId,
    runner: { kind: 'detached', id: `runner-${runId}`, pid: deadPid(), hostname: os.hostname() },
    ...overrides,
  };
}

beforeEach(() => {
  events.length = 0;
  gate = Promise.resolve();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-detached-jobs-'));
  dbPath = path.join(dir, 'jobs.sqlite');
});

afterEach(async () => {
  openGate();
  await Promise.allSettled(workers.splice(0));
  for (const server of servers.splice(0)) await server.dispose().catch(() => undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a detached run', () => {
  it('answers at once, runs in its runner and lands its result in the store after the starting server is gone', async () => {
    closeGate();
    const first = await open();
    const { starter, handle } = await startDetached(first, 'count_job', { to: 3 });

    expect(handle).toEqual({ runId: expect.any(String), state: 'pending' });
    await waitFor(async () => (await stateOf(first, handle.runId))?.progress?.progress === 3, 'the progress to land');
    expect(await stateOf(first, handle.runId)).toEqual(
      expect.objectContaining({
        state: 'running',
        progress: { progress: 3, total: 3, message: 'step 3' },
        runner: { kind: 'detached', id: expect.any(String), pid: process.pid, hostname: os.hostname() },
      }),
    );

    await starter.dispose();
    await first.dispose();
    openGate();
    expect(await workers[0]).toBe(0);

    const second = await open();
    const status = await second.callTool('get_job_status', { runId: handle.runId }, { authContext: alice });
    expect(status.structuredContent).toEqual(expect.objectContaining({ state: 'completed', result: { counted: 3 } }));
  });

  it('is read and cancelled by a new server instance; its runner sees the cancel and runs the cleanup', async () => {
    const first = await open();
    const { starter, handle } = await startDetached(first, 'wait_job', { tag: 'c1' });
    await waitFor(() => events.includes('c1:started'), 'the job to start');
    await starter.dispose();
    await first.dispose();

    const second = await open();
    const completions: JobCompletionEvent[] = [];
    completionEventsOf(scopeOf(second)).jobs.subscribe((event) => completions.push(event));
    const read = await second.readResource(`job://runs/${handle.runId}`, { authContext: bob });
    expect(JSON.parse(String((read.contents[0] as { text: string }).text))).toEqual(
      expect.objectContaining({ runId: handle.runId, state: 'running' }),
    );

    const cancelled = await second.callTool('cancel_job', { runId: handle.runId }, { authContext: bob });

    expect(cancelled.structuredContent).toEqual({ runId: handle.runId, state: 'cancelled' });
    await waitFor(() => events.includes('c1:cleanup:cancel'), 'the runner to run the cleanup');
    expect(await workers[0]).toBe(0);
    expect((await stateOf(second, handle.runId))?.state).toBe('cancelled');
    await waitFor(() => completions.some((event) => event.status === 'cancelled'), 'the watching server to publish');
  });

  it('writes the progress it reports at most every 500 ms, then its last progress with its outcome', async () => {
    const updates = jest.spyOn(StorageJobStateStore.prototype, 'updateRun');
    try {
      const server = await open();
      const { handle } = await startDetached(server, 'count_job', { to: 200 });
      expect(await workers[0]).toBe(0);

      const progressWrites = updates.mock.calls.filter(([runId, update]) => runId === handle.runId && update.progress);
      expect(progressWrites.length).toBeLessThanOrEqual(2);
      expect(await stateOf(server, handle.runId)).toEqual(
        expect.objectContaining({ state: 'completed', progress: { progress: 200, total: 200, message: 'step 200' } }),
      );
    } finally {
      updates.mockRestore();
    }
  });

  it('keeps the outcome another process wrote: its attempt ending later does not overwrite it', async () => {
    closeGate();
    const server = await open();
    const { handle } = await startDetached(server, 'count_job', { to: 1 });
    await waitFor(async () => (await stateOf(server, handle.runId))?.state === 'running', 'the run to start');

    await storeOf(server).updateRun(handle.runId, { state: 'interrupted', completedAt: Date.now() });
    openGate();

    expect(await workers[0]).toBe(0);
    expect((await stateOf(server, handle.runId))?.state).toBe('interrupted');
  });

  it('fails with JOB_RUNNER_BOOT_FAILED, once, when its process cannot start, and logs why', async () => {
    const server = await open();
    const scope = scopeOf(server);
    const logged = jest.spyOn(scope.logger, 'error');
    const notify = jest.fn(async (_data: Record<string, unknown>) => undefined);
    const failing = new EventEmitter();
    const starter = new JobExecutionManager(storeOf(server), scope.logger, notify, scope, {
      findJob: (name) => scope.jobs?.findByName(name),
      spawnDetached: () => {
        setImmediate(() => failing.emit('error', new Error('spawn node ENOENT')));
        return failing;
      },
    });
    const handle = await starter.executeJob(jobOf(server, 'count_job'), { to: 1 }, {});

    await waitFor(async () => (await stateOf(server, handle.runId))?.state === 'failed', 'the run to fail');
    expect((await stateOf(server, handle.runId))?.error).toEqual(
      expect.objectContaining({
        name: 'JobRunnerBootError',
        message: `The detached runner of run "${handle.runId}" did not start`,
      }),
    );
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('spawn node ENOENT'));
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect((await stateOf(server, handle.runId))?.error?.message).not.toContain('ENOENT');
    expect(notify.mock.calls.filter(([data]) => data['state'] === 'failed')).toHaveLength(1);
    await starter.dispose();
  });

  it('is refused by an in-process server, which has no entry a runner can run again', async () => {
    const server = await open();

    const refusal = rejectOnToolError(
      server.callTool('execute_job', { name: 'count_job', input: { to: 1 } }, { authContext: alice }),
    );

    await expect(refusal).rejects.toMatchObject({ code: 'JOB_RUNNER_UNAVAILABLE' });
    await expect(refusal).rejects.toHaveProperty('remedy.say', expect.stringMatching(/entry/));
  });

  // The first CLI-mode server of a test run imports the CLI-only modules, which takes seconds under coverage
  it('is refused by a CLI-mode server, whose command (`<bin> job run`) a runner would only run again', async () => {
    const cli = await FrontMcpInstance.createForCli(config());
    try {
      const scope = cli.getPrimaryScope() as Scope;
      const manager = (scope as unknown as { _jobExecutionManager?: JobExecutionManager })._jobExecutionManager;
      const job = scope.jobs?.findByName('count_job');
      if (!manager || !job) throw new Error('jobs are not enabled');
      jest.mocked(spawnDetachedRunner).mockClear();

      await expect(manager.executeJob(job, { to: 1 }, {})).rejects.toBeInstanceOf(JobRunnerUnavailableError);
      expect(spawnDetachedRunner).not.toHaveBeenCalled();
    } finally {
      await cli.shutdown();
    }
  }, 30_000);

  it('stops within its cancel poll when another process ended its run, such as a runner taken for gone', async () => {
    const server = await open();
    const { handle } = await startDetached(server, 'wait_job', { tag: 'z1' });
    await waitFor(() => events.includes('z1:started'), 'the job to start');

    await storeOf(server).updateRun(handle.runId, { state: 'interrupted', completedAt: Date.now() });
    const stopped = await Promise.race([
      workers[0].then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3_000)),
    ]);
    if (!stopped) await storeOf(server).requestCancel?.(handle.runId);

    expect(stopped).toBe(true);
    expect((await stateOf(server, handle.runId))?.state).toBe('interrupted');
  });
});

describe('a detached job at boot', () => {
  afterEach(() => {
    delete process.env['FRONTMCP_DEPLOYMENT_MODE'];
    resetRuntimeContext();
  });

  it('fails the start of a serverless deployment, with a remedy, and closes the job store it opened', async () => {
    process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'serverless';
    resetRuntimeContext();
    const dispose = jest.spyOn(StorageJobStateStore.prototype, 'dispose');
    try {
      const start = FrontMcpInstance.createDirect(config());

      await expect(start).rejects.toBeInstanceOf(JobRunnerUnavailableError);
      await expect(start).rejects.toHaveProperty('code', 'JOB_RUNNER_UNAVAILABLE');
      expect(dispose).toHaveBeenCalled();
    } finally {
      dispose.mockRestore();
    }
  });
});

describe('the detached runner entry', () => {
  it('writes a typed failure to the store when it cannot boot, and prints why', async () => {
    const server = await open();
    const record = orphan('boot-1', scopeOf(server).id, { state: 'pending' });
    await storeOf(server).createRun(record);
    const printed = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const code = await runDetachedJob(config(), 'boot-1', async () => {
      throw new Error('the database is down');
    });

    expect(code).toBe(1);
    expect(await stateOf(server, 'boot-1')).toEqual(
      expect.objectContaining({
        state: 'failed',
        error: { name: 'JobRunnerBootError', message: 'The detached runner of run "boot-1" did not start' },
      }),
    );
    expect(printed).toHaveBeenCalledWith(expect.stringContaining('the database is down'));
    printed.mockRestore();
  });

  it('leaves an unknown or finished run alone', async () => {
    const server = await open();
    await storeOf(server).createRun(orphan('done-1', scopeOf(server).id, { state: 'completed' }));

    expect(await runDetachedJob(config(), 'no-such-run')).toBe(0);
    expect(await runDetachedJob(config(), 'done-1')).toBe(0);
    expect((await stateOf(server, 'done-1'))?.state).toBe('completed');
  });

  it('runs its run instead of serving when the entry calls runUnixSocket(), as a daemon does', async () => {
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const socketPath = path.join(dir, 'daemon.sock');
    process.env['FRONTMCP_RUN_JOB_ID'] = 'no-such-run';
    let handle: { close: () => Promise<void> } | undefined;
    try {
      handle = await FrontMcpInstance.runUnixSocket({ ...config(), socketPath });

      await waitFor(() => exit.mock.calls.length > 0, 'the runner to exit', 3_000);
      expect(exit).toHaveBeenCalledWith(0);
      expect(fs.existsSync(socketPath)).toBe(false);
    } finally {
      delete process.env['FRONTMCP_RUN_JOB_ID'];
      await handle?.close();
      exit.mockRestore();
    }
  });

  it('takes FRONTMCP_RUN_JOB_ID out of its environment, so no process its job starts boots as a runner', async () => {
    process.env['FRONTMCP_RUN_JOB_ID'] = 'no-such-run';
    try {
      expect(await runDetachedJob(config(), 'no-such-run')).toBe(0);
      expect(process.env['FRONTMCP_RUN_JOB_ID']).toBeUndefined();
    } finally {
      delete process.env['FRONTMCP_RUN_JOB_ID'];
    }
  });

  it('connects no service channel: the server it was started by already listens', async () => {
    connections.length = 0;
    const { store } = await createJobStateStore({ sqlite: { path: dbPath } });
    const run = { state: 'pending' as const, jobName: 'count_job', input: { to: 1 }, scopeId: undefined };
    await store.createRun(orphan('quiet-1', '', run));
    await store.dispose();

    const code = await runDetachedJob(
      { ...config(), apps: [DetachedApp, InboxApp], channels: { enabled: true } },
      'quiet-1',
    );

    expect(code).toBe(0);
    expect(connections).toEqual([]);
  });

  it('fails a run whose job the server no longer has', async () => {
    const server = await open();
    await storeOf(server).createRun(orphan('gone-1', scopeOf(server).id, { state: 'pending', jobName: 'gone_job' }));

    expect(await runDetachedJob(config(), 'gone-1')).toBe(0);
    expect(await stateOf(server, 'gone-1')).toEqual(
      expect.objectContaining({
        state: 'failed',
        error: expect.objectContaining({
          name: 'JobRunnerBootError',
          message: 'The detached runner of run "gone-1" did not start',
        }),
      }),
    );
  });
});

describe('detached run limits', () => {
  const starters: JobExecutionManager[] = [];

  /** A manager with these limits whose runner processes are counted, never started. */
  function starterWith(server: DirectMcpServer, limits: DetachedRunLimits, started: string[]): JobExecutionManager {
    const scope = scopeOf(server);
    const starter = new JobExecutionManager(storeOf(server), scope.logger, undefined, scope, {
      findJob: (name) => scope.jobs?.findByName(name),
      detachedLimits: limits,
      spawnDetached: (runId) => {
        started.push(runId);
        return { pid: process.pid, once: () => undefined };
      },
    });
    starters.push(starter);
    return starter;
  }

  function authOf(sub: string) {
    return { authInfo: { user: { sub } }, sessionId: `${sub}-session` };
  }

  afterEach(async () => {
    for (const starter of starters.splice(0)) await starter.dispose();
  });

  it('defaults to twice the CPUs, at least 4, and 4 per caller; machine-wide admission caps it at its concurrency', () => {
    expect(detachedRunLimitsOf().maxRuns).toBeGreaterThanOrEqual(4);
    expect(detachedRunLimitsOf().maxRunsPerCaller).toBe(4);
    expect(detachedRunLimitsOf({ maxRuns: 8, maxRunsPerCaller: 2 })).toEqual({ maxRuns: 8, maxRunsPerCaller: 2 });
    expect(detachedRunLimitsOf({ maxRuns: 8 }, { concurrency: 2, scope: 'machine' }).maxRuns).toBe(2);
    expect(detachedRunLimitsOf({ maxRuns: 8 }, { concurrency: 2, scope: 'process' }).maxRuns).toBe(8);
  });

  it('starts at most maxRuns at once, and refuses the next call with JOB_RUNNER_BUSY before anything of it exists', async () => {
    const server = await open();
    const started: string[] = [];
    const starter = starterWith(server, { maxRuns: 2, maxRunsPerCaller: 10 }, started);
    const job = jobOf(server, 'count_job');

    await starter.executeJob(job, { to: 1 }, authOf('alice'));
    await starter.executeJob(job, { to: 1 }, authOf('bob'));
    const refused = starter.executeJob(job, { to: 1 }, authOf('carol'));

    await expect(refused).rejects.toBeInstanceOf(JobRunnerBusyError);
    await expect(refused).rejects.toMatchObject({ code: 'JOB_RUNNER_BUSY', statusCode: 429 });
    expect(started).toHaveLength(2);
    expect((await storeOf(server).listRuns()).map((run) => run.runId).sort()).toEqual([...started].sort());
  });

  it('lets one caller hold maxRunsPerCaller of them, and leaves another caller its own', async () => {
    const server = await open();
    const started: string[] = [];
    const starter = starterWith(server, { maxRuns: 10, maxRunsPerCaller: 1 }, started);
    const job = jobOf(server, 'count_job');

    await starter.executeJob(job, { to: 1 }, authOf('alice'));

    await expect(starter.executeJob(job, { to: 1 }, authOf('alice'))).rejects.toMatchObject({
      code: 'JOB_RUNNER_BUSY',
    });
    await expect(starter.executeJob(job, { to: 1 }, authOf('bob'))).resolves.toMatchObject({ state: 'pending' });
    expect(started).toHaveLength(2);
  });

  it('counts the runs of one caller together, whether their issuer ends with a slash or not', async () => {
    const server = await open();
    const starter = starterWith(server, { maxRuns: 10, maxRunsPerCaller: 1 }, []);
    const job = jobOf(server, 'count_job');
    const signedInAt = (iss: string) => ({ ...authOf('alice'), authInfo: { user: { sub: 'alice', iss } } });

    await starter.executeJob(job, { to: 1 }, signedInAt('https://127.0.0.1:9443/'));

    await expect(starter.executeJob(job, { to: 1 }, signedInAt('https://127.0.0.1:9443'))).rejects.toMatchObject({
      code: 'JOB_RUNNER_BUSY',
    });
    await expect(starter.executeJob(job, { to: 1 }, signedInAt('https://127.0.0.1:9444'))).resolves.toMatchObject({
      state: 'pending',
    });
  });

  it('gives a run its place back once it ended', async () => {
    const server = await open();
    const started: string[] = [];
    const starter = starterWith(server, { maxRuns: 1, maxRunsPerCaller: 1 }, started);
    const job = jobOf(server, 'count_job');
    const first = await starter.executeJob(job, { to: 1 }, authOf('alice'));
    await expect(starter.executeJob(job, { to: 1 }, authOf('alice'))).rejects.toBeInstanceOf(JobRunnerBusyError);

    await storeOf(server).updateRun(first.runId, { state: 'completed', completedAt: Date.now() });

    await waitFor(
      () =>
        starter.executeJob(job, { to: 1 }, authOf('alice')).then(
          () => true,
          () => false,
        ),
      'the ended run to give its place back',
    );
    expect(started).toHaveLength(2);
  });

  it('refuses a call whose runner process cannot be started with JOB_RUNNER_BOOT_FAILED, and frees its place', async () => {
    const server = await open();
    const scope = scopeOf(server);
    const logged = jest.spyOn(scope.logger, 'error');
    const starter = new JobExecutionManager(storeOf(server), scope.logger, undefined, scope, {
      detachedLimits: { maxRuns: 1, maxRunsPerCaller: 1 },
      spawnDetached: () => {
        throw new Error('spawn /opt/node ENOENT');
      },
    });
    starters.push(starter);
    const job = jobOf(server, 'count_job');

    for (let call = 0; call < 2; call++) {
      const refused = starter.executeJob(job, { to: 1 }, authOf('alice'));
      await expect(refused).rejects.toMatchObject({ code: 'JOB_RUNNER_BOOT_FAILED' });
      await expect(refused).rejects.not.toThrow('ENOENT');
    }
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('spawn /opt/node ENOENT'));
  });
});

describe('a runner that this server started', () => {
  const opened: JobExecutionManager[] = [];

  function managerStarting(
    server: DirectMcpServer,
    runner: () => DetachedRunnerProcess,
    notify?: (data: Record<string, unknown>) => Promise<void>,
  ): JobExecutionManager {
    const scope = scopeOf(server);
    const manager = new JobExecutionManager(storeOf(server), scope.logger, notify, scope, {
      findJob: (name) => scope.jobs?.findByName(name),
      detachedLimits: { maxRuns: 1, maxRunsPerCaller: 1 },
      spawnDetached: runner,
    });
    opened.push(manager);
    return manager;
  }

  async function endOf(server: DirectMcpServer, runId: string): Promise<JobRunRecord | null> {
    await waitFor(async () => (await stateOf(server, runId))?.state === 'failed', 'the run to fail', NOTICED_WITHIN_MS);
    return stateOf(server, runId);
  }

  afterEach(async () => {
    for (const manager of opened.splice(0)) await manager.dispose();
  });

  it('is gone within seconds when its process ends as it starts, and its caller has the place again', async () => {
    const server = await open();
    const manager = managerStarting(server, () => ({ pid: deadPid(), once: () => undefined }));
    const job = jobOf(server, 'count_job');

    for (let call = 0; call < 2; call++) {
      const { runId } = await manager.executeJob(job, { to: 1 }, {});
      expect((await endOf(server, runId))?.error?.name).toBe('JobRunnerBootError');
    }
  });

  it('has the end of its run told when it wrote that end just before its process was looked for', async () => {
    const server = await open();
    const store = storeOf(server);
    const told: unknown[] = [];
    const notify = async (data: Record<string, unknown>) => void told.push(data['state']);
    const manager = managerStarting(server, () => ({ pid: deadPid(), once: () => undefined }), notify);
    const { runId } = await manager.executeJob(jobOf(server, 'count_job'), { to: 1 }, {});
    const read = store.getRun.bind(store);
    jest.spyOn(store, 'getRun').mockImplementationOnce(async (id) => {
      const unfinished = await read(id);
      await store.updateRun(id, { state: 'completed', completedAt: Date.now() });
      return unfinished;
    });

    await waitFor(() => told.length > 0, 'the end to be told');

    expect(told).toEqual(['completed']);
    expect((await stateOf(server, runId))?.state).toBe('completed');
  });

  it('is still known as its own once the server reconciled the store, unlike the runner of another process', async () => {
    const server = await open();
    const store = storeOf(server);
    const child = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });
    try {
      const manager = managerStarting(server, () => child);
      const { runId } = await manager.executeJob(jobOf(server, 'count_job'), { to: 1 }, {});
      await store.createRun(orphan('theirs', scopeOf(server).id));
      await store.touchRunner?.('runner-theirs', 60);
      await manager.reconcile();

      child.kill('SIGKILL');
      await endOf(server, runId);

      expect((await stateOf(server, 'theirs'))?.state).toBe('running');
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe('reconcile on boot', () => {
  it('interrupts a run whose runner died and runs its cleanup once, however many servers reconcile it', async () => {
    const first = await open();
    await storeOf(first).createRun(orphan('dead-1', scopeOf(first).id));

    const [second, third] = await Promise.all([open(), open()]);
    await Promise.all([managerOf(first).reconcile(), managerOf(second).reconcile(), managerOf(third).reconcile()]);
    await waitFor(() => events.includes('dead-1:cleanup:interrupt'), 'the cleanup');

    expect(events.filter((event) => event === 'dead-1:cleanup:interrupt')).toHaveLength(1);
    expect(await stateOf(first, 'dead-1')).toEqual(
      expect.objectContaining({
        state: 'interrupted',
        error: expect.objectContaining({
          name: 'JobInterruptedError',
          message: expect.stringMatching(/runner is gone/),
        }),
      }),
    );
  });

  it('goes on to the next run past the cleanup time of an orphan whose input validator never settles', async () => {
    const first = await open();
    const manager = managerOf(first);
    const scopeId = scopeOf(first).id;
    await storeOf(first).createRun(orphan('stuck-1', scopeId, { startedAt: Date.now() - 1_000 }));
    await storeOf(first).createRun(orphan('after-1', scopeId));
    const job = jobOf(first, 'wait_job');
    const parseInput = job.parseInput.bind(job);
    jest
      .spyOn(job, 'parseInput')
      .mockImplementation((input) =>
        (input as { tag?: string }).tag === 'stuck-1' ? new Promise<never>(() => undefined) : parseInput(input),
      );
    const warned = jest.spyOn((manager as unknown as { logger: { warn: () => void } }).logger, 'warn');

    await manager.reconcile();

    expect(events).toEqual(['after-1:cleanup:interrupt']);
    expect((await stateOf(first, 'stuck-1'))?.state).toBe('interrupted');
    expect(warned).toHaveBeenCalledWith(
      'The interrupt cleanup of run stuck-1 waits for its input, not validated within 3000 ms: it runs once the input is',
    );
  }, 15_000);

  it('runs the cleanup of an orphan whose input is validated after the cleanup time', async () => {
    const first = await open();
    const manager = managerOf(first);
    await storeOf(first).createRun(orphan('slow-1', scopeOf(first).id));
    const job = jobOf(first, 'wait_job');
    const parseInput = job.parseInput.bind(job);
    let validate: () => void = () => undefined;
    const validated = new Promise<void>((resolve) => {
      validate = resolve;
    });
    jest.spyOn(job, 'parseInput').mockImplementation(async (input) => {
      await validated;
      return parseInput(input);
    });

    await manager.reconcile();
    expect(events).toEqual([]);
    expect((await stateOf(first, 'slow-1'))?.state).toBe('interrupted');

    validate();
    await waitFor(() => events.includes('slow-1:cleanup:interrupt'), 'the cleanup');
    expect(events).toEqual(['slow-1:cleanup:interrupt']);
  }, 15_000);

  it('waits at shutdown for the cleanup of an orphan whose input is still being validated', async () => {
    const first = await open();
    const manager = managerOf(first);
    await storeOf(first).createRun(orphan('late-1', scopeOf(first).id));
    const job = jobOf(first, 'wait_job');
    const parseInput = job.parseInput.bind(job);
    jest.spyOn(job, 'parseInput').mockImplementation(async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 3_200));
      return parseInput(input);
    });

    await manager.reconcile();
    expect(events).toEqual([]);
    await manager.dispose(5_000);

    expect(events).toEqual(['late-1:cleanup:interrupt']);
  }, 15_000);

  it('logs at shutdown the orphan whose cleanup still waits for its input past the shutdown time', async () => {
    const first = await open();
    const manager = managerOf(first);
    await storeOf(first).createRun(orphan('stuck-2', scopeOf(first).id));
    const job = jobOf(first, 'wait_job');
    jest.spyOn(job, 'parseInput').mockImplementation(() => new Promise<never>(() => undefined));
    const warned = jest.spyOn((manager as unknown as { logger: { warn: () => void } }).logger, 'warn');

    await manager.reconcile();
    await manager.dispose(50);

    expect(warned).toHaveBeenCalledWith('The cleanup of orphaned run stuck-2 did not end before shutdown');
    expect(warned).not.toHaveBeenCalledWith(expect.stringContaining('The interrupted job runs did not end'));
  }, 15_000);

  it('fails, without a cleanup, a detached run whose runner never took it over', async () => {
    const first = await open();
    await storeOf(first).createRun(orphan('never-1', scopeOf(first).id, { state: 'pending' }));

    await managerOf(first).reconcile();

    expect(await stateOf(first, 'never-1')).toEqual(
      expect.objectContaining({ state: 'failed', error: expect.objectContaining({ name: 'JobRunnerBootError' }) }),
    );
    expect(events).toEqual([]);
  });

  it("judges another host's runner by its heartbeat, and watches a live detached run until it ends", async () => {
    const first = await open();
    const store = storeOf(first);
    const scopeId = scopeOf(first).id;
    const elsewhere = (id: string) => ({ kind: 'detached' as const, id, pid: 1, hostname: 'another-host' });
    await store.createRun(orphan('remote-gone', scopeId, { runner: elsewhere('lapsed') }));
    await store.createRun(orphan('remote-live', scopeId, { runner: elsewhere('beating') }));
    await store.touchRunner?.('beating', 60);

    const second = await open();
    const completions: JobCompletionEvent[] = [];
    completionEventsOf(scopeOf(second)).jobs.subscribe((event) => completions.push(event));
    await managerOf(second).reconcile();

    await waitFor(async () => (await stateOf(second, 'remote-gone'))?.state === 'interrupted', 'the lapsed run');
    expect((await stateOf(second, 'remote-live'))?.state).toBe('running');
    await store.updateRun('remote-live', { state: 'completed', result: {}, completedAt: Date.now() });
    await waitFor(
      () => completions.some((event) => event.status === 'success' && event.jobName === 'wait_job'),
      'the watching server to publish the outcome',
    );
  });

  it('keeps a runner on this host alive while its pid runs, though its heartbeat lapsed (a busy event loop)', async () => {
    const first = await open();
    const busy = { kind: 'detached' as const, id: 'no-heartbeat', pid: process.ppid, hostname: os.hostname() };
    await storeOf(first).createRun(orphan('busy-1', scopeOf(first).id, { runner: busy }));

    await managerOf(first).reconcile();

    expect((await stateOf(first, 'busy-1'))?.state).toBe('running');
    expect(events).toEqual([]);
  });

  it('judges an orphan by its record as it is when it ends it, not as the listing found it', async () => {
    const first = await open();
    const store = storeOf(first);
    const listed = orphan('moved-1', scopeOf(first).id, { state: 'pending' });
    await store.createRun({ ...listed, state: 'running' });
    jest.spyOn(store, 'listRuns').mockResolvedValueOnce([listed]);

    await managerOf(first).reconcile();

    expect(await stateOf(first, 'moved-1')).toEqual(
      expect.objectContaining({
        state: 'interrupted',
        error: expect.objectContaining({ name: 'JobInterruptedError' }),
      }),
    );
    expect(events).toEqual(['moved-1:cleanup:interrupt']);
  });

  it("ends a run whose runner had this server's pid before this server started, as after a container restart", async () => {
    const first = await open();
    const earlier = { kind: 'inline' as const, id: 'old-server', pid: process.pid, hostname: os.hostname() };
    const startedAt = Math.floor(performance.timeOrigin) - 60_000;
    await storeOf(first).createRun(orphan('reused-1', scopeOf(first).id, { runner: earlier, startedAt }));

    await managerOf(first).reconcile();

    expect((await stateOf(first, 'reused-1'))?.state).toBe('interrupted');
    expect(events).toEqual(['reused-1:cleanup:interrupt']);
  });

  it('settles the runs its own server started, and those stored without a server, not those of another server', async () => {
    const first = await open();
    const { handle } = await startDetached(first, 'count_job', { to: 1 });
    await workers[0];
    const started = await stateOf(first, handle.runId);
    expect(started).toMatchObject({ state: 'completed', serverName: 'detached-jobs', scopeId: scopeOf(first).id });

    const store = storeOf(first);
    const scopeId = scopeOf(first).id;
    await store.createRun(orphan('ours', scopeId, { serverName: started?.serverName }));
    await store.createRun(orphan('theirs', scopeId, { serverName: 'other-jobs' }));
    await store.createRun(
      orphan('owed-by-them', scopeId, {
        serverName: 'other-jobs',
        state: 'interrupted',
        cleanupPending: {
          runner: { kind: 'inline', id: 'their-runner', pid: deadPid(), hostname: os.hostname() },
          since: Date.now(),
        },
      }),
    );
    await store.createRun(orphan('from-before', scopeId));

    await managerOf(first).reconcile();

    expect((await stateOf(first, 'ours'))?.state).toBe('interrupted');
    expect((await stateOf(first, 'theirs'))?.state).toBe('running');
    expect((await stateOf(first, 'owed-by-them'))?.cleanupPending).toBeDefined();
    expect((await stateOf(first, 'from-before'))?.state).toBe('interrupted');
    expect([...events].sort()).toEqual(['from-before:cleanup:interrupt', 'ours:cleanup:interrupt']);
  });

  it('leaves the runs of a live server that has this host name and process id, or a process id unknown here', async () => {
    const first = await open();
    const store = storeOf(first);
    const scopeId = scopeOf(first).id;
    const twin = { kind: 'inline' as const, id: 'twin', pid: process.pid, hostname: os.hostname() };
    const startedAt = Math.floor(performance.timeOrigin) - 60_000;
    await store.createRun(orphan('twin-1', scopeId, { runner: twin, startedAt }));
    await store.createRun(orphan('twin-2', scopeId, { runner: { ...twin, pid: deadPid() } }));
    await store.touchRunner?.('twin', 60);

    await managerOf(first).reconcile();

    expect((await stateOf(first, 'twin-1'))?.state).toBe('running');
    expect((await stateOf(first, 'twin-2'))?.state).toBe('running');
    expect(events).toEqual([]);
  });

  it('ends a run whose runner is gone for whoever reads it, on a server that is up already', async () => {
    const server = await open();
    await storeOf(server).createRun(orphan('read-1', scopeOf(server).id));
    // It stopped on another machine that has this host name and process id
    const twin = { kind: 'inline' as const, id: 'twin', pid: process.pid, hostname: os.hostname() };
    await storeOf(server).createRun(orphan('listed-1', scopeOf(server).id, { runner: twin }));

    expect(await managerOf(server).getStatus('read-1')).toMatchObject({
      state: 'interrupted',
      error: { message: 'Run "read-1" was interrupted: its runner is gone' },
    });
    expect((await managerOf(server).listRuns()).find(({ runId }) => runId === 'listed-1')?.state).toBe('interrupted');
    expect([...events].sort()).toEqual(['listed-1:cleanup:interrupt', 'read-1:cleanup:interrupt']);
  });

  it('leaves the inline runs of a live server and the runs of an older release alone', async () => {
    const first = await open();
    const store = storeOf(first);
    const scopeId = scopeOf(first).id;
    await store.createRun(
      orphan('inline-live', scopeId, {
        runner: { kind: 'inline', id: 'server-2', pid: process.pid, hostname: os.hostname() },
      }),
    );
    await store.touchRunner?.('server-2', 60);
    await store.createRun(orphan('legacy', scopeId, { runner: undefined }));

    await managerOf(first).reconcile();

    expect((await stateOf(first, 'inline-live'))?.state).toBe('running');
    expect((await stateOf(first, 'legacy'))?.state).toBe('running');
    expect(events).toEqual([]);
  });
});
