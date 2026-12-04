/**
 * By default a step starts as soon as its dependencies are done (BC2-050). With `startStepsWhenReady: false` the
 * steps that are ready together run as a batch, so a step that one of them makes ready waits for the whole batch,
 * however long its other steps take, as in 1.x, with no warning.
 */
import 'reflect-metadata';

import { App, Job, JobContext, LogLevel } from '../../../common';
import type { WorkflowMetadata, WorkflowStep } from '../../../common/metadata/workflow.metadata';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import type { JobRegistryInterface } from '../../../job/job.registry';
import { type Scope } from '../../../scope/scope.instance';
import { WorkflowEngine } from '../workflow.engine';

const events: string[] = [];

@Job({ name: 'slow', inputSchema: {}, outputSchema: {} })
class SlowJob extends JobContext {
  async execute() {
    await new Promise((resolve) => setTimeout(resolve, 200));
    events.push('slow ended');
    return {};
  }
}

@Job({ name: 'fast', inputSchema: {}, outputSchema: {} })
class FastJob extends JobContext {
  async execute() {
    events.push('fast ended');
    return {};
  }
}

@Job({ name: 'follow', inputSchema: {}, outputSchema: {} })
class FollowJob extends JobContext {
  async execute() {
    events.push('follow started');
    return {};
  }
}

@App({ id: 'ready', name: 'Ready', jobs: [SlowJob, FastJob, FollowJob] })
class ReadyApp {}

const steps: WorkflowStep[] = [
  { id: 'slow', jobName: 'slow' },
  { id: 'fast', jobName: 'fast' },
  { id: 'follow', jobName: 'follow', dependsOn: ['fast'] },
];

describe('WorkflowEngine and steps that become ready during a batch', () => {
  let server: DirectMcpServer;
  let registry: JobRegistryInterface;
  let logger: ConstructorParameters<typeof WorkflowEngine>[2];
  let warn: jest.Mock;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'workflow-start-when-ready', version: '1.0.0' },
      apps: [ReadyApp],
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
    events.length = 0;
    warn = jest.fn();
    logger = {
      warn,
      error: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
      verbose: jest.fn(),
    } as unknown as typeof logger;
  });

  const run = (metadata: Partial<WorkflowMetadata>) =>
    new WorkflowEngine({ steps, ...metadata } as WorkflowMetadata, registry, logger, { authInfo: {} }).execute();

  it('by default starts the step as soon as its dependencies are done, without a warning', async () => {
    const result = await run({ name: 'eager' });

    expect(result.state).toBe('completed');
    expect(events).toEqual(['fast ended', 'follow started', 'slow ended']);
    expect(result.stepResults['follow']?.state).toBe('completed');
    expect(warn).not.toHaveBeenCalled();
  });

  it('by default keeps to maxConcurrency', async () => {
    const result = await run({ name: 'eager-one', maxConcurrency: 1 });

    expect(result.state).toBe('completed');
    expect(events).toEqual(['slow ended', 'fast ended', 'follow started']);
  });

  it('with startStepsWhenReady: false starts a step its batch made ready only once the whole batch ended', async () => {
    const result = await run({ name: 'batched', startStepsWhenReady: false });

    expect(result.state).toBe('completed');
    expect(events).toEqual(['fast ended', 'slow ended', 'follow started']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not warn when no step waits', async () => {
    await run({
      name: 'chain',
      steps: [
        { id: 'a', jobName: 'fast' },
        { id: 'b', jobName: 'follow', dependsOn: ['a'] },
      ],
    });

    expect(warn).not.toHaveBeenCalled();
  });
});
