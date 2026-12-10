/**
 * A shutdown that comes while a hook after `finalize` still holds a job's answer (#1942). The answer is settled: the
 * shutdown waits for the hook, so the caller gets it; when the hook outlasts the shutdown timeout, the answer is
 * recorded so a caller reading the run gets it, and the next server does not take the run for interrupted.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, Job, JobContext, LogLevel, Plugin, type FlowCtxOf } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { JobHook } from '../../index';
import { type Scope } from '../../scope/scope.instance';
import { type JobExecutionManager } from '../execution/job-execution.manager';

const cleanups: string[] = [];
let runs = 0;
/** What the `finalize` hook does after `finalize` answered, while it holds the answer. */
let holding: (() => Promise<void>) | undefined;

const hours = { inputSchema: {}, outputSchema: { hours: z.number() } };

@Job({ name: 'receipt_job', ...hours, cleanup: (_job, reason) => void cleanups.push(reason) })
class ReceiptJob extends JobContext {
  async execute() {
    runs++;
    return { hours: 1 };
  }
}

@Job({ name: 'replaced_job', ...hours })
class ReplacedJob extends JobContext {
  async execute() {
    runs++;
    return { hours: 1 };
  }
}

@Job({ name: 'failing_hook_job', ...hours, retry: { maxAttempts: 3, backoffMs: 1 } })
class FailingHookJob extends JobContext {
  async execute() {
    runs++;
    return { hours: 1 };
  }
}

@Plugin({ name: 'answer-holder' })
class AnswerHolderPlugin {
  @JobHook.Around('finalize')
  async hold(flowCtx: FlowCtxOf<'jobs:execute-job'>, next: () => Promise<void>) {
    await next();
    await holding?.();
    const name = flowCtx.state.job?.name;
    if (name === 'replaced_job') flowCtx.respond({ result: { hours: 2 }, logs: [] });
    if (name === 'failing_hook_job') throw new Error('the hook failed after finalize');
  }
}

@App({ id: 'hours', name: 'Hours', plugins: [AnswerHolderPlugin], jobs: [ReceiptJob, ReplacedJob, FailingHookJob] })
class HoursApp {}

describe('a shutdown while a hook after finalize holds the answer', () => {
  let server: DirectMcpServer;
  let scope: Scope;
  let manager: JobExecutionManager;

  beforeEach(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'shutdown-finalized', version: '1.0.0' },
      apps: [HoursApp],
      logging: { level: LogLevel.Off },
    });
    scope = (server as unknown as { scope: Scope }).scope;
    const executionManager = (scope as unknown as { _jobExecutionManager?: JobExecutionManager })._jobExecutionManager;
    if (!executionManager) throw new Error('jobs are not enabled');
    manager = executionManager;
    cleanups.length = 0;
    runs = 0;
  });

  afterEach(async () => {
    holding = undefined;
    await server.dispose();
  });

  function jobNamed(name: string) {
    const job = scope.jobs?.findByName(name);
    if (!job) throw new Error(`${name} is not registered`);
    return job;
  }

  /** Start the shutdown from the hook, then hold the answer `ms` longer. */
  function shutDownWhileHolding(ms: number, timeoutMs?: number): { shutdown: () => Promise<void> } {
    let shutdown: Promise<void> | undefined;
    holding = async () => {
      shutdown = manager.dispose(timeoutMs);
      await new Promise((resolve) => setTimeout(resolve, ms));
    };
    return { shutdown: async () => shutdown };
  }

  it('waits for the hook, so the caller gets the answer and the run is completed', async () => {
    const { shutdown } = shutDownWhileHolding(30);

    const result = await manager.executeJob(jobNamed('receipt_job'), {});
    await shutdown();

    expect(result).toEqual(expect.objectContaining({ state: 'completed', result: { hours: 1 } }));
    const [run] = await manager.listRuns({ jobId: 'receipt_job' });
    expect(run).toEqual(expect.objectContaining({ state: 'completed', result: { hours: 1 } }));
    expect(cleanups).toEqual([]);
  });

  it("gives the caller the answer the hook replaced, checked against the job's outputSchema", async () => {
    const { shutdown } = shutDownWhileHolding(30);

    const result = await manager.executeJob(jobNamed('replaced_job'), {});
    await shutdown();

    expect(result).toEqual(expect.objectContaining({ state: 'completed', result: { hours: 2 } }));
  });

  it('records the finalized answer when the hook outlasts the shutdown timeout', async () => {
    let letGo: () => void = () => undefined;
    let started: (shutdown: Promise<void>) => void = () => undefined;
    const shutdown = new Promise<Promise<void>>((resolve) => (started = resolve));
    holding = async () => {
      started(manager.dispose(30));
      await new Promise<void>((resolve) => (letGo = resolve));
    };
    const execution = manager.executeJob(jobNamed('receipt_job'), {});

    await await shutdown;
    const [run] = await manager.listRuns({ jobId: 'receipt_job' });

    expect(run).toEqual(expect.objectContaining({ state: 'completed', result: { hours: 1 } }));
    expect(cleanups).toEqual([]);
    letGo();
    await expect(execution).resolves.toEqual(expect.objectContaining({ state: 'completed', result: { hours: 1 } }));
  });

  it('starts no retry once the shutdown began, when the hook fails after finalize', async () => {
    const { shutdown } = shutDownWhileHolding(10);

    await expect(manager.executeJob(jobNamed('failing_hook_job'), {})).rejects.toThrow('the hook failed');
    await shutdown();

    expect(runs).toBe(1);
  });
});
