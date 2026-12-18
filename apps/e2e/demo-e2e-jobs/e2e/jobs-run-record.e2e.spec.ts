/**
 * E2E: what a job or workflow run keeps, and what its caller sees of it, over HTTP.
 *
 * - A job or workflow with an `id` runs by its `name` too; `list_jobs` and `list_workflows` are in `tools/list`.
 * - A job's `this.runId` is the run's `runId`; its progress reaches the caller under the token it sent, and
 *   `get_job_status` returns it; its logs are kept while it runs, when it fails, and from every attempt.
 * - A workflow run's step results (with a failed step's error) are on the record as steps end; its `timeout`, or the
 *   server's `jobs.defaultWorkflowTimeoutMs`, stops it; a broken step graph is reported at startup; a ready step
 *   starts at once by default (BC2-050) and waits for its batch with `startStepsWhenReady: false`, which a workflow
 *   registered at runtime sets through `register_workflow` and `update_workflow` too.
 */
import { expect, test, type McpTestClient } from '@frontmcp/testing';

interface JobStatus {
  state: string;
  logs: string[];
  progress?: { progress: number; total?: number; message?: string };
}

interface StepStatus {
  state: string;
  outputs?: Record<string, unknown>;
  error?: { message: string; name?: string };
}

interface WorkflowStatus {
  state: string;
  stepResults: Record<string, StepStatus>;
}

const FINISHED = ['completed', 'failed', 'cancelled', 'timed_out', 'interrupted'];

/** The log lines without their timestamps. */
const lines = (logs: string[]) => logs.map((line) => line.replace(/^\[[^\]]+\] /, ''));

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function jobStatus(mcp: McpTestClient, runId: string): Promise<JobStatus> {
  return (await mcp.tools.call('get_job_status', { runId })).json<JobStatus>();
}

async function workflowStatus(mcp: McpTestClient, runId: string): Promise<WorkflowStatus> {
  return (await mcp.tools.call('get_workflow_status', { runId })).json<WorkflowStatus>();
}

async function startInBackground(mcp: McpTestClient, tool: 'execute_job' | 'execute_workflow', name: string) {
  const result = await mcp.tools.call(tool, { name, background: true });
  expect(result).toBeSuccessful();
  return result.json<{ runId: string }>().runId;
}

async function runEvents(mcp: McpTestClient, clear = false): Promise<string[]> {
  return (await mcp.tools.call('run-events', { clear })).json<{ events: string[] }>().events;
}

test.describe('Job and workflow run records E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-jobs/src/main.run-record.ts',
    project: 'demo-e2e-jobs',
    publicMode: true,
  });

  test.describe('finding what to run', () => {
    test('lists list_jobs and list_workflows in tools/list, and the execute tools name them', async ({ mcp }) => {
      const tools = await mcp.tools.list();

      expect(tools).toContainTool('list_jobs');
      expect(tools).toContainTool('list_workflows');
      expect(tools.find((tool) => tool.name === 'execute_job')?.description).toContain('list_jobs');
      expect(tools.find((tool) => tool.name === 'execute_workflow')?.description).toContain('list_workflows');
      const listed = (await mcp.tools.call('list_jobs', {})).json<{ jobs: Array<{ name: string }> }>();
      expect(listed.jobs.map((job) => job.name)).toContain('report-v2');
    });

    test('runs a job with an id by its name, under its id', async ({ mcp }) => {
      const result = await mcp.tools.call('execute_job', { name: 'report' });

      expect(result).toBeSuccessful();
      const { runId, state } = result.json<{ runId: string; state: string }>();
      expect(state).toBe('completed');
      const status = await mcp.tools.call('get_job_status', { runId });
      expect(status.json<{ jobName: string }>().jobName).toBe('report-v2');
    });

    test('runs a workflow with an id by its name, whose step names the job by its name', async ({ mcp }) => {
      const result = await mcp.tools.call('execute_workflow', { name: 'nightly' });

      expect(result).toBeSuccessful();
      expect(result.json()).toMatchObject({
        state: 'completed',
        result: { stepResults: { run: { state: 'completed' } } },
      });
    });
  });

  test.describe('a job run', () => {
    test("gives the job its run's runId as this.runId", async ({ mcp }) => {
      const result = await mcp.tools.call('execute_job', { name: 'whoami' });

      const { runId, result: answer } = result.json<{ runId: string; result: { runId: string } }>();
      expect(answer.runId).toBe(runId);
    });

    test('sends progress to the caller under the progress token it sent', async ({ mcp }) => {
      const progress = mcp.notifications.collectProgress();

      const result = await mcp.tools.call('execute_job', { name: 'halfway' }, { progressToken: 'job-progress-e2e' });

      expect(result).toBeSuccessful();
      const updates = await until(
        async () => progress.all.filter((update) => update.progressToken === 'job-progress-e2e'),
        (found) => found.length > 0,
        5_000,
      );
      expect(updates.map(({ progress: value, total, message }) => ({ value, total, message }))).toEqual([
        { value: 1, total: 2, message: 'halfway' },
      ]);
    });

    test('keeps the progress of a background run, which get_job_status returns', async ({ mcp }) => {
      const runId = await startInBackground(mcp, 'execute_job', 'halfway');

      const status = await until(
        () => jobStatus(mcp, runId),
        (s) => FINISHED.includes(s.state),
      );
      expect(status).toMatchObject({ state: 'completed', progress: { progress: 1, total: 2, message: 'halfway' } });
    });

    test('keeps the logs of a run that failed', async ({ mcp }) => {
      const runId = await startInBackground(mcp, 'execute_job', 'fails');

      const status = await until(
        () => jobStatus(mcp, runId),
        (s) => FINISHED.includes(s.state),
      );
      expect(status.state).toBe('failed');
      expect(lines(status.logs)).toEqual(['about to fail']);
    });

    test('keeps the logs of every attempt of a retried run, in the answer and on the record', async ({ mcp }) => {
      const result = await mcp.tools.call('execute_job', { name: 'flaky' });

      const { runId, logs } = result.json<{ runId: string; logs: string[] }>();
      expect(lines(logs)).toEqual(['attempt 1', 'attempt 2']);
      expect(lines((await jobStatus(mcp, runId)).logs)).toEqual(['attempt 1', 'attempt 2']);
    });

    test('does not retry a run whose tool failed on a tool it called with input it refuses', async ({ mcp }) => {
      const runId = await startInBackground(mcp, 'execute_job', 'ticket-digest');

      const status = await until(
        () => jobStatus(mcp, runId),
        (s) => FINISHED.includes(s.state),
      );
      expect(status.state).toBe('failed');
      expect(lines(status.logs)).toEqual(['attempt 1']);
    });

    test('shows the logs of a run while it runs', async ({ mcp }) => {
      const runId = await startInBackground(mcp, 'execute_job', 'gated');
      try {
        const running = await until(
          () => jobStatus(mcp, runId),
          (s) => s.logs.length > 0,
          5_000,
        );
        expect(running.state).toBe('running');
        expect(lines(running.logs)).toEqual(['started']);
      } finally {
        await mcp.tools.call('open-gate', {});
      }
      const ended = await until(
        () => jobStatus(mcp, runId),
        (s) => FINISHED.includes(s.state),
      );
      expect(ended.state).toBe('completed');
    });
  });

  test.describe('a workflow run', () => {
    test('keeps each step on the record as it ends, with why a failed step failed', async ({ mcp }) => {
      const result = await mcp.tools.call('execute_workflow', { name: 'breaks' });
      const { runId } = result.json<{ runId: string }>();

      const status = await workflowStatus(mcp, runId);
      expect(status.state).toBe('failed');
      expect(status.stepResults).toEqual({
        count: { state: 'completed', outputs: { count: 3 } },
        broken: { state: 'failed', outputs: {}, error: { name: 'Error', message: 'broken step' } },
        after: { state: 'skipped', outputs: {} },
      });
    });

    test('stops at its timeout, keeping the steps that ended and why the running one failed', async ({ mcp }) => {
      await runEvents(mcp, true);
      const startedAt = Date.now();
      const runId = await startInBackground(mcp, 'execute_workflow', 'overruns');

      const status = await until(
        () => workflowStatus(mcp, runId),
        (s) => FINISHED.includes(s.state),
      );
      // The sleepy step would run 5 s
      expect(Date.now() - startedAt).toBeLessThan(4_000);
      expect(status.state).toBe('failed');
      expect(status.stepResults['quick']?.state).toBe('completed');
      expect(status.stepResults['sleepy']).toMatchObject({
        state: 'failed',
        error: { message: expect.stringContaining('timed out after 300ms') },
      });
      expect(await runEvents(mcp, true)).toEqual(['quick ended', 'sleepy aborted']);
    });

    test("stops a workflow that sets no timeout at the server's jobs.defaultWorkflowTimeoutMs", async ({ mcp }) => {
      const runId = await startInBackground(mcp, 'execute_workflow', 'server-default-timeout');

      const status = await until(
        () => workflowStatus(mcp, runId),
        (s) => FINISHED.includes(s.state),
      );
      expect(status.state).toBe('failed');
      expect(status.stepResults['sleepy']?.error?.message).toContain('timed out after 1000ms');
    });

    test("runs a workflow whose own timeout is 0 past the server's default", async ({ mcp }) => {
      const result = await mcp.tools.call('execute_workflow', { name: 'no-limit' });

      expect(result).toBeSuccessful();
      expect(result.json()).toMatchObject({ state: 'completed' });
    });

    test('runs a workflow whose timeout is longer than one timer holds, its step without a timeout', async ({
      mcp,
    }) => {
      await runEvents(mcp, true);

      const result = await mcp.tools.call('execute_workflow', { name: 'thirty-day-limit' });

      expect(result.json()).toMatchObject({ state: 'completed' });
      expect(await runEvents(mcp, true)).toEqual(['sleepy ended']);
    });

    test('reports a workflow whose steps every run fails on when the server starts', async ({ mcp, server }) => {
      expect(server.getLogs().join('\n')).toContain(
        'Workflow "dangling" fails every run: Step "a" depends on unknown step "missing"',
      );

      const result = await mcp.tools.call('execute_workflow', { name: 'dangling' });
      expect(result).toBeError();
    });

    test('by default starts a step as soon as its dependency ended, without a warning', async ({ mcp, server }) => {
      await runEvents(mcp, true);

      const result = await mcp.tools.call('execute_workflow', { name: 'eager' });

      expect(result.json()).toMatchObject({ state: 'completed' });
      expect(await runEvents(mcp, true)).toEqual(['quick ended', 'follow started', 'sleepy ended']);
      expect(server.getLogs().join('\n')).not.toContain('startStepsWhenReady');
    });

    test('with startStepsWhenReady: false starts a step its batch made ready once the whole batch ended', async ({
      mcp,
      server,
    }) => {
      await runEvents(mcp, true);

      await mcp.tools.call('execute_workflow', { name: 'batched' });

      expect(await runEvents(mcp, true)).toEqual(['quick ended', 'sleepy ended', 'follow started']);
      expect(server.getLogs().join('\n')).not.toContain('startStepsWhenReady');
    });
  });
});

test.describe('Scheduling of a workflow registered at runtime E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-jobs/src/main.run-record.ts',
    project: 'demo-e2e-jobs',
    publicMode: true,
    env: { JOBS_ALLOW_DYNAMIC_REGISTRATION: 'true' },
  });

  const readySteps = [
    { id: 'slow', jobName: 'sleepy', input: { ms: 600 } },
    { id: 'quick', jobName: 'quick' },
    { id: 'follow', jobName: 'follow', dependsOn: ['quick'] },
  ];

  test('runs batches with register_workflow startStepsWhenReady: false, and eagerly once updated to true', async ({
    mcp,
  }) => {
    const registered = await mcp.tools.call('register_workflow', {
      name: 'runtime-batched',
      steps: readySteps,
      startStepsWhenReady: false,
    });
    expect(registered).toBeSuccessful();
    await runEvents(mcp, true);

    await mcp.tools.call('execute_workflow', { name: 'runtime-batched' });
    expect(await runEvents(mcp, true)).toEqual(['quick ended', 'sleepy ended', 'follow started']);

    expect(
      await mcp.tools.call('update_workflow', { name: 'runtime-batched', startStepsWhenReady: true }),
    ).toBeSuccessful();
    await mcp.tools.call('execute_workflow', { name: 'runtime-batched' });
    expect(await runEvents(mcp, true)).toEqual(['quick ended', 'follow started', 'sleepy ended']);
  });
});

test.describe('Job progress for a 2026-07-28 client E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-jobs/src/main.run-record.ts',
    project: 'demo-e2e-jobs',
    publicMode: true,
    protocolVersion: '2026-07-28',
  });

  test("sends progress on the call's own stream, under the token it sent", async ({ mcp }) => {
    const progress = mcp.notifications.collectProgress();

    const result = await mcp.tools.call('execute_job', { name: 'halfway' }, { progressToken: 'job-progress-2026' });

    expect(result).toBeSuccessful();
    expect(
      progress.all
        .filter((update) => update.progressToken === 'job-progress-2026')
        .map(({ progress: value, total, message }) => ({ value, total, message })),
    ).toEqual([{ value: 1, total: 2, message: 'halfway' }]);
  });
});
