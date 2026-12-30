/**
 * Runs whose isolate stopped, on the D1 database or Durable Object the isolates of a Worker share: whoever reads such a
 * run, or starts another one, ends it as `interrupted` and runs the cleanup its job owes, once.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { setWorkerBindings, type NamespacedStorage } from '@frontmcp/utils';

import { createTestWorkerBindings } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import { ServerClock } from '../../clock/server-clock';
import { App, Job, JobContext, LogLevel, Workflow } from '../../common';
import { ServerRequestTokens } from '../../common/tokens';
import { FrontMcpContextStorage } from '../../context/frontmcp-context-storage';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { JobExecutionManager } from '../execution/job-execution.manager';
import { RUNNER_HEARTBEAT_TTL_SECONDS } from '../runner/run-flusher';
import { createJobStateStore } from '../store/job-state-store.factory';
import { type JobRunRecord, type JobStateStore, type WorkflowRunRecord } from '../store/job-state.interface';
import { type WorkerJobStateStore } from '../store/worker-job-state.store';

const cleanups: string[] = [];
let cleaning: (job: JobContext) => Promise<void> = async () => undefined;
let hold: () => Promise<void> = async () => undefined;

@Job({
  name: 'transcode',
  inputSchema: { video: z.string() },
  outputSchema: {},
  cleanup: async (job, reason) => {
    cleanups.push(`${(job.input as { video: string }).video}:${reason}`);
    await cleaning(job as JobContext);
  },
})
class TranscodeJob extends JobContext {
  async execute(_input: { video: string }) {
    await hold();
    return {};
  }
}

@Workflow({ name: 'publish', steps: [{ id: 'transcode', jobName: 'transcode', input: { video: 'step' } }] })
class PublishWorkflow {}

@App({ id: 'studio', name: 'Studio', jobs: [TranscodeJob], workflows: [PublishWorkflow] })
class StudioApp {}

const abandoned = (runId: string, overrides: Partial<JobRunRecord> = {}): JobRunRecord => ({
  runId,
  jobId: 'transcode',
  jobName: 'transcode',
  state: 'running',
  input: { video: runId },
  startedAt: Date.now(),
  attempt: 1,
  maxAttempts: 1,
  logs: ['half way'],
  background: false,
  runner: { kind: 'inline', id: `stopped-${runId}`, pid: 200 },
  ...overrides,
});

describe.each(['cloudflare-d1', 'cloudflare-durable-object'] as const)('a run whose isolate stopped, on %s', (type) => {
  let server: DirectMcpServer;
  let store: JobStateStore;
  const managers: JobExecutionManager[] = [];
  const scopeOf = () => (server as unknown as { scope: Scope }).scope;

  function isolate(): JobExecutionManager {
    const scope = scopeOf();
    const manager = new JobExecutionManager(store, scope.logger, undefined, undefined, {
      findJob: (name) => scope.jobs?.findByName(name),
      inWorkerIsolates: true,
      cancelPollMs: 10,
    });
    managers.push(manager);
    return manager;
  }

  async function transcode(manager: JobExecutionManager, video: string) {
    const job = scopeOf().jobs?.findByName('transcode');
    if (!job) throw new Error('the server has no transcode job');
    return manager.executeJob(job, { video }, {});
  }

  /** What `work` answers in an HTTP request of a Worker, and what the platform keeps going after that. */
  async function inRequest<T>(work: () => Promise<T>) {
    const after: Promise<unknown>[] = [];
    const platform = { waitUntil: (kept: Promise<unknown>) => void after.push(kept) };
    const request = { headers: {}, [ServerRequestTokens.webCtx]: platform };
    const contexts = scopeOf().providers.get(FrontMcpContextStorage);
    return { answer: await contexts.runForHttpRequest(request, 'studio', work), after };
  }

  const afterMs = (ms: number) => jest.spyOn(Date, 'now').mockReturnValue(Date.now() + ms);

  beforeEach(async () => {
    cleanups.length = 0;
    cleaning = async () => undefined;
    hold = async () => undefined;
    setWorkerBindings(createTestWorkerBindings());
    store = (await createJobStateStore({ type })).store;
    server = await FrontMcpInstance.createDirect({
      info: { name: 'studio', version: '1.0.0' },
      apps: [StudioApp],
      logging: { level: LogLevel.Off },
      jobs: { enabled: true },
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const manager of managers.splice(0)) await manager.dispose();
    await store.dispose();
    await server.dispose();
    setWorkerBindings({});
  });

  it('ends as interrupted for whoever reads it, with one cleanup however many read it at once', async () => {
    await store.createRun(abandoned('r1'));
    const isolates = [isolate(), isolate(), isolate()];

    await Promise.all(isolates.flatMap((manager) => [manager.getStatus('r1'), manager.getStatus('r1')]));

    expect(await isolates[0].getStatus('r1')).toMatchObject({
      state: 'interrupted',
      error: { name: 'JobInterruptedError', message: 'Run "r1" was interrupted: its runner is gone' },
      logs: ['half way'],
      completedAt: expect.any(Number),
    });
    expect((await store.getRun('r1'))?.cleanupPending).toBeUndefined();
    expect(cleanups).toEqual(['r1:interrupt']);
    const [listed] = await isolates[1].listRuns();
    expect(listed.state).toBe('interrupted');
  });

  it('is ended when another run starts, though nobody reads it', async () => {
    await store.createRun(abandoned('r2'));

    await transcode(isolate(), 'next');
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(await store.getRun('r2')).toMatchObject({ state: 'interrupted' });
    expect(cleanups).toEqual(['r2:interrupt']);
    expect(await store.listAbandonedRuns?.(10)).toEqual([]);
  });

  it("is ended by the clock when nobody reads it and no run starts, with the platform's bindings", async () => {
    const env = { MAIL: { send: () => undefined } };
    const seen: unknown[] = [];
    cleaning = async (job) => void seen.push(job.workerEnv);
    const clock = new ServerClock({ store: { type } });
    const config = { info: { name: 'studio', version: '1.0.0' }, apps: [StudioApp], logging: { level: LogLevel.Off } };
    const instance = await FrontMcpInstance.createForGraph(
      { ...config, jobs: { enabled: true, store: { type } } },
      { clock },
    );
    const origin = { origin: { serverName: 'studio' } } as Partial<JobRunRecord>;
    await store.createRun(abandoned('r-unread', origin));
    await store.createRun(abandoned('r-waits-for-its-retry', { ...origin, state: 'retrying', maxAttempts: 3 }));

    await instance.emitProvidersReady();
    await clock.tick(env);

    expect(await store.getRun('r-unread')).toMatchObject({ state: 'interrupted' });
    expect(await store.getRun('r-waits-for-its-retry')).toMatchObject({ state: 'interrupted', attempt: 1 });
    expect(cleanups).toEqual(['r-unread:interrupt']);
    expect(seen).toEqual([env]);
    await instance.shutdown();
  });

  it('fails the work of the clock when the store does not let it end, once the others were ended', async () => {
    for (const runId of ['r-stuck', 'r-other']) await store.createRun(abandoned(runId));
    const { claimRun } = store;
    jest.spyOn(store, 'claimRun').mockImplementation(async (runId) => {
      if (runId === 'r-stuck') throw new Error('the database is locked');
      return claimRun?.call(store, runId) ?? false;
    });
    const manager = isolate();

    await expect(manager.endAbandonedRuns()).rejects.toThrow('the database is locked');

    expect(await store.getRun('r-other')).toMatchObject({ state: 'interrupted' });
    expect(await manager.getStatus('r-stuck')).toMatchObject({ state: 'running' });
  });

  it('gets the cleanup another isolate began and did not finish', async () => {
    const cleanupPending = { runner: { kind: 'inline' as const, id: 'stopped-too', pid: 200 }, since: 5 };
    await store.createRun(abandoned('r3', { state: 'interrupted', cleanupPending }));

    await Promise.all([isolate().getStatus('r3'), isolate().getStatus('r3')]);

    expect(cleanups).toEqual(['r3:interrupt']);
    expect((await store.getRun('r3'))?.cleanupPending).toBeUndefined();
  });

  it('is left alone while its runner is alive, and may be ended again when a claim led to no end', async () => {
    await store.createRun(abandoned('r4'));
    await store.touchRunner?.('stopped-r4', RUNNER_HEARTBEAT_TTL_SECONDS);
    expect(await isolate().getStatus('r4')).toMatchObject({ state: 'running' });

    expect(await store.claimRun?.('r4')).toBe(true);
    afterMs(RUNNER_HEARTBEAT_TTL_SECONDS * 1_000 + 1);
    expect(await isolate().getStatus('r4')).toMatchObject({ state: 'running' });
    afterMs(61_000);
    expect(await isolate().getStatus('r4')).toMatchObject({ state: 'interrupted' });
  });

  it('is not ended by a reader that judged another runner of it', async () => {
    await store.createRun(abandoned('r5'));
    const { claimRun } = store;
    jest.spyOn(store, 'claimRun').mockImplementation(async (runId) => {
      await store.updateRun(runId, { runner: { kind: 'inline', id: 'second-runner', pid: 200 } });
      return claimRun?.call(store, runId) ?? false;
    });

    await isolate().getStatus('r5');

    expect(await store.getRun('r5')).toMatchObject({ state: 'running', runner: { id: 'second-runner' } });
    expect(cleanups).toEqual([]);
  });

  it('answers its reader before the cleanup where the request can go on after its answer', async () => {
    await store.createRun(abandoned('r6'));
    const manager = isolate();

    const { answer, after } = await inRequest(() => manager.getStatus('r6'));

    expect(answer).toMatchObject({ state: 'interrupted', cleanupPending: expect.anything() });
    expect(after).toHaveLength(1);
    await Promise.all(after);
    expect(cleanups).toEqual(['r6:interrupt']);
  });

  it('is ended after the answer of the request that started another run', async () => {
    await store.createRun(abandoned('r7'));
    const manager = isolate();
    let answered: () => void = () => undefined;
    const untilAnswer = new Promise<void>((resolve) => (answered = resolve));
    const [stopped] = (await store.listAbandonedRuns?.(10)) ?? [];
    jest.spyOn(store as WorkerJobStateStore, 'listAbandonedRuns').mockImplementation(async () => {
      await untilAnswer;
      return [stopped];
    });

    const { after } = await inRequest(() => transcode(manager, 'next'));

    expect(after).toHaveLength(1);
    answered();
    for (let kept = after.shift(); kept; kept = after.shift()) await kept;
    expect(await store.getRun('r7')).toMatchObject({ state: 'interrupted' });
    expect(cleanups).toEqual(['r7:interrupt']);
  });

  it('is not listed among the running ones once the list ended it', async () => {
    await store.createRun(abandoned('r1'));

    expect(await isolate().listRuns({ state: 'running' })).toEqual([]);
    expect(await isolate().listRuns({ state: 'interrupted' })).toEqual([expect.objectContaining({ runId: 'r1' })]);
  });

  it.each([1, 2])('does not hide an older one that still runs from a list of %s', async (limit) => {
    await store.touchRunner?.('live', RUNNER_HEARTBEAT_TTL_SECONDS);
    const runner = { kind: 'inline', id: 'live', pid: 201 } as const;
    await store.createRun(abandoned('older', { startedAt: Date.now() - 10_000, runner }));
    for (const runId of ['r1', 'r2', 'r3']) await store.createRun(abandoned(runId));

    const listed = await isolate().listRuns({ state: 'running', limit });

    expect(listed.map(({ runId }) => runId)).toEqual(['older']);
  });

  it('is looked for page by page, a few times only', async () => {
    for (let run = 1; run <= 8; run++) await store.createRun(abandoned(`r${run}`));
    const pages = jest.spyOn(store, 'listRuns');

    expect(await isolate().listRuns({ state: 'running', limit: 1 })).toEqual([]);

    expect(pages).toHaveBeenCalledTimes(5);
    expect(pages).toHaveBeenCalledWith({ state: 'running', limit: 1 });
  });

  it('is found when its isolate stopped right after it stored the run of a trigger', async () => {
    const { storage } = store as unknown as { storage: NamespacedStorage };
    const { set } = storage;
    const stopping = jest.spyOn(storage, 'set').mockImplementation(async (key, ...rest) => {
      if (key === 'open:r1') throw new Error('the isolate stopped');
      return set.call(storage, key, ...rest);
    });
    await expect(store.createRunIfAbsent?.(abandoned('r1'))).rejects.toThrow('the isolate stopped');
    stopping.mockRestore();

    await isolate().endAbandonedRuns();

    expect(await store.getRun('r1')).toMatchObject({ state: 'interrupted' });
  });

  it('is found by its runner of now, until it ended', async () => {
    const { storage } = store as unknown as { storage: NamespacedStorage };
    await store.createRun(abandoned('r8'));
    expect(await store.listAbandonedRuns?.(10)).toHaveLength(1);

    await store.updateRun('r8', { runner: { kind: 'inline', id: 'alive', pid: 200 } });
    await store.touchRunner?.('alive', RUNNER_HEARTBEAT_TTL_SECONDS);
    expect(await store.listAbandonedRuns?.(10)).toEqual([]);

    await store.updateUnfinishedRun?.('r8', { state: 'completed' });
    expect(await storage.keys('open:*')).toEqual([]);
  });

  it("has its cleanup run in a context of its own, with the platform's bindings and nothing of the caller", async () => {
    const contexts = scopeOf().providers.get(FrontMcpContextStorage);
    const seen: unknown[] = [];
    cleaning = async (job) => {
      const { authInfo, sessionId } = contexts.getStoreOrThrow();
      seen.push({
        authInfo,
        isSessionOfCaller: sessionId === 'eve-session',
        auth: job.auth.user.sub,
        env: job.workerEnv,
      });
    };
    const eve = { sessionId: 'eve-session', scopeId: 'studio', authInfo: { token: 'eve-token', user: { sub: 'eve' } } };
    const asEve = <T>(work: () => Promise<T>) =>
      contexts.run({ ...eve, platformEnv: { BUCKET: 'videos' } } as never, work);

    await store.createRun(abandoned('r9'));
    await asEve(() => isolate().getStatus('r9'));
    await store.createRun(abandoned('r10'));
    await asEve(() => transcode(isolate(), 'next'));
    while (seen.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));

    const nobody = { authInfo: {}, isSessionOfCaller: false, auth: '', env: { BUCKET: 'videos' } };
    expect(seen).toEqual([nobody, nobody]);
  });

  it('has its cleanup given up after three isolates that took it over stopped too', async () => {
    await store.createRun(abandoned('r11'));
    let end: () => void = () => undefined;
    const ended = new Promise<void>((resolve) => (end = resolve));
    cleaning = () => ended;
    const warnings = jest.spyOn(scopeOf().logger, 'warn');

    for (let look = 0; look < 7; look++) {
      await inRequest(() => isolate().getStatus('r11'));
      afterMs(61_000);
    }

    expect(cleanups).toHaveLength(4);
    expect(await store.getRun('r11')).toMatchObject({ state: 'interrupted' });
    expect((await store.getRun('r11'))?.cleanupPending).toBeUndefined();
    const givenUp = warnings.mock.calls.filter(([message]) => String(message).includes('is given up'));
    expect(givenUp).toEqual([['The cleanup of run r11 is given up: 4 isolates stopped before it ended']]);
    end();
  });

  it('gets its cleanup after a cancel that came before its heartbeat ended', async () => {
    await store.createRun(abandoned('r12'));
    await store.touchRunner?.('stopped-r12', RUNNER_HEARTBEAT_TTL_SECONDS);

    await isolate().cancel('r12');
    expect(await isolate().getStatus('r12')).toMatchObject({ state: 'cancelled' });
    expect(cleanups).toEqual([]);

    afterMs(RUNNER_HEARTBEAT_TTL_SECONDS * 1_000 + 1);
    await isolate().getStatus('r12');
    expect(await isolate().getStatus('r12')).toMatchObject({ state: 'cancelled' });
    expect((await store.getRun('r12'))?.cleanupPending).toBeUndefined();
    expect(cleanups).toEqual(['r12:cancel']);
  });

  it('is cancelled from another isolate with one cleanup, in the isolate that runs it', async () => {
    let started: () => void = () => undefined;
    const isStarted = new Promise<void>((resolve) => (started = resolve));
    hold = async () => {
      started();
      await new Promise(() => undefined);
    };
    const run = transcode(isolate(), 'live');
    const outcome = expect(run).rejects.toThrow('was cancelled');
    await isStarted;
    const [{ runId }] = await store.listRuns({ state: 'running' });

    await isolate().cancel(runId);
    expect((await store.getRun(runId))?.cleanupPending).toBeDefined();
    await outcome;

    expect((await store.getRun(runId))?.cleanupPending).toBeUndefined();
    afterMs(61_000);
    await isolate().getStatus(runId);
    expect(cleanups).toEqual(['live:cancel']);
  });

  it('gets no second cleanup when the store fails the first write of its end', async () => {
    await store.createRun(abandoned('r13'));
    const updateRun = store.updateRun.bind(store);
    let failures = 0;
    jest.spyOn(store, 'updateRun').mockImplementation(async (runId, updates) => {
      if ('cleanupPending' in updates && failures++ === 0) throw new Error('connection lost');
      await updateRun(runId, updates);
    });

    await isolate().getStatus('r13');
    afterMs(61_000);
    await isolate().getStatus('r13');

    expect(failures).toBe(2);
    expect(cleanups).toEqual(['r13:interrupt']);
  });

  it('counts by a heartbeat of its own, which ends with the run and not with an earlier one of the isolate', async () => {
    const manager = isolate();
    const seen: string[] = [];
    let finish: () => void = () => undefined;
    hold = async () => {
      const running = await store.listRuns({ state: 'running' });
      seen.push(...running.map(({ runner }) => runner?.id ?? 'none'));
    };
    await transcode(manager, 'first');
    hold = async () => {
      const [{ runner }] = await store.listRuns({ state: 'running' });
      seen.push(runner?.id ?? 'none');
      await new Promise<void>((resolve) => (finish = resolve));
    };
    const second = transcode(manager, 'second');
    while (seen.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));

    expect(new Set(seen).size).toBe(2);
    expect(seen).not.toContain('none');
    expect(await store.isRunnerAlive?.(seen[1])).toBe(true);
    finish();
    await second;
  });

  it('is a workflow run too, which names its runner and is not started again', async () => {
    const scope = scopeOf();
    const { jobs, workflows } = scope;
    const workflow = workflows?.findByName('publish');
    if (!jobs || !workflow) throw new Error('the server has no publish workflow');
    let started: WorkflowRunRecord | JobRunRecord | null = null;
    hold = async () => {
      started = await store.getRun('w1');
    };
    expect(await isolate().startWorkflowRunOnce(workflow, jobs, 'w1', {})).toBe(true);
    while ((await store.getRun('w1'))?.state !== 'completed') await new Promise((resolve) => setTimeout(resolve, 5));
    expect(started).toMatchObject({ state: 'running', runner: { kind: 'inline', id: expect.any(String) } });

    await store.createRun({
      ...abandoned('w2'),
      workflowName: 'publish',
      jobName: 'publish',
      stepResults: {},
    } as WorkflowRunRecord);
    expect(await isolate().startWorkflowRunOnce(workflow, jobs, 'w2', {})).toBe(false);

    expect(await store.getRun('w2')).toMatchObject({ state: 'interrupted' });
    expect(cleanups).toEqual([]);
  });
});
