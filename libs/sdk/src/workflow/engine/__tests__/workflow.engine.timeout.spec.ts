/**
 * A workflow's `timeout` stops the run when it passes, as a cancel does: the running steps' attempts are aborted
 * with `WorkflowTimeoutError`, no step starts after it, and the steps that ended keep their results. It used to be
 * read only before each batch of steps, so a batch that ran past it went on, and a last batch never timed out.
 */
import 'reflect-metadata';

import { App, Job, JobContext, LogLevel, Workflow } from '../../../common';
import { MAX_JOB_TIMER_MS } from '../../../common/metadata/job.metadata';
import type { WorkflowMetadata, WorkflowStep } from '../../../common/metadata/workflow.metadata';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { WorkflowTimeoutError } from '../../../errors/workflow.errors';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import type { JobRegistryInterface } from '../../../job/job.registry';
import { type Scope } from '../../../scope/scope.instance';
import { DEFAULT_WORKFLOW_TIMEOUT_MS, WorkflowEngine } from '../workflow.engine';

const logger = {
  warn: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  verbose: jest.fn(),
} as unknown as ConstructorParameters<typeof WorkflowEngine>[2];

const ran: string[] = [];

@Job({ name: 'quick', inputSchema: {}, outputSchema: {} })
class QuickJob extends JobContext {
  async execute() {
    ran.push('quick');
    return {};
  }
}

/** Runs for 5 s unless its attempt is aborted. */
@Job({ name: 'sleepy', inputSchema: {}, outputSchema: {} })
class SleepyJob extends JobContext {
  async execute() {
    ran.push('sleepy');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      this.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return {};
  }
}

/** Runs until its attempt is aborted. */
@Job({ name: 'hangs', inputSchema: {}, outputSchema: {} })
class HangsJob extends JobContext {
  async execute() {
    await new Promise<void>((resolve) => this.signal?.addEventListener('abort', () => resolve()));
    return {};
  }
}

@Workflow({
  name: 'overruns',
  timeout: 150,
  steps: [
    { id: 'quick', jobName: 'quick' },
    { id: 'sleepy', jobName: 'sleepy', dependsOn: ['quick'] },
  ],
})
class OverrunsWorkflow {}

@App({ id: 'timeouts', name: 'Timeouts', jobs: [QuickJob, SleepyJob, HangsJob], workflows: [OverrunsWorkflow] })
class TimeoutsApp {}

describe('a workflow timeout', () => {
  let server: DirectMcpServer;
  let registry: JobRegistryInterface;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'workflow-engine-timeout', version: '1.0.0' },
      apps: [TimeoutsApp],
      logging: { level: LogLevel.Off },
    });
    const jobs = (server as unknown as { scope: Scope }).scope.jobs;
    if (!jobs) throw new Error('jobs are not enabled');
    registry = jobs;
  });

  afterAll(async () => {
    await server.dispose();
  });

  beforeEach(() => {
    ran.length = 0;
  });

  const run = (steps: WorkflowStep[], timeout: number) =>
    new WorkflowEngine({ name: 'pipeline', steps, timeout } as WorkflowMetadata, registry, logger, {
      authInfo: {},
    }).execute();

  it('stops the last batch when it runs past the timeout', async () => {
    const startedAt = Date.now();

    await expect(run([{ id: 'only', jobName: 'sleepy' }], 100)).rejects.toBeInstanceOf(WorkflowTimeoutError);

    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it('starts no step after the timeout passed in the middle of a batch', async () => {
    await expect(
      run(
        [
          { id: 'slow', jobName: 'sleepy' },
          { id: 'next', jobName: 'quick', dependsOn: ['slow'] },
        ],
        100,
      ),
    ).rejects.toBeInstanceOf(WorkflowTimeoutError);

    expect(ran).toEqual(['sleepy']);
  });

  const runWith = (steps: WorkflowStep[], timeout: number | undefined, defaultWorkflowTimeoutMs?: number) =>
    new WorkflowEngine({ name: 'pipeline', steps, timeout } as WorkflowMetadata, registry, logger, {
      authInfo: {},
      defaultWorkflowTimeoutMs,
    }).execute();

  it('uses jobs.defaultWorkflowTimeoutMs for a workflow that sets no timeout', async () => {
    const error = await runWith([{ id: 'only', jobName: 'sleepy' }], undefined, 100).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(WorkflowTimeoutError);
    expect((error as Error).message).toContain('timed out after 100ms');
  });

  it("lets a workflow's own timeout win over jobs.defaultWorkflowTimeoutMs", async () => {
    const error = await runWith([{ id: 'only', jobName: 'sleepy' }], 120, 60_000).catch((e: unknown) => e);

    expect((error as Error).message).toContain('timed out after 120ms');
  });

  it('sets no limit for a timeout of 0, from the workflow or from jobs.defaultWorkflowTimeoutMs', async () => {
    await expect(runWith([{ id: 'only', jobName: 'quick' }], 0)).resolves.toMatchObject({ state: 'completed' });
    await expect(runWith([{ id: 'only', jobName: 'quick' }], undefined, 0)).resolves.toMatchObject({
      state: 'completed',
    });
  });

  it('stops a step without a timeout at a workflow timeout longer than one timer holds', async () => {
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      const outcome = jest.fn();
      run([{ id: 'only', jobName: 'hangs', timeout: 0 }], thirtyDaysMs).then(outcome, outcome);

      await jest.advanceTimersByTimeAsync(MAX_JOB_TIMER_MS + 1);
      expect(outcome).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(thirtyDaysMs - MAX_JOB_TIMER_MS);
      expect(outcome).toHaveBeenCalledWith(expect.any(WorkflowTimeoutError));
    } finally {
      jest.useRealTimers();
    }
  });

  it('defaults to 10 minutes when neither sets a timeout', () => {
    expect(DEFAULT_WORKFLOW_TIMEOUT_MS).toBe(600_000);
  });

  it('keeps the results of the steps that ended, and why the running one failed', async () => {
    const response = await server.callTool('execute_workflow', { name: 'overruns', background: true });
    const { runId } = response.structuredContent as { runId: string };

    let status: { state: string; stepResults: Record<string, { state: string; error?: { message: string } }> } = {
      state: 'running',
      stepResults: {},
    };
    for (let i = 0; i < 100 && ['pending', 'running'].includes(status.state); i++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      status = (await server.callTool('get_workflow_status', { runId })).structuredContent as typeof status;
    }

    expect(status.state).toBe('failed');
    expect(status.stepResults['quick']?.state).toBe('completed');
    expect(status.stepResults['sleepy']?.state).toBe('failed');
    expect(status.stepResults['sleepy']?.error?.message).toContain('timed out after 150ms');
  });
});
