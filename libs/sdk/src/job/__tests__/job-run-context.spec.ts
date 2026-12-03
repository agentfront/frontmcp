/**
 * What a running job sees of its run.
 *
 * - `this.runId` is the id of the stored run (`execute_job`'s `runId`); a workflow step's is its workflow run's. It
 *   used to be a fresh id of its own, which matched nothing.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, Job, JobContext, LogLevel, Workflow } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { jobExecutionManagerOf } from '../job-run-access';

@Job({ name: 'whoami', inputSchema: {}, outputSchema: { runId: z.string() } })
class WhoAmIJob extends JobContext {
  async execute() {
    return { runId: this.runId };
  }
}

@Workflow({ name: 'whoami-flow', steps: [{ id: 'ask', jobName: 'whoami' }] })
class WhoAmIWorkflow {}

@App({ id: 'runs', name: 'Runs', jobs: [WhoAmIJob], workflows: [WhoAmIWorkflow] })
class RunsApp {}

describe('a job run, as its job sees it', () => {
  let server: DirectMcpServer;
  let scope: Scope;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'job-run-context', version: '1.0.0' },
      apps: [RunsApp],
      logging: { level: LogLevel.Off },
    });
    scope = (server as unknown as { scope: Scope }).scope;
  });

  afterAll(async () => {
    await server.dispose();
  });

  async function waitForRun(runId: string) {
    const manager = jobExecutionManagerOf(scope);
    for (let i = 0; i < 100; i++) {
      const record = await manager?.getStatus(runId);
      if (record && ['completed', 'failed'].includes(record.state)) return record;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`run ${runId} did not end`);
  }

  describe('this.runId', () => {
    it('is the runId execute_job answers, inline', async () => {
      const response = await server.callTool('execute_job', { name: 'whoami' });
      const { runId, result } = response.structuredContent as { runId: string; result: { runId: string } };

      expect(result.runId).toBe(runId);
    });

    it('is the runId execute_job answers, in the background', async () => {
      const response = await server.callTool('execute_job', { name: 'whoami', background: true });
      const { runId } = response.structuredContent as { runId: string };

      const record = await waitForRun(runId);
      expect(record.result).toEqual({ runId });
    });

    it("is a workflow step's workflow run id", async () => {
      const response = await server.callTool('execute_workflow', { name: 'whoami-flow' });
      const { runId, result } = response.structuredContent as {
        runId: string;
        result: { stepResults: Record<string, { outputs: { runId: string } }> };
      };

      expect(result.stepResults['ask']?.outputs.runId).toBe(runId);
    });
  });
});
