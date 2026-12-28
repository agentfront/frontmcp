/**
 * E2E: `jobs.store` and `idempotency.store` on a Worker's D1 database and Durable Object.
 *
 * Two isolates of one bundle run in workerd on the same stores. They share the runs, the results of idempotent calls
 * and the leases of `jobs.admission`, and both are stopped and started again between the writes and the reads. A run
 * whose isolate stopped is ended by another one, which runs the cleanup of its job.
 */
import { rm } from '@frontmcp/utils';

import { bundleJobsWorker, JobsWorker, type Isolate, type JobsStoreType } from './helpers/jobs-worker';

const ISOLATES: Isolate[] = ['isolate-1', 'isolate-2'];

interface Report {
  runId: string;
  result: { began: number; ended: number };
}

let bundleDir: string;

beforeAll(async () => {
  bundleDir = await bundleJobsWorker();
}, 170_000);

afterAll(async () => {
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true });
});

describe.each<JobsStoreType>(['cloudflare-d1', 'cloudflare-durable-object'])(
  'jobs and idempotent tools on %s',
  (type) => {
    let worker: JobsWorker;

    beforeAll(async () => {
      worker = await JobsWorker.start(bundleDir, type);
    }, 60_000);

    afterAll(async () => {
      await worker?.dispose();
    });

    async function report(ms: number, isolate: Isolate): Promise<Report> {
      const answer = await worker.callTool('execute_job', { name: 'report', input: { ms } }, { isolate });
      return answer.structuredContent as unknown as Report;
    }

    it('runs one attempt at a time across both isolates, as jobs.admission asks', async () => {
      const reports = await Promise.all(ISOLATES.map((isolate) => report(400, isolate)));

      const [first, second] = reports.map(({ result }) => result).sort((a, b) => a.began - b.began);
      expect(second.began).toBeGreaterThanOrEqual(first.ended);
    });

    it('runs a call once when both isolates get it at the same time', async () => {
      const charge = (isolate: Isolate) =>
        worker.callTool('charge', { amount: 40, ms: 400 }, { isolate, idempotencyKey: 'order-1' });

      const answers = await Promise.all(ISOLATES.map(charge));

      expect(answers.filter((answer) => answer.isError).map((answer) => answer._meta?.['code'])).toEqual([
        'IDEMPOTENCY_KEY_IN_PROGRESS',
      ]);
      expect(await charge('isolate-1')).toMatchObject({ structuredContent: { run: 1 } });
      expect(await charge('isolate-2')).toMatchObject({ structuredContent: { run: 1 } });
    });

    it('ends a run whose result is over the size limit of the store as failed, and keeps that through a restart', async () => {
      const refused = await worker.callTool('execute_job', { name: 'export', input: { length: 9_000_000 } });

      expect(refused).toMatchObject({ isError: true, _meta: { code: 'JOB_RESULT_NOT_KEPT' } });
      const runId = /Run "([^"]+)"/.exec(refused.content?.[0]?.text ?? '')?.[1];
      await worker.restart();
      const kept = await worker.callTool('get_job_status', { runId }, { isolate: 'isolate-2' });
      expect(kept.structuredContent).toMatchObject({
        state: 'failed',
        error: { name: 'JobResultNotKeptError' },
        logs: [],
      });
    }, 60_000);

    it('keeps runs and results through a restart, for the caller who made them', async () => {
      const { runId, result } = await report(10, 'isolate-1');
      const charge = { amount: 70, ms: 0 };
      const own = { isolate: 'isolate-2', idempotencyKey: 'order-2' } as const;
      await worker.callTool('charge', charge, own);

      await worker.restart();

      expect(await worker.callTool('get_job_status', { runId }, own)).toMatchObject({
        structuredContent: { runId, state: 'completed', result },
      });
      expect(await worker.callTool('charge', charge, own)).toMatchObject({
        structuredContent: { run: 1 },
        _meta: { 'frontmcp/idempotency': { replayed: true } },
      });
      const other = { ...own, token: 'other-desk-key' };
      expect(await worker.callTool('get_job_status', { runId }, other)).toMatchObject({
        isError: true,
        _meta: { code: 'JOB_RUN_NOT_FOUND' },
      });
      expect(await worker.callTool('charge', charge, other)).toMatchObject({ structuredContent: { run: 2 } });
    }, 60_000);
  },
);

describe.each<JobsStoreType>(['cloudflare-d1', 'cloudflare-durable-object'])('runs that stopped, on %s', (type) => {
  const HEARTBEAT_ENDS_AFTER_MS = 31_000;
  let worker: JobsWorker;

  beforeAll(async () => {
    worker = await JobsWorker.start(bundleDir, type, { concurrency: 8 });
  }, 60_000);

  afterAll(async () => {
    await worker?.dispose();
  });

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const transcode = (video: string, ms: number, options: { isolate?: Isolate } = {}) =>
    worker.callTool('execute_job', { name: 'transcode', input: { video, ms } }, options);

  const transcoding = async (video: string) => {
    const { structuredContent } = await worker.callTool('transcoding', { video });
    return structuredContent as unknown as { runId: string; cleanups: number };
  };

  /** The run of a video once its job runs. */
  async function runOf(video: string): Promise<string> {
    for (;;) {
      const { runId } = await transcoding(video);
      if (runId) return runId;
      await wait(50);
    }
  }

  async function statusOf(runId: string, isolate: Isolate = 'isolate-1') {
    return (await worker.callTool('get_job_status', { runId }, { isolate })).structuredContent;
  }

  async function cleanupsOf(video: string): Promise<number> {
    await wait(1_000);
    return (await transcoding(video)).cleanups;
  }

  it('end as interrupted with one cleanup, when they are read or another run starts, and a long run goes on', async () => {
    const stopped = ['read', 'unread'].map((video) => transcode(video, 60_000).catch(() => undefined));
    const [read, unread] = [await runOf('read'), await runOf('unread')];
    await worker.restart();
    await Promise.all(stopped);

    // The first run of the isolate ends early, and its request with it
    const early = transcode('early', 1_000);
    await runOf('early');
    const long = transcode('long', HEARTBEAT_ENDS_AFTER_MS + 6_000);
    const longRun = await runOf('long');
    await early;
    expect(await statusOf(read)).toMatchObject({ state: 'running' });

    await wait(HEARTBEAT_ENDS_AFTER_MS);

    await Promise.all([...ISOLATES, ...ISOLATES].map((isolate) => statusOf(read, isolate)));
    expect(await statusOf(read)).toMatchObject({ state: 'interrupted', error: { name: 'JobInterruptedError' } });
    expect(await cleanupsOf('read')).toBe(1);
    expect(await statusOf(longRun, 'isolate-2')).toMatchObject({ state: 'running' });

    await transcode('next', 100, { isolate: 'isolate-2' });
    expect(await cleanupsOf('unread')).toBe(1);
    expect(await statusOf(unread)).toMatchObject({ state: 'interrupted' });

    expect((await long).structuredContent).toMatchObject({ state: 'completed' });
    expect(await cleanupsOf('long')).toBe(0);
  }, 90_000);
});

describe('jobs.admission on a Worker', () => {
  it.each([
    ['memoryMb', { concurrency: 1, memoryMb: 1 }, 'jobs.admission.memoryMb needs a runtime that tells how much'],
    ["scope 'process'", { concurrency: 1, scope: 'process' as const }, "jobs.admission.scope 'process' can't be used"],
  ])(
    'refuses %s at the start',
    async (_option, admission, reason) => {
      const worker = await JobsWorker.start(bundleDir, 'cloudflare-d1', admission);
      try {
        await expect(worker.callTool('execute_job', { name: 'report', input: { ms: 1 } })).rejects.toThrow(reason);
      } finally {
        await worker.dispose();
      }
    },
    30_000,
  );
});
