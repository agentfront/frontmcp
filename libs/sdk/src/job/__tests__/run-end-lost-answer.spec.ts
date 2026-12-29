/**
 * The write of a run's end that fails: refused by the store, or kept by it with the answer lost on the way. The caller
 * and the run record say the same afterwards, and the job never starts again.
 */
import 'reflect-metadata';

import * as os from 'os';
import * as path from 'path';

import { z } from '@frontmcp/lazy-zod';
import { mkdtemp, randomUUID, rm } from '@frontmcp/utils';

import {
  createTestD1Database,
  createTestDurableObjectNamespace,
} from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import { App, Job, JobContext, LogLevel, Workflow } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { JobExecutionManager, type InlineJobResult } from '../execution/job-execution.manager';
import { fakeRedis } from '../store/__tests__/fake-redis';
import { createJobStateStore, type JobStateStoreOptions } from '../store/job-state-store.factory';
import { FINISHED_JOB_STATES, type JobStateStore } from '../store/job-state.interface';
import { RedisJobStateStore } from '../store/redis-job-state.store';

let attempts = 0;

@Job({
  name: 'invoice',
  inputSchema: {},
  outputSchema: { invoice: z.number() },
  retry: { maxAttempts: 3, backoffMs: 1 },
})
class InvoiceJob extends JobContext {
  async execute() {
    attempts += 1;
    this.log(`attempt ${attempts}`);
    if (attempts === 1) throw new Error('the printer is out of paper');
    return { invoice: attempts };
  }
}

@Job({ name: 'broken', inputSchema: {}, outputSchema: {} })
class BrokenJob extends JobContext {
  async execute(): Promise<Record<string, never>> {
    attempts += 1;
    throw new Error('the printer is on fire');
  }
}

@Workflow({ name: 'month-end', steps: [{ id: 'invoice', jobName: 'invoice', input: {} }] })
class MonthEndWorkflow {}

@Workflow({ name: 'broken-end', steps: [{ id: 'broken', jobName: 'broken', input: {} }] })
class BrokenEndWorkflow {}

@App({ id: 'desk', name: 'Desk', jobs: [InvoiceJob, BrokenJob], workflows: [MonthEndWorkflow, BrokenEndWorkflow] })
class DeskApp {}

let directory: string;
let server: DirectMcpServer;
let scope: Scope;

beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-run-end-'));
  server = await FrontMcpInstance.createDirect({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    jobs: { enabled: true },
  });
  scope = (server as unknown as { scope: Scope }).scope;
});

afterAll(async () => {
  await server.dispose();
  await rm(directory, { recursive: true, force: true });
});

const openStore = async (options: JobStateStoreOptions) => (await createJobStateStore(options)).store;

const stores: Array<[string, () => Promise<JobStateStore>]> = [
  ['memory', () => openStore({})],
  ['sqlite', () => openStore({ sqlite: { path: path.join(directory, `${randomUUID()}.sqlite`) } })],
  ['redis', async () => new RedisJobStateStore(fakeRedis(), undefined)],
  ['cloudflare-d1', () => openStore({ type: 'cloudflare-d1', cloudflareD1: { database: createTestD1Database() } })],
  [
    'cloudflare-durable-object',
    () =>
      openStore({
        type: 'cloudflare-durable-object',
        cloudflareDurableObject: { namespace: createTestDurableObjectNamespace() },
      }),
  ],
];

type LostWrite = 'refused' | 'answer lost';

/** Make the next writes of a run's end fail, with `afterFirst` done between the first and the second. */
function loseEndWrites(
  store: JobStateStore,
  lostWrites: readonly LostWrite[],
  afterFirst: (runId: string) => Promise<void> = async () => undefined,
): void {
  if (!store.updateUnfinishedRun) throw new Error('the store has no conditional write');
  const write = store.updateUnfinishedRun.bind(store);
  let endWrites = 0;
  jest.spyOn(store, 'updateUnfinishedRun').mockImplementation(async (runId, updates) => {
    if (!updates.state || !FINISHED_JOB_STATES.has(updates.state)) return write(runId, updates);
    const lost = lostWrites[endWrites++];
    if (lost !== 'refused') {
      const written = await write(runId, updates);
      if (!lost) return written;
    }
    if (endWrites === 1) await afterFirst(runId);
    throw new Error('the connection to the store was lost');
  });
}

describe.each(stores)('the end of a run on the %s store', (_name, open) => {
  let store: JobStateStore;
  let manager: JobExecutionManager;
  let otherServer: JobExecutionManager;

  beforeEach(async () => {
    attempts = 0;
    store = await open();
    manager = new JobExecutionManager(store, scope.logger, undefined, scope);
    otherServer = new JobExecutionManager(store, scope.logger, undefined, scope);
  });

  afterEach(async () => {
    await manager.dispose();
    await otherServer.dispose();
    await store.dispose();
  });

  const runInvoice = async () => {
    const job = scope.jobs?.findByName('invoice');
    if (!job) throw new Error('the job is not registered');
    return (await manager.executeJob(job, {})) as InlineJobResult;
  };

  const runWorkflow = async (name: string) => {
    const workflow = scope.workflows?.findByName(name);
    if (!workflow || !scope.jobs) throw new Error('the workflow is not registered');
    return (await manager.executeWorkflow(workflow, scope.jobs, {})) as InlineJobResult;
  };

  const kinds: Array<[string, () => Promise<InlineJobResult>]> = [
    ['job', runInvoice],
    ['workflow', () => runWorkflow('month-end')],
  ];

  describe.each(kinds)('of a %s', (kind, run) => {
    const readOnlyRun = async () => (await store.listRuns())[0];

    it.each<[string, LostWrite[]]>([
      ['the answer to its write is lost', ['answer lost']],
      ['its write is refused once', ['refused']],
      ['the answers to two writes are lost', ['answer lost', 'answer lost']],
      ['its write is refused, and the answer to the next is lost', ['refused', 'answer lost']],
    ])('is completed for the caller and in the record when %s', async (_case, lostWrites) => {
      loseEndWrites(store, lostWrites);

      const answer = await run();

      expect(answer.state).toBe('completed');
      const record = await store.getRun(answer.runId);
      expect(record).toMatchObject({ state: 'completed', result: JSON.parse(JSON.stringify(answer.result)) });
      expect(record?.error).toBeUndefined();
      expect(answer.logs).toEqual(record?.logs);
      expect(answer.logs).toHaveLength(kind === 'job' ? 2 : 0);
      expect(attempts).toBe(2);
    });

    it('is failed in the record when the store refuses the result twice, and the caller reads why', async () => {
      loseEndWrites(store, ['refused', 'refused']);

      await expect(run()).rejects.toMatchObject({ code: 'JOB_RESULT_NOT_KEPT' });

      const record = await readOnlyRun();
      expect(record).toMatchObject({ state: 'failed', error: { name: 'JobResultNotKeptError' } });
      expect(record).not.toHaveProperty('result');
      expect(attempts).toBe(2);
    });

    it.each<[string, LostWrite[]]>([
      ['one refused write', ['refused']],
      ['two refused writes', ['refused', 'refused']],
    ])('stays cancelled when another server cancels the run before %s is repeated', async (_case, lostWrites) => {
      loseEndWrites(store, lostWrites, (runId) => otherServer.cancel(runId));

      const outcome = await run().then(
        ({ state, result }) => ({ state, result }),
        ({ code }) => ({ code }),
      );

      expect(outcome).toEqual(kind === 'job' ? { code: 'JOB_CANCELLED' } : { state: 'cancelled', result: undefined });
      expect(await readOnlyRun()).toMatchObject({ state: 'cancelled' });
      expect(attempts).toBe(2);
    });

    it.each<[string, LostWrite[]]>([
      ['one answer is lost', ['answer lost']],
      ['two answers are lost', ['answer lost', 'answer lost']],
    ])('stays completed when a cancel is asked for after the write and %s', async (_case, lostWrites) => {
      loseEndWrites(store, lostWrites, async (runId) => store.requestCancel?.(runId));

      const answer = await run();

      expect(answer.state).toBe('completed');
      expect(await store.getRun(answer.runId)).toMatchObject({ state: 'completed' });
    });

    it.each([
      ['interrupted', { state: 'interrupted' as const }],
      ['completed with another result', { state: 'completed' as const, result: { invoice: 99 } }],
    ])("keeps another runner's end, %s, and never answers it as this run's", async (_end, end) => {
      loseEndWrites(store, ['refused', 'refused'], (runId) => store.updateRun(runId, end));

      await expect(run()).rejects.toMatchObject({ code: 'JOB_RESULT_NOT_KEPT' });

      expect(await readOnlyRun()).toMatchObject(end);
      expect(attempts).toBe(2);
    });
  });

  it.each<[string, LostWrite[]]>([
    ['one write', ['answer lost']],
    ['two writes', ['answer lost', 'answer lost']],
  ])("answers a failed workflow's steps when the answer to %s is lost", async (_case, lostWrites) => {
    loseEndWrites(store, lostWrites);

    const answer = await runWorkflow('broken-end');

    expect(answer).toMatchObject({ state: 'failed', result: { state: 'failed' } });
    const record = await store.getRun(answer.runId);
    expect(record).toMatchObject({ state: 'failed', result: JSON.parse(JSON.stringify(answer.result)) });
    expect(attempts).toBe(1);
  });
});
