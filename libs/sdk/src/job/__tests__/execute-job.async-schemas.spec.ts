/**
 * A job's `inputSchema` and `outputSchema` may validate asynchronously (a Standard Schema's `validate` may return a
 * Promise). The attempt awaits the output check, a hook's answer included, also one given after `finalize`, and a
 * cancel, a shutdown or the attempt's timeout ends the wait for a validator that never settles.
 */
import 'reflect-metadata';

import * as v from 'valibot';

import { z } from '@frontmcp/lazy-zod';

import { App, Job, JobContext, LogLevel, Plugin, type FlowCtxOf } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { InvalidOutputError, JobCancelledError, JobInterruptedError, JobTimeoutError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { JobHook } from '../../index';
import { type Scope } from '../../scope/scope.instance';
import { type JobExecutionManager } from '../execution/job-execution.manager';
import { runJobAttemptFlow } from '../job-attempt';
import { type JobStateStore } from '../store/job-state.interface';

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

/** An output schema whose validator never settles. */
const stuckOutput = {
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

@Job({ name: 'stuck_output_job', inputSchema: {}, outputSchema: stuckOutput, outputJsonSchema: { type: 'object' } })
class StuckOutputJob extends JobContext {
  async execute() {
    return {};
  }
}

@Job({ name: 'stuck_answered_job', inputSchema: {}, outputSchema: stuckOutput, outputJsonSchema: { type: 'object' } })
class StuckAnsweredJob extends JobContext {
  async execute() {
    return {};
  }
}

@Job({ name: 'late_answered_job', inputSchema: {}, outputSchema: doubledHours, outputJsonSchema: hoursJsonSchema })
class LateAnsweredJob extends JobContext {
  async execute() {
    return { hours: 1 };
  }
}

/** An output schema whose synchronous validator takes 60 ms. */
const slowOutput = {
  '~standard': {
    version: 1 as const,
    vendor: 'slow',
    validate: (value: unknown) => {
      const until = Date.now() + 60;
      while (Date.now() < until);
      return { value };
    },
  },
};

const cleanups: string[] = [];

@Job({ name: 'skipped_finalize_job', inputSchema: {}, outputSchema: doubledHours, outputJsonSchema: hoursJsonSchema })
class SkippedFinalizeJob extends JobContext {
  async execute() {
    return { hours: 1 };
  }
}

@Job({
  name: 'answered_skipped_finalize_job',
  inputSchema: {},
  outputSchema: doubledHours,
  outputJsonSchema: hoursJsonSchema,
})
class AnsweredSkippedFinalizeJob extends JobContext {
  async execute() {
    return { hours: 1 };
  }
}

@Job({
  name: 'replaced_stuck_job',
  inputSchema: {},
  outputSchema: stuckOutput,
  outputJsonSchema: { type: 'object' },
  timeout: 20,
  retry: { maxAttempts: 2, backoffMs: 1 },
  cleanup: (_job, reason) => {
    cleanups.push(reason);
  },
})
class ReplacedStuckJob extends JobContext {
  async execute() {
    return {};
  }
}

@Job({
  name: 'slow_output_job',
  inputSchema: {},
  outputSchema: slowOutput,
  outputJsonSchema: { type: 'object' },
  cleanup: (_job, reason) => {
    cleanups.push(reason);
  },
})
class SlowOutputJob extends JobContext {
  async execute() {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return {};
  }
}

/** An output schema that passes a value as it is, and never settles for one marked `stuck`. */
const stuckWhenMarked = {
  '~standard': {
    version: 1 as const,
    vendor: 'stuck-when-marked',
    validate: (value: unknown) =>
      (value as { stuck?: boolean }).stuck ? new Promise<never>(() => undefined) : { value },
  },
};

let lateStuckRuns = 0;

@Job({
  name: 'late_stuck_job',
  inputSchema: {},
  outputSchema: stuckWhenMarked,
  outputJsonSchema: { type: 'object' },
  timeout: 30,
  retry: { maxAttempts: 2, backoffMs: 1 },
})
class LateStuckJob extends JobContext {
  async execute() {
    lateStuckRuns++;
    return {};
  }
}

@Job({
  name: 'late_cancelled_job',
  inputSchema: {},
  outputSchema: doubledHours,
  outputJsonSchema: hoursJsonSchema,
  cleanup: (_job, reason) => {
    cleanups.push(reason);
  },
})
class LateCancelledJob extends JobContext {
  async execute() {
    return { hours: 1 };
  }
}

@Job({
  name: 'late_interrupted_job',
  inputSchema: {},
  outputSchema: doubledHours,
  outputJsonSchema: hoursJsonSchema,
  cleanup: (_job, reason) => {
    cleanups.push(reason);
  },
})
class LateInterruptedJob extends JobContext {
  async execute() {
    return { hours: 1 };
  }
}

let cachedAnswer: unknown;
let lateAnswer: unknown;
/** What the `finalize` hook of `late_cancelled_job` and `late_interrupted_job` waits for after `finalize` answered. */
let afterFinalize: (() => Promise<void>) | undefined;

/**
 * Answers for `answered_job` and `stuck_answered_job` with `cachedAnswer`, as a cache would, and replaces the answer of
 * `late_answered_job` with `lateAnswer` once `finalize` settled it.
 */
@Plugin({ name: 'answer-cache' })
class AnswerCachePlugin {
  @JobHook.Will('execute')
  answer(flowCtx: FlowCtxOf<'jobs:execute-job'>) {
    if (['answered_job', 'stuck_answered_job', 'answered_skipped_finalize_job'].includes(flowCtx.state.job?.name ?? ''))
      flowCtx.respond({ result: cachedAnswer, logs: [] });
  }

  @JobHook.Around('execute')
  async replaceAfterExecute(flowCtx: FlowCtxOf<'jobs:execute-job'>, next: () => Promise<void>) {
    await next();
    if (flowCtx.state.job?.name === 'replaced_stuck_job') flowCtx.respond({ result: {}, logs: [] });
  }

  @JobHook.Around('finalize')
  async replace(flowCtx: FlowCtxOf<'jobs:execute-job'>, next: () => Promise<void>) {
    const name = flowCtx.state.job?.name;
    if (name === 'skipped_finalize_job') return flowCtx.respond({ result: lateAnswer, logs: [] });
    if (name === 'answered_skipped_finalize_job') return;
    await next();
    if (name === 'late_answered_job') flowCtx.respond({ result: lateAnswer, logs: [] });
    if (name === 'late_stuck_job') flowCtx.respond({ result: { stuck: true }, logs: [] });
    if (name === 'late_cancelled_job' || name === 'late_interrupted_job') await afterFinalize?.();
  }
}

@App({
  id: 'hours',
  name: 'Hours',
  plugins: [AnswerCachePlugin],
  jobs: [
    DoubledJob,
    AnsweredJob,
    StuckJob,
    StuckOutputJob,
    StuckAnsweredJob,
    LateAnsweredJob,
    SkippedFinalizeJob,
    AnsweredSkippedFinalizeJob,
    ReplacedStuckJob,
    SlowOutputJob,
    LateStuckJob,
    LateCancelledJob,
    LateInterruptedJob,
  ],
})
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
    cleanups.length = 0;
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

  describe('an output validator that never settles', () => {
    it("fails the attempt with JobTimeoutError past the attempt's timeout, though execute() returned", async () => {
      const attempt = runJobAttemptFlow({
        job: jobNamed('stuck_output_job'),
        input: {},
        attempt: 1,
        authInfo: {},
        timeoutMs: 20,
      });

      await expect(attempt).rejects.toBeInstanceOf(JobTimeoutError);
    });

    it('stops waiting when the attempt is cancelled', async () => {
      const cancel = new AbortController();
      const attempt = runJobAttemptFlow({
        job: jobNamed('stuck_output_job'),
        input: {},
        attempt: 1,
        authInfo: {},
        signal: cancel.signal,
      });

      await new Promise((resolve) => setTimeout(resolve, 20));
      cancel.abort(new JobCancelledError('run-2'));

      await expect(attempt).rejects.toBeInstanceOf(JobCancelledError);
    });

    it("stops checking a hook's answer when the attempt is cancelled, with the cancel's reason", async () => {
      cachedAnswer = {};
      const cancel = new AbortController();
      const attempt = runJobAttemptFlow({
        job: jobNamed('stuck_answered_job'),
        input: {},
        attempt: 1,
        authInfo: {},
        signal: cancel.signal,
      });

      await new Promise((resolve) => setTimeout(resolve, 20));
      cancel.abort(new JobCancelledError('run-3'));

      await expect(attempt).rejects.toBeInstanceOf(JobCancelledError);
    });

    it("stops checking a hook's answer past the attempt's timeout", async () => {
      cachedAnswer = {};
      const attempt = runJobAttemptFlow({
        job: jobNamed('stuck_answered_job'),
        input: {},
        attempt: 1,
        authInfo: {},
        timeoutMs: 20,
      });

      await expect(attempt).rejects.toBeInstanceOf(JobTimeoutError);
    });
  });

  describe("a hook's answer given after finalize", () => {
    it('is checked by the asynchronous validator', async () => {
      lateAnswer = { hours: 3 };

      const result = await manager.executeJob(jobNamed('late_answered_job'), {});

      expect(result).toEqual(expect.objectContaining({ state: 'completed', result: { hours: 6 } }));
    });

    it('fails the attempt with InvalidOutputError when the validator refuses it', async () => {
      lateAnswer = { hours: 'three' };

      await expect(
        runJobAttemptFlow({ job: jobNamed('late_answered_job'), input: {}, attempt: 1, authInfo: {} }),
      ).rejects.toBeInstanceOf(InvalidOutputError);
    });
  });

  describe("a hook's answer given by an Around('finalize') hook that skips the stage", () => {
    it('is checked by the asynchronous validator', async () => {
      lateAnswer = { hours: 4 };

      const result = await runJobAttemptFlow({
        job: jobNamed('skipped_finalize_job'),
        input: {},
        attempt: 1,
        authInfo: {},
      });

      expect(result.result).toEqual({ hours: 8 });
    });

    it('fails the attempt with InvalidOutputError when the validator refuses it', async () => {
      lateAnswer = { hours: 'four' };

      await expect(
        runJobAttemptFlow({ job: jobNamed('skipped_finalize_job'), input: {}, attempt: 1, authInfo: {} }),
      ).rejects.toBeInstanceOf(InvalidOutputError);
    });

    it('returns the checked answer of an earlier hook, not the answer as the hook gave it', async () => {
      cachedAnswer = { hours: 5 };

      const result = await runJobAttemptFlow({
        job: jobNamed('answered_skipped_finalize_job'),
        input: {},
        attempt: 1,
        authInfo: {},
      });

      expect(result.result).toEqual({ hours: 10 });
    });
  });

  describe("a check of a hook's answer that runs past the attempt's timeout", () => {
    it("runs the job's cleanup once before the attempt fails with JobTimeoutError", async () => {
      const attempt = runJobAttemptFlow({
        job: jobNamed('replaced_stuck_job'),
        input: {},
        attempt: 1,
        authInfo: {},
        timeoutMs: 20,
      });

      await expect(attempt).rejects.toBeInstanceOf(JobTimeoutError);
      expect(cleanups).toEqual(['timeout']);
    });

    it('runs the cleanup of each attempt before the manager retries it', async () => {
      await expect(manager.executeJob(jobNamed('replaced_stuck_job'), {})).rejects.toBeInstanceOf(JobTimeoutError);

      expect(cleanups).toEqual(['timeout', 'timeout']);
    });
  });

  describe("a hook's answer given after finalize whose check runs past the attempt's timeout", () => {
    it('is not recorded as completed while the manager runs the job again', async () => {
      lateStuckRuns = 0;

      await expect(manager.executeJob(jobNamed('late_stuck_job'), {})).rejects.toBeInstanceOf(JobTimeoutError);

      expect(lateStuckRuns).toBe(2);
      await expect(manager.listRuns({ jobId: 'late_stuck_job', state: 'completed' })).resolves.toEqual([]);
      const [run] = await manager.listRuns({ jobId: 'late_stuck_job' });
      expect(run).toEqual(expect.objectContaining({ state: 'timed_out', attempt: 2 }));
    });
  });

  describe('a cancel while a hook waits after finalize answered', () => {
    it('ends the execution as cancelled, as the run record does', async () => {
      afterFinalize = async () => {
        const [run] = await manager.listRuns({ jobId: 'late_cancelled_job', state: 'running' });
        await manager.cancel(run.runId);
      };

      await expect(manager.executeJob(jobNamed('late_cancelled_job'), {})).rejects.toBeInstanceOf(JobCancelledError);

      afterFinalize = undefined;
      await expect(manager.listRuns({ jobId: 'late_cancelled_job', state: 'completed' })).resolves.toEqual([]);
      const [run] = await manager.listRuns({ jobId: 'late_cancelled_job' });
      expect(run).toEqual(expect.objectContaining({ state: 'cancelled' }));
      expect(cleanups).toEqual(['cancel']);
    });
  });

  describe('another process ending the run while a hook waits after finalize answered', () => {
    it('ends the execution as interrupted, without reporting a completion the run record never took', async () => {
      const store = (manager as unknown as { stateStore: JobStateStore }).stateStore;
      afterFinalize = async () => {
        const [run] = await manager.listRuns({ jobId: 'late_interrupted_job', state: 'running' });
        await store.updateRun(run.runId, { state: 'interrupted', completedAt: Date.now() });
      };

      await expect(manager.executeJob(jobNamed('late_interrupted_job'), {})).rejects.toBeInstanceOf(
        JobInterruptedError,
      );

      afterFinalize = undefined;
      const [run] = await manager.listRuns({ jobId: 'late_interrupted_job' });
      expect(run).toEqual(expect.objectContaining({ state: 'interrupted' }));
      expect(cleanups).toEqual([]);
    });
  });

  describe("an output validator that ends past the attempt's timeout", () => {
    it('fails the attempt with JobTimeoutError, though it settled synchronously', async () => {
      const attempt = runJobAttemptFlow({
        job: jobNamed('slow_output_job'),
        input: {},
        attempt: 1,
        authInfo: {},
        timeoutMs: 50,
      });

      await expect(attempt).rejects.toBeInstanceOf(JobTimeoutError);
      expect(cleanups).toEqual(['timeout']);
    });

    it('completes when the attempt has time left', async () => {
      const result = await runJobAttemptFlow({
        job: jobNamed('slow_output_job'),
        input: {},
        attempt: 1,
        authInfo: {},
        timeoutMs: 5_000,
      });

      expect(result.result).toEqual({});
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
