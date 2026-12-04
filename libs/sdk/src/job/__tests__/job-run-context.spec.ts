/**
 * What a running job sees of its run.
 *
 * - `this.runId` is the id of the stored run (`execute_job`'s `runId`); a workflow step's is its workflow run's. It
 *   used to be a fresh id of its own, which matched nothing.
 * - `this.progress()` notifies the caller of an inline run under the progress token it sent: on the call's own
 *   stream for a 2026-07-28 client, to the session otherwise. It used to send to the session only, with the job's
 *   name as the token, so a 2026-07-28 client got nothing. A background run's progress is kept on the run, which
 *   `get_job_status` now serves too.
 * - The run keeps every line the job logs: while it runs, when it fails, and from every attempt of a retried run.
 *   Only a completed attempt's lines used to be kept, and a retried run kept only its last attempt's.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Job, JobContext, LogLevel, Workflow } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { NotificationService } from '../../notification';
import { type Scope } from '../../scope/scope.instance';
import { jobExecutionManagerOf } from '../job-run-access';

@Job({ name: 'whoami', inputSchema: {}, outputSchema: { runId: z.string() } })
class WhoAmIJob extends JobContext {
  async execute() {
    return { runId: this.runId };
  }
}

@Job({ name: 'halfway', inputSchema: {}, outputSchema: { sent: z.boolean() } })
class HalfwayJob extends JobContext {
  async execute() {
    return { sent: await this.progress(1, 2, 'halfway') };
  }
}

@Job({ name: 'fails', inputSchema: {}, outputSchema: {} })
class FailsJob extends JobContext {
  async execute(): Promise<Record<string, never>> {
    this.log('about to fail');
    throw new Error('broken');
  }
}

@Job({ name: 'flaky', inputSchema: {}, outputSchema: { attempt: z.number() }, retry: { maxAttempts: 2, backoffMs: 0 } })
class FlakyJob extends JobContext {
  async execute() {
    this.log(`attempt ${this.attempt}`);
    if (this.attempt === 1) throw new Error('first attempt fails');
    return { attempt: this.attempt };
  }
}

let releaseSlow: () => void = () => undefined;

@Job({ name: 'slow', inputSchema: {}, outputSchema: {} })
class SlowJob extends JobContext {
  async execute() {
    this.log('started');
    await new Promise<void>((resolve) => (releaseSlow = resolve));
    return {};
  }
}

@Workflow({ name: 'whoami-flow', steps: [{ id: 'ask', jobName: 'whoami' }] })
class WhoAmIWorkflow {}

@App({
  id: 'runs',
  name: 'Runs',
  jobs: [WhoAmIJob, HalfwayJob, FailsJob, FlakyJob, SlowJob],
  workflows: [WhoAmIWorkflow],
})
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

  describe('the run logs', () => {
    const lines = (logs: unknown) => (logs as string[]).map((line) => line.replace(/^\[[^\]]+\] /, ''));

    async function status(runId: string) {
      const response = await server.callTool('get_job_status', { runId });
      return response.structuredContent as { state: string; logs: string[] };
    }

    it('keeps the lines of a run that failed', async () => {
      const started = await server.callTool('execute_job', { name: 'fails', background: true });
      const { runId } = started.structuredContent as { runId: string };
      await waitForRun(runId);

      expect(lines((await status(runId)).logs)).toEqual(['about to fail']);
    });

    it('keeps the lines of every attempt of a retried run, and answers them inline', async () => {
      const response = await server.callTool('execute_job', { name: 'flaky' });
      const { runId, logs } = response.structuredContent as { runId: string; logs: string[] };

      expect(lines(logs)).toEqual(['attempt 1', 'attempt 2']);
      expect(lines((await status(runId)).logs)).toEqual(['attempt 1', 'attempt 2']);
    });

    it('shows the lines of a run while it runs', async () => {
      const started = await server.callTool('execute_job', { name: 'slow', background: true });
      const { runId } = started.structuredContent as { runId: string };
      try {
        let seen: string[] = [];
        for (let i = 0; i < 100 && seen.length === 0; i++) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          seen = lines((await status(runId)).logs);
        }
        expect(seen).toEqual(['started']);
        expect((await status(runId)).state).toBe('running');
      } finally {
        releaseSlow();
      }
      await waitForRun(runId);
      expect(lines((await status(runId)).logs)).toEqual(['started']);
    });
  });

  describe('this.progress(), before protocol 2026-07-28', () => {
    let sent: jest.SpyInstance;

    beforeEach(() => {
      sent = jest.spyOn(NotificationService.prototype, 'sendProgressNotification');
    });

    afterEach(() => {
      sent.mockRestore();
    });

    function halfway() {
      const job = scope.jobs?.findByName('halfway');
      if (!job) throw new Error('no halfway job');
      return job;
    }

    it("notifies an inline run's caller under its progress token and request id", async () => {
      const manager = jobExecutionManagerOf(scope);
      const run = await manager?.executeJob(
        halfway(),
        {},
        {
          sessionId: 'session-1',
          authInfo: { sessionId: 'session-1' },
          progressTarget: { token: 'tok-1', requestId: 7 },
        },
      );

      expect(sent.mock.calls).toEqual([['session-1', 'tok-1', 1, 2, 'halfway', 7]]);
      expect(run).toMatchObject({ state: 'completed' });
    });

    it('keeps the progress of a background run on the run, where get_job_status reads it', async () => {
      const started = await server.callTool('execute_job', { name: 'halfway', background: true });
      const { runId } = started.structuredContent as { runId: string };
      await waitForRun(runId);

      expect(sent).not.toHaveBeenCalled();
      const status = await server.callTool('get_job_status', { runId });
      expect(status.structuredContent).toMatchObject({ progress: { progress: 1, total: 2, message: 'halfway' } });
    });

    it('sends nothing for a background run started with a progress token, whose call has ended', async () => {
      const manager = jobExecutionManagerOf(scope);
      const started = await manager?.executeJob(
        halfway(),
        {},
        {
          background: true,
          sessionId: 'session-1',
          authInfo: { sessionId: 'session-1' },
          progressTarget: { token: 'tok-2' },
        },
      );
      await waitForRun((started as { runId: string }).runId);

      expect(sent).not.toHaveBeenCalled();
    });
  });
});

describe('this.progress() with a 2026-07-28 client', () => {
  let fetchServer: TestFetchServer;

  beforeAll(async () => {
    fetchServer = await createTestFetchServer({ info: { name: 'job-progress', version: '1.0.0' }, apps: [RunsApp] });
  });

  it('sends a notifications/progress on the call stream under the token the client sent', async () => {
    const { message, notifications } = await rpc20260728(
      fetchServer.handler,
      'tools/call',
      { name: 'execute_job', arguments: { name: 'halfway' } },
      { meta: { progressToken: 'tok-3' } },
    );

    expect(message.result?.['isError']).not.toBe(true);
    expect(notifications.filter((n) => n.method === 'notifications/progress').map((n) => n.params)).toEqual([
      { progressToken: 'tok-3', progress: 1, total: 2, message: 'halfway' },
    ]);
  });

  it('sends nothing when the client sent no progress token', async () => {
    const { notifications } = await rpc20260728(fetchServer.handler, 'tools/call', {
      name: 'execute_job',
      arguments: { name: 'halfway' },
    });

    expect(notifications.filter((n) => n.method === 'notifications/progress')).toEqual([]);
  });
});
