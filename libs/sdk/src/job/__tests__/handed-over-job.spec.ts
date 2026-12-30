/**
 * Background jobs and workflows of a Worker: one server takes the calls and hands each run over, another one runs it, as
 * the Durable Object of the run does. Only the job store, a D1 database or a Durable Object, connects the two.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { setWorkerBindings } from '@frontmcp/utils';

import { TestRunHost } from '../../__test-utils__/helpers/background-run-host.helpers';
import { createTestWorkerBindings } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { LOST_RUN_MARGIN_MS, RUN_LIMIT_MS } from '../../background-run/background-run.types';
import {
  App,
  Job,
  JobContext,
  LogLevel,
  Workflow,
  WorkflowTriggerPrincipal,
  type FrontMcpConfigInput,
} from '../../common';
import { WorkflowKind } from '../../common/records/workflow.record';
import { type Scope } from '../../scope/scope.instance';
import { jobExecutionManagerOf } from '../job-run-access';
import { StorageJobStateStore } from '../store/storage-job-state.store';

// The first case starts a server whose code is not compiled yet
jest.setTimeout(30_000);

const ALICE = 'alice-key';
const BOB = 'bob-key';
const MINUTE_MS = 60_000;

const seenRuns: Array<Record<string, unknown>> = [];
const cleanups: string[] = [];
const cleanupContexts: Array<Record<string, unknown>> = [];
const cleanedAttempts: number[] = [];
let mayExport = true;
let checkExport: () => boolean | Promise<boolean> = () => mayExport;
let work: (signal: AbortSignal | undefined, attempt: number) => Promise<void> = async () => undefined;

@Job({
  name: 'export',
  inputSchema: { month: z.string().default('may') },
  outputSchema: { rows: z.string() },
  retry: { maxAttempts: 3, backoffMs: 1 },
  permissions: [{ action: 'execute', custom: () => checkExport() }],
  cleanup: async (job, reason) => {
    const { authInfo, platformEnv } = job.context;
    cleanups.push(reason);
    cleanedAttempts.push(job.attempt);
    cleanupContexts.push({ user: authInfo.user?.sub, env: platformEnv });
  },
})
class ExportJob extends JobContext {
  async execute({ month }: { month: string }) {
    const { authInfo, platformEnv, metadata } = this.context;
    seenRuns.push({ user: authInfo.user?.sub, env: platformEnv, userAgent: metadata.userAgent, attempt: this.attempt });
    this.log(`exporting ${month}`);
    await this.progress(1, 2, 'half');
    await work(this.signal, this.attempt);
    return { rows: `rows of ${month}` };
  }
}

@Workflow({
  name: 'nightly',
  inputSchema: { day: z.iso.datetime().transform((text) => new Date(text)) },
  steps: [
    { id: 'first', jobName: 'export', input: { month: 'june' } },
    {
      id: 'second',
      jobName: 'export',
      input: (_steps, { day }) => ({ month: (day as Date).toISOString().slice(0, 7) }),
      dependsOn: ['first'],
    },
  ],
})
class NightlyWorkflow {}

@Job({
  name: 'triggered',
  inputSchema: {},
  outputSchema: { rows: z.string() },
  timeout: 20 * MINUTE_MS,
  permissions: [{ action: 'execute', roles: ['webhook:hooked'] }],
})
class TriggeredJob extends JobContext {
  async execute() {
    seenRuns.push({ user: this.context.authInfo.user?.sub });
    return { rows: 'triggered' };
  }
}

@Workflow({
  name: 'hooked',
  steps: [{ id: 'only', jobName: 'triggered' }],
  permissions: [{ action: 'execute', roles: ['webhook:hooked'] }],
})
class HookedWorkflow {}

@App({ id: 'desk', name: 'Desk', jobs: [ExportJob, TriggeredJob], workflows: [NightlyWorkflow, HookedWorkflow] })
class DeskApp {}

const servers: TestFetchServer[] = [];
let runs: TestRunHost;
let worker: TestFetchServer;

async function startServer(options: Record<string, unknown>, host?: TestRunHost): Promise<TestFetchServer> {
  const server = await createTestFetchServer(
    {
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      auth: { mode: 'static', tokens: [ALICE, BOB] },
      jobs: { enabled: true, store: { type: 'cloudflare-d1' } },
      ...options,
    } as FrontMcpConfigInput,
    host && { backgroundRuns: host },
  );
  servers.push(server);
  return server;
}

/** A Worker and the server in the objects that run its jobs. */
async function startWorker(options: Record<string, unknown> = {}): Promise<void> {
  const scopes: Scope[] = [];
  runs = new TestRunHost(() => scopes);
  worker = await startServer(options, runs);
  scopes.push(...((await startServer(options, runs)).instance.getScopes() as Scope[]));
}

async function callTool(name: string, args: Record<string, unknown>, token = ALICE, server = worker) {
  const { message } = await rpc20260728(
    server.handler,
    'tools/call',
    { name, arguments: args },
    { headers: { authorization: `Bearer ${token}`, 'user-agent': 'desk/1' } },
  );
  return message.result as { structuredContent?: Record<string, unknown>; isError?: boolean; _meta?: object };
}

async function startRun(tool = 'execute_job', name = 'export', input: object = {}): Promise<string> {
  const answer = await callTool(tool, { name, input, background: true });
  if (typeof answer.structuredContent?.['runId'] !== 'string') throw new Error(JSON.stringify(answer));
  return answer.structuredContent['runId'];
}

const statusOf = async (runId: string) => (await callTool('get_job_status', { runId })).structuredContent;

/** A job that runs until its signal stops it, and the moment it began. */
function runUntilStopped(): Promise<void> {
  return new Promise((begun) => {
    work = (signal) =>
      new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason));
        begun();
      });
  });
}

const secretBefore = process.env['MCP_SESSION_SECRET'];

beforeEach(() => {
  process.env['MCP_SESSION_SECRET'] = 'handed-over-job-spec-secret-0123456789';
  seenRuns.length = 0;
  cleanups.length = 0;
  cleanupContexts.length = 0;
  cleanedAttempts.length = 0;
  mayExport = true;
  checkExport = () => mayExport;
  work = async () => undefined;
  setWorkerBindings(createTestWorkerBindings());
});

afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  await disposeServers(servers);
  setWorkerBindings({});
  if (secretBefore === undefined) delete process.env['MCP_SESSION_SECRET'];
  else process.env['MCP_SESSION_SECRET'] = secretBefore;
});

describe.each(['cloudflare-d1', 'cloudflare-durable-object'])('a job handed over, its record on %s', (type) => {
  beforeEach(() => startWorker({ jobs: { enabled: true, store: { type } } }));

  it('runs after the answer of its call, as the caller', async () => {
    const runId = await startRun('execute_job', 'export', { month: 'june' });
    expect(seenRuns).toEqual([]);
    expect(await statusOf(runId)).toMatchObject({ state: 'pending' });

    await runs.start();

    expect(seenRuns).toEqual([
      {
        user: expect.stringMatching(/^static:/),
        env: { name: 'the env of the object' },
        userAgent: 'desk/1',
        attempt: 1,
      },
    ]);
    expect(await statusOf(runId)).toMatchObject({
      state: 'completed',
      result: { rows: 'rows of june' },
      logs: [expect.stringMatching(/exporting june$/)],
      progress: { progress: 1, total: 2, message: 'half' },
    });
  });

  it('is retried where it runs', async () => {
    work = async (_, attempt) => {
      if (attempt < 3) throw new Error('not yet');
    };
    const runId = await startRun();

    await runs.start();

    expect(seenRuns.map(({ attempt }) => attempt)).toEqual([1, 2, 3]);
    expect(runs.handedOver).toHaveLength(1);
    expect(await statusOf(runId)).toMatchObject({ state: 'completed', attempt: 3 });
  });

  /** The first attempt fails, and the check before the second one waits until it is answered. */
  function secondAttemptAsks(): Promise<(isAllowed: boolean) => void> {
    return new Promise((asked) => {
      work = async () => {
        checkExport = () => new Promise((resolve) => asked(resolve));
        throw new Error('not yet');
      };
    });
  }

  it('waits as a retry while the permission of its next attempt is checked', async () => {
    const isAsked = secondAttemptAsks();
    const runId = await startRun();
    const running = runs.start();
    const answer = await isAsked;

    expect(await statusOf(runId)).toMatchObject({ state: 'retrying', attempt: 1 });
    answer(false);
    await running;

    expect(seenRuns).toHaveLength(1);
    expect(await statusOf(runId)).toMatchObject({ state: 'failed', error: { name: 'JobNotAuthorizedError' } });
  });

  it('cleans up the attempt that ran when it was cancelled during the check of the next one', async () => {
    jest.spyOn(runs, 'lookAgain').mockRejectedValue(new Error('the object is out of reach'));
    const isAsked = secondAttemptAsks();
    const runId = await startRun();
    const running = runs.start();
    const answer = await isAsked;
    checkExport = () => true;

    await callTool('cancel_job', { runId });
    answer(true);
    await running;

    expect(seenRuns).toHaveLength(1);
    expect(await statusOf(runId)).toMatchObject({ state: 'cancelled' });
    expect(cleanedAttempts).toEqual([1]);
  });

  it('is cleaned up once when it is cancelled as its next attempt starts', async () => {
    work = async () => {
      throw new Error('not yet');
    };
    const { updateUnfinishedRun } = StorageJobStateStore.prototype;
    jest.spyOn(StorageJobStateStore.prototype, 'updateUnfinishedRun').mockImplementation(async function (
      this: StorageJobStateStore,
      ...write
    ) {
      const [runId, { state, attempt }] = write;
      if (state === 'running' && attempt === 2) await callTool('cancel_job', { runId });
      return updateUnfinishedRun.apply(this, write);
    });
    const runId = await startRun();

    await runs.start();

    expect(seenRuns).toHaveLength(1);
    expect(await statusOf(runId)).toMatchObject({ state: 'cancelled' });
    expect(cleanedAttempts).toEqual([2]);
  });

  it('cleans up its later attempt when a cancel only the store knows wins over the result', async () => {
    jest.spyOn(runs, 'lookAgain').mockRejectedValue(new Error('the object is out of reach'));
    work = async (_, attempt) => {
      if (attempt === 1) throw new Error('not yet');
      await callTool('cancel_job', { runId: runs.last().runId });
    };
    const runId = await startRun();

    await runs.start();

    expect(await statusOf(runId)).toMatchObject({ state: 'cancelled' });
    expect(cleanedAttempts).toEqual([2]);
  });

  it('runs once, however often it is started', async () => {
    const runId = await startRun();

    await Promise.all([runs.start(), runs.start()]);
    await runs.start();

    expect(seenRuns).toHaveLength(1);
    expect(await statusOf(runId)).toMatchObject({ state: 'completed' });
  });

  it('is interrupted, cleaned up once and not run again when the platform ended its run', async () => {
    const begun = runUntilStopped();
    const runId = await startRun();
    void runs.start();
    await begun;

    await Promise.all([runs.startAgain(), runs.startAgain(), statusOf(runId)]);
    await runs.start();

    expect(seenRuns).toHaveLength(1);
    expect(await statusOf(runId)).toMatchObject({ state: 'interrupted', error: { name: 'JobInterruptedError' } });
    expect(cleanups).toEqual(['interrupt']);
    expect(cleanupContexts).toEqual([{ user: undefined, env: { name: 'the env of the object' } }]);
  });

  it('is cleaned up as well when the platform ended a later attempt', async () => {
    let begin = () => undefined as void;
    const begun = new Promise<void>((resolve) => (begin = resolve));
    work = (_, attempt) => {
      if (attempt === 1) return Promise.reject(new Error('not yet'));
      begin();
      return new Promise(() => undefined);
    };
    const runId = await startRun();
    void runs.start();
    await begun;
    expect(await statusOf(runId)).toMatchObject({ state: 'running', attempt: 2 });

    await runs.startAgain();

    expect(await statusOf(runId)).toMatchObject({ state: 'interrupted' });
    expect(cleanups).toEqual(['interrupt']);
  });

  it('is cleaned up where it ran when the platform ended its run after a cancel', async () => {
    // An isolate that stopped reads no cancel
    jest.spyOn(globalThis, 'setInterval').mockReturnValue(setTimeout(() => undefined, 0));
    const begun = runUntilStopped();
    const runId = await startRun();
    void runs.start();
    await begun;
    jest.spyOn(runs, 'lookAgain').mockRejectedValue(new Error('the object is gone'));
    await callTool('cancel_job', { runId });
    expect(await statusOf(runId)).toMatchObject({ state: 'cancelled' });
    expect(cleanups).toEqual([]);

    await runs.startAgain();
    await runs.startAgain();

    expect(await statusOf(runId)).toMatchObject({ state: 'cancelled' });
    expect(cleanups).toEqual(['cancel']);
    expect(cleanupContexts).toEqual([{ user: undefined, env: { name: 'the env of the object' } }]);
  });

  it('does not run when it was cancelled before its start, and is stopped by a cancel while it runs', async () => {
    const cancelled = await startRun();
    await callTool('cancel_job', { runId: cancelled });
    await runs.start();
    expect(seenRuns).toEqual([]);

    const begun = runUntilStopped();
    const runId = await startRun();
    const running = runs.start();
    await begun;
    const lookAgain = jest.spyOn(runs, 'lookAgain');
    await callTool('cancel_job', { runId });
    await running;
    expect(lookAgain).toHaveBeenCalledWith(expect.objectContaining({ runId, kind: 'job' }));

    expect(await statusOf(runId)).toMatchObject({ state: 'cancelled' });
    expect(cleanups).toEqual(['cancel']);
  });

  it('starts no other attempt after a cancel that only the store knows, and cleans up once', async () => {
    jest.spyOn(runs, 'lookAgain').mockRejectedValue(new Error('the object is out of reach'));
    work = async () => {
      await callTool('cancel_job', { runId: runs.last().runId });
      throw new Error('not yet');
    };
    const runId = await startRun();

    await runs.start();

    expect(seenRuns).toHaveLength(1);
    expect(await statusOf(runId)).toMatchObject({ state: 'cancelled' });
    expect(cleanups).toEqual(['cancel']);
  });

  it('runs every step of a workflow in one place, with the input its schema gives', async () => {
    const runId = await startRun('execute_workflow', 'nightly', { day: '2026-12-29T00:00:00Z' });

    await runs.start();

    expect(runs.handedOver.map(({ kind }) => kind)).toEqual(['workflow']);
    expect(seenRuns).toHaveLength(2);
    expect(await statusOf(runId)).toMatchObject({
      state: 'completed',
      result: { stepResults: { second: { outputs: { rows: 'rows of 2026-12' } } } },
    });
  });
});

describe('the start of a job handed over', () => {
  beforeEach(() => startWorker());

  it('is refused to a caller who lost the right to run it meanwhile', async () => {
    const runId = await startRun();
    mayExport = false;

    await runs.start();

    expect(seenRuns).toEqual([]);
    expect(await statusOf(runId)).toMatchObject({ state: 'failed', error: { name: 'JobNotAuthorizedError' } });
  });

  it.each([
    ['once MCP_SESSION_SECRET is another one', () => void (process.env['MCP_SESSION_SECRET'] = 'x'.repeat(40))],
    [
      'after its time',
      () => void jest.spyOn(Date, 'now').mockReturnValue(runs.last().startBy + LOST_RUN_MARGIN_MS / 2),
    ],
  ])('is refused %s', async (_, change) => {
    await startRun();
    const { runId } = runs.last();
    change();

    await runs.start();

    const record = await jobExecutionManagerOf(worker.instance.getScopes()[0] as Scope)?.getStatus(runId);
    expect(seenRuns).toEqual([]);
    expect(record).toMatchObject({ state: 'failed', error: { name: 'BackgroundRunNotStartedError' } });
    expect(cleanups).toEqual([]);
  });

  it('counts as well while the job still runs when both answers are lost', async () => {
    const begun = runUntilStopped();
    let running: Promise<void> | undefined;
    jest.spyOn(runs, 'handOver').mockImplementation(async (run) => {
      running = runs.start(run);
      await begun;
      throw new Error('Network connection lost');
    });

    const runId = await startRun();

    expect(await statusOf(runId)).toMatchObject({ state: 'running' });
    await callTool('cancel_job', { runId });
    await running;
    expect(await statusOf(runId)).toMatchObject({ state: 'cancelled' });
  });

  it('ends nothing that runs already when it comes once more after its time', async () => {
    let finish: () => void = () => undefined;
    const begun = new Promise<void>((resolve) => {
      work = () =>
        new Promise((done) => {
          finish = done;
          resolve();
        });
    });
    const runId = await startRun();
    const running = runs.start();
    await begun;
    const now = jest.spyOn(Date, 'now').mockReturnValue(runs.last().startBy + 1);

    await runs.start();

    now.mockRestore();
    expect(await statusOf(runId)).toMatchObject({ state: 'running' });
    finish();
    await running;
    expect(await statusOf(runId)).toMatchObject({ state: 'completed' });
  });

  it('comes before the access token of its caller expires, or not at all', async () => {
    const issuer = await createTestJwtIssuer('https://idp.example.com');
    await startWorker({
      auth: {
        mode: 'transparent',
        provider: issuer.issuer,
        expectedAudience: 'desk',
        providerConfig: { jwks: issuer.jwks },
      },
    });
    const expiresAt = Math.floor(Date.now() / 1000) + 60;
    const token = await issuer.sign({ aud: 'desk', exp: expiresAt }, 'nour', { exp: false });
    await callTool('execute_job', { name: 'export', background: true }, token);
    const { runId, startBy } = runs.last();
    expect(startBy).toBe(expiresAt * 1000);
    jest.spyOn(Date, 'now').mockReturnValue(startBy);

    await runs.start();

    expect(seenRuns).toEqual([]);
    const record = await jobExecutionManagerOf(worker.instance.getScopes()[0] as Scope)?.getStatus(runId);
    expect(record).toMatchObject({ state: 'failed', error: { name: 'BackgroundRunNotStartedError' } });
  });

  it('comes no more once its caller was told that it did not start', async () => {
    jest.spyOn(runs, 'handOver').mockRejectedValue(new Error('Network connection lost'));
    const answer = await callTool('execute_job', { name: 'export', background: true });
    expect(answer).toMatchObject({ isError: true });
    expect(JSON.stringify(answer)).not.toContain('Network');

    const [run] = (await jobExecutionManagerOf(worker.instance.getScopes()[0] as Scope)?.listRuns()) ?? [];
    expect(run).toMatchObject({ state: 'failed' });
  });

  it('counts when its place took the run and the answer was lost', async () => {
    jest.spyOn(runs, 'handOver').mockImplementation(async (run) => {
      await runs.start(run);
      throw new Error('Network connection lost');
    });

    expect(await statusOf(await startRun())).toMatchObject({ state: 'completed' });
  });

  it('has the role of the trigger that asked for the run, and nobody else has it', async () => {
    const { principal, refused } = {
      principal: new WorkflowTriggerPrincipal('webhook', 'hooked'),
      refused: await callTool('execute_workflow', { name: 'hooked', background: true }),
    };
    expect(refused).toMatchObject({ isError: true });
    const scope = worker.instance.getScopes()[0] as Scope;
    const [workflow] = scope.workflows?.getWorkflows(true).filter(({ name }) => name === 'hooked') ?? [];
    const started = await jobExecutionManagerOf(scope)?.executeWorkflow(workflow, scope.jobs as never, {
      background: true,
      authInfo: principal.toAuthInfo(),
    });

    await runs.start();

    expect(seenRuns).toEqual([{ user: undefined }]);
    const record = await jobExecutionManagerOf(scope)?.getStatus(started?.runId ?? '');
    expect(record).toMatchObject({ state: 'completed' });
  });
});

describe('a workflow that a caller registered', () => {
  it('is refused in the background, as only its isolate has it, and runs in its call', async () => {
    await startWorker({ jobs: { enabled: true, store: { type: 'cloudflare-d1' }, allowDynamicRegistration: true } });
    const workflow = { name: 'counted', steps: [{ id: 'only', jobName: 'export' }] };
    expect((await callTool('register_workflow', workflow)).isError).toBeFalsy();

    const refused = await callTool('execute_workflow', { name: 'counted', background: true });
    expect(refused).toMatchObject({
      isError: true,
      _meta: { code: 'JOB_RUNNER_UNAVAILABLE' },
      content: [{ text: expect.stringMatching(/background: false/) }],
    });
    expect(runs.handedOver).toEqual([]);

    const ran = await callTool('execute_workflow', { name: 'counted', background: false });
    expect(ran.structuredContent).toMatchObject({ state: 'completed' });
    expect(seenRuns).toHaveLength(1);
  });

  it('runs in the background on a server that runs it itself', async () => {
    worker = await startServer({ jobs: { enabled: true, allowDynamicRegistration: true } });
    const workflow = { name: 'counted', steps: [{ id: 'only', jobName: 'export' }] };
    expect((await callTool('register_workflow', workflow)).isError).toBeFalsy();
    const begun = runUntilStopped();

    const runId = await startRun('execute_workflow', 'counted');
    await begun;

    expect(await statusOf(runId)).toMatchObject({ state: 'running' });
  });
});

describe('a workflow that the code of the server registers at its start', () => {
  it('runs in the background, as its object has it too', async () => {
    await startWorker();
    for (const { instance } of servers) {
      (instance.getScopes()[0] as Scope).workflows?.registerDynamic({
        kind: WorkflowKind.DYNAMIC,
        provide: 'counted',
        metadata: { name: 'counted', steps: [{ id: 'only', jobName: 'export' }] },
        registeredAt: Date.now(),
      });
    }

    const runId = await startRun('execute_workflow', 'counted');
    await runs.start();

    expect(await statusOf(runId)).toMatchObject({ state: 'completed' });
    expect(seenRuns).toHaveLength(1);
  });
});

describe('the background jobs of one caller', () => {
  const startMany = (count: number) =>
    Promise.all(Array.from({ length: count }, () => callTool('execute_job', { name: 'export', background: true })));

  it('are at most 16 that have not ended, and a call past that hands nothing over', async () => {
    await startWorker();

    const answers = await startMany(20);

    expect(runs.handedOver).toHaveLength(16);
    const refused = answers.filter(({ isError }) => isError);
    expect(refused).toHaveLength(4);
    expect(refused[0]).toMatchObject({ _meta: { code: 'JOB_BACKGROUND_LIMIT' } });

    await runs.start();
    expect((await startMany(2)).filter(({ isError }) => isError)).toHaveLength(1);
  });

  it('do not include one that took so long to be stored that its place was given away', async () => {
    const jobs = { enabled: true, store: { type: 'cloudflare-d1' }, background: { maxRunsPerCaller: 1 } };
    await startWorker({ jobs });
    const { createRun } = StorageJobStateStore.prototype;
    let store: () => void = () => undefined;
    const isStoring = new Promise<void>((storing) => {
      jest.spyOn(StorageJobStateStore.prototype, 'createRun').mockImplementationOnce(async function (
        this: StorageJobStateStore,
        record,
      ) {
        await new Promise<void>((resolve) => {
          store = resolve;
          storing();
        });
        return createRun.call(this, record);
      });
    });
    const slow = callTool('execute_job', { name: 'export', background: true });
    await isStoring;
    const { now } = Date;
    jest.spyOn(Date, 'now').mockImplementation(() => now() + MINUTE_MS + 1);

    expect((await startMany(1))[0].isError).toBeFalsy();
    store();

    expect(await slow).toMatchObject({ isError: true, _meta: { code: 'JOB_BACKGROUND_LIMIT' } });
    expect(runs.handedOver).toHaveLength(1);
  });

  it('are counted for each server on the job store, and for all instances of a server together', async () => {
    const jobs = { enabled: true, store: { type: 'cloudflare-d1' }, background: { maxRunsPerCaller: 1 } };
    await startWorker({ jobs });
    const secondInstance = await startServer({ jobs }, runs);
    const otherServer = await startServer({ jobs, info: { name: 'shipping', version: '1.0.0' } }, runs);
    const isRefusedAt = async (server: TestFetchServer) =>
      !!(await callTool('execute_job', { name: 'export', background: true }, ALICE, server)).isError;

    expect([await isRefusedAt(worker), await isRefusedAt(secondInstance)]).toEqual([false, true]);
    expect([await isRefusedAt(otherServer), await isRefusedAt(otherServer)]).toEqual([false, true]);
  });

  it('are as many as jobs.background.maxRunsPerCaller says', async () => {
    const jobs = { enabled: true, store: { type: 'cloudflare-d1' }, background: { maxRunsPerCaller: 1 } };
    await startWorker({ jobs });

    expect((await startMany(3)).filter(({ isError }) => isError)).toHaveLength(2);
  });

  it('are not limited on a server that runs them itself, unless it says so', async () => {
    worker = await startServer({ jobs: { enabled: true, store: { type: 'cloudflare-d1' } } });
    const begun = runUntilStopped();
    const answers = await startMany(20);
    await begun;

    expect(answers.filter(({ isError }) => isError)).toEqual([]);

    worker = await startServer({ jobs: { enabled: true, background: { maxRunsPerCaller: 2 } } });
    expect((await startMany(3)).filter(({ isError }) => isError)).toHaveLength(1);
  });
});

describe('the end of a job handed over', () => {
  beforeEach(() => startWorker());

  it('is told in a warning at the start when a job sets a longer timeout', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await startWorker({ logging: { level: LogLevel.Warn } });

    const warnings = warn.mock.calls.map((line) => line.join(' ')).filter((line) => line.includes('timeout of'));
    expect(warnings).toEqual(Array(2).fill(expect.stringContaining('timeout of "triggered" is 1200000 ms')));
  });

  it('comes at the time limit, which stops the job and cleans up', async () => {
    const begun = runUntilStopped();
    const runId = await startRun();
    const running = runs.start(runs.last(), Date.now() - RUN_LIMIT_MS + 300);
    await begun;
    await running;

    expect(await statusOf(runId)).toMatchObject({
      state: 'interrupted',
      error: { message: expect.stringContaining('14 minutes') },
    });
    expect(cleanups).toEqual(['interrupt']);
  });

  it('does not wait for a retry that would start past the limit', async () => {
    const startedAt = Date.now() - RUN_LIMIT_MS + 2_000;
    work = async () => {
      jest.spyOn(Date, 'now').mockReturnValue(startedAt + RUN_LIMIT_MS);
      throw new Error('the printer is off');
    };
    const runId = await startRun();

    await runs.start(runs.last(), startedAt);

    expect(seenRuns).toHaveLength(1);
    expect(await statusOf(runId)).toMatchObject({ state: 'failed', error: { message: 'the printer is off' } });
  });

  it('is written by a reader when the run is past its time', async () => {
    const runId = await startRun();
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 7 * MINUTE_MS);
    expect(await statusOf(runId)).toMatchObject({ state: 'failed' });

    jest.spyOn(Date, 'now').mockReturnValue(now);
    await runs.start();

    expect(seenRuns).toEqual([]);
    expect(await statusOf(runId)).toMatchObject({ state: 'failed' });
  });
});

describe('a background job on an edge runtime', () => {
  const globals = globalThis as Record<string, unknown>;

  beforeEach(() => (globals['EdgeRuntime'] = 'edge-runtime'));
  afterEach(() => delete globals['EdgeRuntime']);

  it.each([
    ['without a place to run', undefined, 'cloudflare-d1', 'runs: {}'],
    ['with its record in memory', new TestRunHost(() => []), undefined, 'jobs.store'],
  ])('is refused %s, and leaves no record', async (_, host, type, remedy) => {
    const options = {
      jobs: { enabled: true, ...(type && { store: { type } }) },
      tasks: { storage: { type: 'cloudflare-d1' } },
    };
    const server = await startServer(options, host);

    const answer = await callTool('execute_job', { name: 'export', background: true }, ALICE, server);

    expect(answer).toMatchObject({ isError: true, _meta: { code: 'JOB_RUNNER_UNAVAILABLE' } });
    expect(JSON.stringify(answer)).toContain(remedy);
    expect(await jobExecutionManagerOf(server.instance.getScopes()[0] as Scope)?.listRuns()).toEqual([]);
    const inline = await callTool('execute_job', { name: 'export', background: false }, ALICE, server);
    expect(inline.structuredContent).toMatchObject({ state: 'completed' });
  });
});
