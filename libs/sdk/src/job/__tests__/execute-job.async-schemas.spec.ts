/**
 * A job's `inputSchema` and `outputSchema` may validate asynchronously (a Standard Schema's `validate` may return a
 * Promise). The attempt awaits the output check, a hook's answer included, and a cancel, a shutdown or the attempt's
 * timeout ends the wait for an input validator that never settles.
 */
import 'reflect-metadata';

import * as v from 'valibot';

import { z } from '@frontmcp/lazy-zod';

import { App, Job, JobContext, LogLevel, Plugin, type FlowCtxOf } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { InvalidOutputError, JobCancelledError, JobTimeoutError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { JobHook } from '../../index';
import { type Scope } from '../../scope/scope.instance';
import { type JobExecutionManager } from '../execution/job-execution.manager';
import { runJobAttemptFlow } from '../job-attempt';

const hoursJsonSchema = { type: 'object', properties: { hours: { type: 'number' } }, required: ['hours'] };
const doubledHours = v.objectAsync({
  hours: v.pipeAsync(
    v.number(),
    v.transformAsync(async (hours) => hours * 2),
  ),
});

/** An input schema whose validator never settles. */
const stuckInput = {
  '~standard': { version: 1 as const, vendor: 'stuck', validate: () => new Promise<never>(() => undefined) },
};

let doubledRuns = 0;

@Job({
  name: 'doubled_job',
  inputSchema: { wrong: z.boolean().optional() },
  outputSchema: doubledHours,
  outputJsonSchema: hoursJsonSchema,
  retry: { maxAttempts: 3, backoffMs: 1 },
})
class DoubledJob extends JobContext {
  async execute(input: { wrong?: boolean }) {
    doubledRuns++;
    return { hours: input.wrong ? 'a day' : 12 } as never;
  }
}

@Job({
  name: 'answered_job',
  inputSchema: {},
  outputSchema: doubledHours,
  outputJsonSchema: hoursJsonSchema,
  retry: { maxAttempts: 3, backoffMs: 1 },
})
class AnsweredJob extends JobContext {
  async execute() {
    doubledRuns++;
    return { hours: 1 };
  }
}

@Job({ name: 'stuck_job', inputSchema: stuckInput, inputJsonSchema: { type: 'object' }, outputSchema: {} })
class StuckJob extends JobContext {
  async execute(_input: unknown) {
    return {};
  }
}

let cachedAnswer: unknown;

/** Answers for `answered_job` with `cachedAnswer`, as a cache would. */
@Plugin({ name: 'answer-cache' })
class AnswerCachePlugin {
  @JobHook.Will('execute')
  answer(flowCtx: FlowCtxOf<'jobs:execute-job'>) {
    if (flowCtx.state.job?.name === 'answered_job') flowCtx.respond({ result: cachedAnswer, logs: [] });
  }
}

@App({ id: 'hours', name: 'Hours', plugins: [AnswerCachePlugin], jobs: [DoubledJob, AnsweredJob, StuckJob] })
class HoursApp {}

describe('jobs with asynchronous schemas', () => {
  let server: DirectMcpServer;
  let scope: Scope;
  let manager: JobExecutionManager;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'async-schemas', version: '1.0.0' },
      apps: [HoursApp],
      logging: { level: LogLevel.Off },
    });
    scope = (server as unknown as { scope: Scope }).scope;
    const executionManager = (scope as unknown as { _jobExecutionManager?: JobExecutionManager })._jobExecutionManager;
    if (!executionManager) throw new Error('jobs are not enabled');
    manager = executionManager;
  });

  afterAll(async () => {
    await server.dispose();
  });

  beforeEach(() => {
    doubledRuns = 0;
  });

  function jobNamed(name: string) {
    const job = scope.jobs?.findByName(name);
    if (!job) throw new Error(`${name} is not registered`);
    return job;
  }

  describe('an asynchronous output validator', () => {
    it("completes with the result the validator's transform gives", async () => {
      const result = await manager.executeJob(jobNamed('doubled_job'), {});

      expect(result).toEqual(expect.objectContaining({ state: 'completed', result: { hours: 24 } }));
      expect(doubledRuns).toBe(1);
    });

    it('fails a result it refuses with InvalidOutputError, without running the job again', async () => {
      await expect(manager.executeJob(jobNamed('doubled_job'), { wrong: true })).rejects.toBeInstanceOf(
        InvalidOutputError,
      );

      expect(doubledRuns).toBe(1);
      const [run] = await manager.listRuns({ jobId: 'doubled_job', state: 'failed' });
      expect(run).toEqual(expect.objectContaining({ state: 'failed', attempt: 1 }));
    });
  });

  describe("a hook's answer", () => {
    it('is checked by the asynchronous validator before the attempt records it', async () => {
      cachedAnswer = { hours: 5 };

      const result = await manager.executeJob(jobNamed('answered_job'), {});

      expect(result).toEqual(expect.objectContaining({ state: 'completed', result: { hours: 10 } }));
      await expect(manager.getStatus(result.runId)).resolves.toEqual(
        expect.objectContaining({ state: 'completed', result: { hours: 10 } }),
      );
      expect(doubledRuns).toBe(0);
    });

    it('fails the attempt with InvalidOutputError when the validator refuses it', async () => {
      cachedAnswer = { hours: 'five' };

      await expect(manager.executeJob(jobNamed('answered_job'), {})).rejects.toBeInstanceOf(InvalidOutputError);

      expect(doubledRuns).toBe(0);
      const [run] = await manager.listRuns({ jobId: 'answered_job', state: 'failed' });
      expect(run).toEqual(expect.objectContaining({ state: 'failed', attempt: 1 }));
    });
  });

  describe('an input validator that never settles', () => {
    it('stops waiting when the attempt is cancelled', async () => {
      const cancel = new AbortController();
      const attempt = runJobAttemptFlow({
        job: jobNamed('stuck_job'),
        input: {},
        attempt: 1,
        authInfo: {},
        signal: cancel.signal,
      });

      cancel.abort(new JobCancelledError('run-1'));

      await expect(attempt).rejects.toBeInstanceOf(JobCancelledError);
    });

    it("fails the attempt with JobTimeoutError past the attempt's timeout", async () => {
      const attempt = runJobAttemptFlow({
        job: jobNamed('stuck_job'),
        input: {},
        attempt: 1,
        authInfo: {},
        timeoutMs: 20,
      });

      await expect(attempt).rejects.toBeInstanceOf(JobTimeoutError);
    });
  });
});
