/** What a failed step leaves: its error for the workflow's own functions, and the error of its result. */
import 'reflect-metadata';

import { App, Job, JobContext, LogLevel } from '../../../common';
import type { WorkflowMetadata } from '../../../common/metadata/workflow.metadata';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import { type Scope } from '../../../scope/scope.instance';
import { WorkflowEngine } from '../workflow.engine';

const logger = { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn(), verbose: jest.fn() };

@Job({ name: 'broken', inputSchema: {}, outputSchema: {} })
class BrokenJob extends JobContext {
  async execute(): Promise<Record<string, never>> {
    throw new Error('no ledger');
  }
}

@App({ id: 'step-errors', name: 'Step errors', jobs: [BrokenJob] })
class StepErrorsApp {}

describe('the error of a failed step', () => {
  const nodeEnv = process.env['NODE_ENV'];
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'workflow-step-error', version: '1.0.0' },
      apps: [StepErrorsApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterEach(() => {
    process.env['NODE_ENV'] = nodeEnv;
  });

  afterAll(async () => {
    await server.dispose();
  });

  it("is given to the workflow's own functions as thrown, and to the run's owner with an error id in production", async () => {
    process.env['NODE_ENV'] = 'production';
    const seen: unknown[] = [];
    const steps = [
      { id: 'ledger', jobName: 'broken', continueOnError: true },
      {
        id: 'after',
        jobName: 'broken',
        dependsOn: ['ledger'],
        condition: (steps: { get(id: string): { error?: unknown } }) => {
          seen.push(steps.get('ledger').error);
          return false;
        },
      },
    ];
    const jobs = (server as unknown as { scope: Scope }).scope.jobs;
    const metadata = { name: 'pipeline', steps } as unknown as WorkflowMetadata;

    const result = await new WorkflowEngine(metadata, jobs as never, logger as never, { authInfo: {} }).execute();

    expect(seen).toEqual([{ name: 'Error', message: 'no ledger' }]);
    expect(result.stepResults['ledger']).toMatchObject({
      state: 'failed',
      error: { name: 'Error', message: expect.stringContaining('error ID') },
    });
  });
});
