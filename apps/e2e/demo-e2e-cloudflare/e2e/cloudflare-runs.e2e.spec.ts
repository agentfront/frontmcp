/**
 * E2E: background tasks, jobs and workflows of a Worker, each run in a Durable Object of its own.
 *
 * Two isolates of one bundle run in workerd on the same stores and the same objects. A run goes on after the answer of
 * its call; workerd is stopped in the middle of a run and started again.
 */
import { rm } from '@frontmcp/utils';

import { bundleRunsWorker, pause, RunsWorker, type RunsStoreType } from './helpers/runs-worker';

let bundleDir: string;

beforeAll(async () => {
  bundleDir = await bundleRunsWorker();
}, 170_000);

afterAll(async () => {
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true });
});

describe.each<RunsStoreType>(['cloudflare-d1', 'cloudflare-durable-object'])(
  'background runs with their records on %s',
  (type) => {
    let worker: RunsWorker;

    beforeAll(async () => {
      worker = await RunsWorker.start(bundleDir, type);
    }, 60_000);

    afterAll(async () => {
      await worker?.dispose();
    });

    it('runs a tool after the answer of its call, and answers its result on another isolate', async () => {
      const calledAt = Date.now();
      const taskId = await worker.startTask('export', { key: 'after', ms: 3000 });
      const answeredAfter = Date.now() - calledAt;

      const task = await worker.settledTask(taskId, { isolate: 'isolate-2' });

      expect(answeredAfter).toBeLessThan(3000);
      expect(task).toMatchObject({ status: 'completed', result: { structuredContent: { run: 1 } } });
      const { began, ended } = task.result?.structuredContent as { began: number; ended: number };
      expect(ended - began).toBeGreaterThanOrEqual(2900);
    });

    it('answers a task to its owner only', async () => {
      const taskId = await worker.startTask('export', { key: 'owner', ms: 10 });
      await worker.settledTask(taskId);

      for (const method of ['tasks/get', 'tasks/cancel']) {
        expect((await worker.rpc(method, { taskId }, { token: 'other-desk-key' })).error).toMatchObject({
          code: -32602,
        });
      }
    });

    it('is stopped by a cancel on another isolate', async () => {
      const taskId = await worker.startTask('export', { key: 'cancelled', ms: 60_000 });
      await worker.untilRan('cancelled');

      await worker.rpc('tasks/cancel', { taskId }, { isolate: 'isolate-2' });

      expect(await worker.task(taskId)).toMatchObject({ status: 'cancelled' });
      expect(await worker.runsOf('cancelled')).toBe(1);
    });

    it('ends as failed, and is not run again, when the runtime is stopped in the middle', async () => {
      const taskId = await worker.startTask('export', { key: 'killed', ms: 60_000 });
      await worker.untilRan('killed');

      await worker.restart();
      const task = await worker.settledTask(taskId);

      expect(task).toMatchObject({
        status: 'failed',
        statusMessage: 'The platform ended the run before it finished. The task is not run again.',
      });
      expect(await worker.runsOf('killed')).toBe(1);
    }, 60_000);

    it('asks its client for input, and goes on from the answer after a restart', async () => {
      const taskId = await worker.startTask('book', { room: 'Cedar' });
      const waiting = await worker.settledTask(taskId);
      expect(waiting.status).toBe('input_required');
      const [question] = Object.keys(waiting.inputRequests ?? {});

      await worker.restart();
      const inputResponses = { [question]: { action: 'accept', content: { nights: 2 } } };
      expect((await worker.rpc('tasks/update', { taskId, inputResponses })).error).toBeUndefined();

      expect(await worker.settledTask(taskId)).toMatchObject({
        status: 'completed',
        result: { structuredContent: { booked: 'Cedar for 2 nights' } },
      });
    }, 60_000);

    it('holds the concurrency limit of a tool over the objects that run it', async () => {
      const taskIds = await Promise.all(
        (['isolate-1', 'isolate-2'] as const).map((isolate) =>
          worker.startTask('print', { key: isolate, ms: 1000 }, { isolate }),
        ),
      );

      const tasks = await Promise.all(taskIds.map((taskId) => worker.settledTask(taskId)));

      const [first, second] = tasks
        .map((task) => task.result?.structuredContent as { began: number; ended: number })
        .sort((a, b) => a.began - b.began);
      expect(second.began).toBeGreaterThanOrEqual(first.ended);
    }, 60_000);

    it('ends as failed when its result is over the size limit of the store', async () => {
      const taskId = await worker.startTask('dump', { length: 9_000_000 });

      expect(await worker.settledTask(taskId)).toMatchObject({
        status: 'failed',
        statusMessage: expect.stringContaining('its result could not be kept'),
      });
    });

    it('runs a job after the answer of its call with its retries, and answers its result on another isolate', async () => {
      const runId = await worker.startRun('report', { key: 'job', ms: 500, failures: 1 });

      const run = await worker.endedRun(runId, { isolate: 'isolate-2' });

      expect(run).toMatchObject({
        state: 'completed',
        result: { attempt: 2 },
        logs: [expect.stringMatching(/attempt 1 of job$/), expect.stringMatching(/attempt 2 of job$/)],
      });
      const answer = await worker.callTool('get_job_status', { runId }, { token: 'other-desk-key' });
      expect(answer?.isError).toBe(true);
    });

    it('runs the steps of a workflow in the background', async () => {
      const runId = await worker.startRun('month-end', { key: 'workflow', ms: 300 }, 'execute_workflow');

      expect(await worker.endedRun(runId)).toMatchObject({ state: 'completed' });
      expect(await worker.runsOf('workflow')).toBe(2);
    });

    it('stops a job that another isolate cancels', async () => {
      const runId = await worker.startRun('report', { key: 'job-cancelled', ms: 60_000 });
      await worker.untilRan('job-cancelled');

      await worker.callTool('cancel_job', { runId }, { isolate: 'isolate-2' });

      await worker.untilRan('job-cancelled:cleanup');
      expect(await worker.statusOfRun(runId)).toMatchObject({ state: 'cancelled' });
      expect(await worker.runsOf('job-cancelled')).toBe(1);
    });

    it('interrupts a job, cleans it up once and does not run it again when the runtime is stopped in the middle', async () => {
      const runId = await worker.startRun('report', { key: 'job-killed', ms: 60_000 });
      await worker.untilRan('job-killed');

      await worker.restart();
      const run = await worker.endedRun(runId);

      expect(run).toMatchObject({ state: 'interrupted' });
      await worker.untilRan('job-killed:cleanup');
      await pause(1500);
      expect(await worker.runsOf('job-killed:cleanup')).toBe(1);
      expect(await worker.runsOf('job-killed')).toBe(1);
    }, 60_000);

    it('writes no access token into the log', () => {
      expect(worker.log.join('')).not.toContain('desk-key');
    });
  },
);
