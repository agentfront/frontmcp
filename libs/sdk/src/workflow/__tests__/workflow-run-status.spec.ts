/**
 * `get_workflow_status` returns each step's result from the run record, as the step ends: its job, state, outputs,
 * error, and when it started and ended. The record's `stepResults` used to stay `{}` for the whole run, while the
 * steps' results were only inside the run's `result`.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, Job, JobContext, LogLevel, Workflow } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { jobExecutionManagerOf } from '../../job/job-run-access';
import { type Scope } from '../../scope/scope.instance';

let releaseGate: () => void = () => undefined;

@Job({ name: 'count', inputSchema: {}, outputSchema: { count: z.number() } })
class CountJob extends JobContext {
  async execute() {
    return { count: 3 };
  }
}

@Job({ name: 'gate', inputSchema: {}, outputSchema: {} })
class GateJob extends JobContext {
  async execute() {
    await new Promise<void>((resolve) => (releaseGate = resolve));
    return {};
  }
}

@Job({ name: 'broken', inputSchema: {}, outputSchema: {} })
class BrokenJob extends JobContext {
  async execute(): Promise<Record<string, never>> {
    throw new Error('broken step');
  }
}

@Workflow({
  name: 'gated',
  steps: [
    { id: 'count', jobName: 'count' },
    { id: 'gate', jobName: 'gate', dependsOn: ['count'] },
  ],
})
class GatedWorkflow {}

@Workflow({
  name: 'breaks',
  steps: [
    { id: 'count', jobName: 'count' },
    { id: 'broken', jobName: 'broken', dependsOn: ['count'] },
    { id: 'after', jobName: 'count', dependsOn: ['broken'] },
  ],
})
class BreaksWorkflow {}

@App({ id: 'status', name: 'Status', jobs: [CountJob, GateJob, BrokenJob], workflows: [GatedWorkflow, BreaksWorkflow] })
class StatusApp {}

interface StepStatus {
  state: string;
  outputs?: Record<string, unknown>;
  error?: { message: string; name?: string };
}

describe('get_workflow_status step results', () => {
  let server: DirectMcpServer;
  let scope: Scope;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'workflow-run-status', version: '1.0.0' },
      apps: [StatusApp],
      logging: { level: LogLevel.Off },
    });
    scope = (server as unknown as { scope: Scope }).scope;
  });

  afterAll(async () => {
    await server.dispose();
  });

  async function status(runId: string) {
    const response = await server.callTool('get_workflow_status', { runId });
    return response.structuredContent as { state: string; stepResults: Record<string, StepStatus> };
  }

  async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
    for (let i = 0; i < 100; i++) {
      const value = await read();
      if (done(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('timed out waiting');
  }

  it('shows the steps that ended while the run goes on, then all of them', async () => {
    const started = await server.callTool('execute_workflow', { name: 'gated', background: true });
    const { runId } = started.structuredContent as { runId: string };

    const running = await waitFor(
      () => status(runId),
      (s) => s.stepResults['count'] !== undefined,
    );
    expect(running.state).toBe('running');
    expect(running.stepResults).toEqual({ count: { state: 'completed', outputs: { count: 3 } } });

    releaseGate();
    const ended = await waitFor(
      () => status(runId),
      (s) => s.state === 'completed',
    );
    expect(ended.stepResults).toEqual({
      count: { state: 'completed', outputs: { count: 3 } },
      gate: { state: 'completed', outputs: {} },
    });
  });

  it('keeps the steps of a failed run, with why the failed one failed', async () => {
    const response = await server.callTool('execute_workflow', { name: 'breaks' });
    const { runId } = response.structuredContent as { runId: string };

    const ended = await status(runId);
    expect(ended.state).toBe('failed');
    expect(ended.stepResults).toEqual({
      count: { state: 'completed', outputs: { count: 3 } },
      broken: { state: 'failed', outputs: {}, error: { name: 'Error', message: 'broken step' } },
      after: { state: 'skipped', outputs: {} },
    });
  });

  it('keeps each step with its job and when it started and ended on the run record', async () => {
    const response = await server.callTool('execute_workflow', { name: 'breaks' });
    const { runId } = response.structuredContent as { runId: string };

    const record = (await jobExecutionManagerOf(scope)?.getStatus(runId)) as unknown as {
      stepResults: Record<string, { jobName: string; startedAt: number; completedAt: number }>;
    };
    expect(record.stepResults['broken']).toMatchObject({ jobName: 'broken' });
    for (const step of Object.values(record.stepResults)) {
      expect(step.completedAt).toBeGreaterThanOrEqual(step.startedAt);
    }
  });

  it('answers an unknown run with a public message, the same in production, so no error id tells runs apart', async () => {
    const originalNodeEnv = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    try {
      const failure = (await server
        .callTool('get_workflow_status', { runId: 'no-such-run' })
        .catch((e: unknown) => e)) as {
        message?: string;
        getPublicMessage?: () => string;
      };
      const second = (await server
        .callTool('get_workflow_status', { runId: 'no-such-run' })
        .catch((e: unknown) => e)) as {
        getPublicMessage?: () => string;
      };

      expect(failure.getPublicMessage?.()).toBe('Run "no-such-run" not found');
      expect(second.getPublicMessage?.()).toBe(failure.getPublicMessage?.());
    } finally {
      if (originalNodeEnv === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = originalNodeEnv;
    }
  });
});
