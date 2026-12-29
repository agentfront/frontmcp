/**
 * Every attempt of a job runs the hookable `jobs:execute-job` flow (#700): inline and background runs,
 * each retry, each workflow step, and an in-process caller of the job execution manager. Before, jobs
 * ran outside any flow, so a hook (audit, metrics, quota, authorization) saw none of them, and a hook
 * declared on a `@Job` class failed startup.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { rejectOnToolError } from '../../__test-utils__/helpers/direct-call.helpers';
import { App, FlowControl, Job, JobContext, LogLevel, Plugin, Workflow, type FlowCtxOf } from '../../common';
import { FrontMcpContextStorage } from '../../context';
import { type DirectMcpServer } from '../../direct/direct.types';
import {
  CalledToolError,
  EntryUpdatingError,
  InvalidOutputError,
  JobNotAuthorizedError,
  JobTimeoutError,
  LazyAppLoadError,
  WorkflowJobTimeoutError,
  WorkloadEntryDisabledError,
} from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import HookRegistry from '../../hooks/hook.registry';
import { JobHook } from '../../index';
import { type Scope } from '../../scope/scope.instance';
import { SkillBundleNotLoadedError } from '../../skill';
import { JobExecutionManager } from '../execution/job-execution.manager';
import ExecuteJobFlow from '../flows/execute-job.flow';
import { retryDelayMs, runJobAttemptFlow, willRetryJobAttempt } from '../job-attempt';
import { type JobRunRecord, type WorkflowRunRecord } from '../store/job-state.interface';
import { MemoryJobStateStore } from '../store/memory-job-state.store';

const trace: string[] = [];

type JobFlowCtx = FlowCtxOf<'jobs:execute-job'>;

function at(type: string, stage: string, flowCtx: JobFlowCtx): string {
  return `${type}:${stage}:${flowCtx.state.job?.name}:${flowCtx.state.attempt}`;
}

/** Records each stage of every job attempt of its app, and plays a few parts some tests ask for. */
@Plugin({ name: 'job-audit' })
class JobAuditPlugin {
  @JobHook.Did('parseInput')
  parsed(flowCtx: JobFlowCtx) {
    trace.push(at('did', 'parseInput', flowCtx));
    const { runId, workflow } = flowCtx.state;
    if (runId) trace.push(`run:${flowCtx.state.job?.name}:${runId}`);
    if (workflow) trace.push(`step:${workflow.name}/${workflow.stepId}:${workflow.runId ? 'in-run' : 'no-run'}`);
  }

  @JobHook.Will('checkJobAuthorization')
  authorize(flowCtx: JobFlowCtx) {
    trace.push(at('will', 'checkJobAuthorization', flowCtx));
    if (flowCtx.state.job?.name === 'guarded_job') throw new JobNotAuthorizedError('guarded_job');
  }

  @JobHook.Will('validateInput')
  validating(flowCtx: JobFlowCtx) {
    trace.push(at('will', 'validateInput', flowCtx));
    // A hook may end the attempt without an answer or an error
    if (flowCtx.state.job?.name === 'aborted_job') FlowControl.abort('stopped by a hook');
  }

  @JobHook.Did('createJobContext')
  built(flowCtx: JobFlowCtx) {
    trace.push(at('did', 'createJobContext', flowCtx));
  }

  @JobHook.Will('execute')
  executing(flowCtx: JobFlowCtx) {
    trace.push(at('will', 'execute', flowCtx));
    // A hook may answer for the job, as a cache would
    if (flowCtx.state.job?.name === 'cached_job') flowCtx.respond({ result: { cached: true }, logs: [] });
    if (flowCtx.state.job?.name === 'stale_cache_job') flowCtx.respond({ result: { open: 'twelve' }, logs: [] });
    if (flowCtx.state.job?.name === 'padded_cache_job') {
      flowCtx.respond({ result: { open: 12, internal: 'not in the schema' }, logs: [] });
    }
  }

  @JobHook.Did('execute')
  executed(flowCtx: JobFlowCtx) {
    trace.push(at('did', 'execute', flowCtx));
  }

  @JobHook.Did('validateOutput')
  validated(flowCtx: JobFlowCtx) {
    trace.push(at('did', 'validateOutput', flowCtx));
  }

  @JobHook.Around('updateRunState')
  async recording(flowCtx: JobFlowCtx, next: () => Promise<void>) {
    trace.push(`${at('around', 'updateRunState', flowCtx)}:${flowCtx.state.flowError ? 'error' : 'ok'}`);
    // A hook that keeps the stage from recording does not leave the run record behind
    if (flowCtx.state.job?.name.startsWith('unrecorded')) return;
    await next();
  }

  @JobHook.Finally('validateOutput')
  overrideAnswer(flowCtx: JobFlowCtx) {
    // A Finally hook's answer is ignored, so it cannot replace the job's result
    if (flowCtx.state.job?.name === 'overridden_job') flowCtx.respond({ result: { count: 999 }, logs: [] });
    if (flowCtx.state.job?.name === 'replaced_job') {
      flowCtx.state.set('answer', { result: { count: 999 }, logs: [] });
      throw new Error('the recorder is down');
    }
  }

  @JobHook.Will('finalize')
  finalizing(flowCtx: JobFlowCtx) {
    trace.push(at('will', 'finalize', flowCtx));
  }
}

@Job({ name: 'count_job', inputSchema: { n: z.number().default(1) }, outputSchema: { count: z.number() } })
class CountJob extends JobContext {
  async execute({ n }: { n: number }) {
    this.log(`counting ${n}`);
    return { count: n };
  }
}

@Job({
  name: 'flaky_job',
  inputSchema: {},
  outputSchema: { attempt: z.number() },
  retry: { maxAttempts: 3, backoffMs: 1 },
})
class FlakyJob extends JobContext {
  async execute() {
    if (this.attempt < 3) throw new Error(`attempt ${this.attempt} failed`);
    return { attempt: this.attempt };
  }
}

let guardedRuns = 0;

@Job({ name: 'guarded_job', inputSchema: {}, outputSchema: {}, retry: { maxAttempts: 3, backoffMs: 1 } })
class GuardedJob extends JobContext {
  async execute() {
    guardedRuns++;
    return {};
  }
}

/** The custom `execute` rule of `revocable_job`, given how often it was asked. */
let revocableRule: (check: number) => boolean | Promise<boolean> = () => true;
let revocableChecks = 0;
let revocableRuns = 0;

@Job({
  name: 'revocable_job',
  inputSchema: {},
  outputSchema: {},
  retry: { maxAttempts: 2, backoffMs: 1 },
  timeout: 2_500,
  permissions: [{ action: 'execute', custom: () => revocableRule(++revocableChecks) }],
})
class RevocableJob extends JobContext {
  async execute() {
    revocableRuns++;
    return {};
  }
}

@Job({
  name: 'checked_retry_job',
  inputSchema: {},
  outputSchema: { attempt: z.number() },
  retry: { maxAttempts: 2, backoffMs: 1 },
  permissions: [{ action: 'execute', custom: () => revocableRule(++revocableChecks) }],
})
class CheckedRetryJob extends JobContext {
  async execute() {
    if (this.attempt === 1) throw new Error('attempt 1 failed');
    return { attempt: this.attempt };
  }
}

@Job({ name: 'cached_job', inputSchema: {}, outputSchema: { cached: z.boolean() } })
class CachedJob extends JobContext {
  async execute(): Promise<{ cached: boolean }> {
    throw new Error('the hook answers for this job');
  }
}

let staleCacheRuns = 0;

@Job({
  name: 'stale_cache_job',
  inputSchema: {},
  outputSchema: { open: z.number() },
  retry: { maxAttempts: 3, backoffMs: 1 },
})
class StaleCacheJob extends JobContext {
  async execute() {
    staleCacheRuns++;
    return { open: 12 };
  }
}

@Job({ name: 'padded_cache_job', inputSchema: {}, outputSchema: { open: z.number() } })
class PaddedCacheJob extends JobContext {
  async execute() {
    return { open: 12 };
  }
}

@Job({ name: 'unrecorded_job', inputSchema: {}, outputSchema: { ok: z.boolean() } })
class UnrecordedJob extends JobContext {
  async execute() {
    return { ok: true };
  }
}

@Job({
  name: 'unrecorded_failing_job',
  inputSchema: {},
  outputSchema: {},
  retry: { maxAttempts: 2, backoffMs: 1 },
})
class UnrecordedFailingJob extends JobContext {
  async execute(): Promise<Record<string, never>> {
    throw new Error('always fails');
  }
}

let sendRuns = 0;

/** A job with side effects, which a run store failing to record it must not run again. */
@Job({ name: 'send_job', inputSchema: {}, outputSchema: { sent: z.number() }, retry: { maxAttempts: 3, backoffMs: 1 } })
class SendJob extends JobContext {
  async execute() {
    sendRuns++;
    this.log(`sent ${sendRuns}`);
    return { sent: sendRuns };
  }
}

/** A run store that fails its next `failures` writes of a completed run. */
class FailingCompletionStore extends MemoryJobStateStore {
  constructor(private failures: number) {
    super();
  }

  override async updateRun(runId: string, updates: Partial<JobRunRecord | WorkflowRunRecord>): Promise<void> {
    this.failCompletion(updates);
    await super.updateRun(runId, updates);
  }

  override async updateUnfinishedRun(
    runId: string,
    updates: Partial<JobRunRecord | WorkflowRunRecord>,
  ): Promise<boolean> {
    this.failCompletion(updates);
    return super.updateUnfinishedRun(runId, updates);
  }

  private failCompletion(updates: Partial<JobRunRecord | WorkflowRunRecord>): void {
    if (updates.state !== 'completed' || this.failures <= 0) return;
    this.failures--;
    throw new Error('the run store is unavailable');
  }
}

/** The first attempt of `echo_job`, which logs once more while the manager writes that it is retried. */
let firstEcho: JobContext | undefined;

@Job({
  name: 'echo_job',
  inputSchema: {},
  outputSchema: { attempt: z.number() },
  retry: { maxAttempts: 2, backoffMs: 1 },
})
class EchoJob extends JobContext {
  async execute() {
    this.log(`attempt ${this.attempt}`);
    if (this.attempt === 1) {
      firstEcho = this;
      throw new Error('the first attempt fails');
    }
    return { attempt: this.attempt };
  }
}

/** A run store that lets the first attempt of `echo_job` log while it writes the retry. */
class LogDuringRetryStore extends MemoryJobStateStore {
  override async updateUnfinishedRun(
    runId: string,
    updates: Partial<JobRunRecord | WorkflowRunRecord>,
  ): Promise<boolean> {
    if (updates.state === 'retrying') firstEcho?.log('logged while the retry was written');
    return super.updateUnfinishedRun(runId, updates);
  }
}

@Job({ name: 'overridden_job', inputSchema: {}, outputSchema: { count: z.number() } })
class OverriddenJob extends JobContext {
  async execute() {
    return { count: 1 };
  }
}

@Job({ name: 'replaced_job', inputSchema: {}, outputSchema: { count: z.number() } })
class ReplacedJob extends JobContext {
  async execute() {
    return { count: 1 };
  }
}

@Job({ name: 'aborted_job', inputSchema: {}, outputSchema: {} })
class AbortedJob extends JobContext {
  async execute() {
    return {};
  }
}

@Job({ name: 'thrower_job', inputSchema: {}, outputSchema: {} })
class ThrowerJob extends JobContext {
  async execute(): Promise<Record<string, never>> {
    throw 'not an error object';
  }
}

@Job({ name: 'whoami_job', inputSchema: {}, outputSchema: { sessionId: z.string(), requestId: z.string() } })
class WhoAmIJob extends JobContext {
  async execute() {
    return { sessionId: this.context.sessionId, requestId: this.context.requestId };
  }
}

/** A job class whose own hooks run on its attempts: static ones from the first stage, instance ones on the instance. */
@Job({ name: 'hooked_job', inputSchema: { who: z.string() }, outputSchema: { greeting: z.string() } })
class HookedJob extends JobContext {
  @JobHook.Did('parseInput')
  static defaults(flowCtx: JobFlowCtx) {
    const input = (flowCtx.state.input ?? {}) as Record<string, unknown>;
    flowCtx.state.set('input', { who: 'world', ...input });
  }

  @JobHook.Will('checkJobAuthorization')
  static refuseMallory(this: typeof HookedJob, flowCtx: JobFlowCtx) {
    trace.push(`hooked_job:static:checkJobAuthorization:this-is-class=${this === HookedJob}`);
    if ((flowCtx.state.input as { who?: unknown } | undefined)?.who === 'mallory') {
      throw new JobNotAuthorizedError('hooked_job');
    }
  }

  @JobHook.Did('createJobContext')
  built() {
    trace.push(`hooked_job:instance:createJobContext:${this instanceof HookedJob}`);
  }

  @JobHook.Will('execute')
  beforeExecute() {
    trace.push(`hooked_job:instance:execute:attempt=${this.attempt}`);
  }

  async execute({ who }: { who: string }) {
    return { greeting: `hello ${who}` };
  }
}

@Workflow({
  name: 'count_flow',
  steps: [
    { id: 'first', jobName: 'count_job', input: { n: 2 } },
    { id: 'second', jobName: 'flaky_job', dependsOn: ['first'], retry: { maxAttempts: 3, backoffMs: 1 } },
  ],
})
class CountFlow {}

@Workflow({
  name: 'whoami_flow',
  steps: [
    { id: 'first', jobName: 'whoami_job' },
    { id: 'second', jobName: 'whoami_job', dependsOn: ['first'] },
  ],
})
class WhoAmIFlow {}

@App({
  id: 'desk',
  name: 'Desk',
  plugins: [JobAuditPlugin],
  jobs: [
    CountJob,
    FlakyJob,
    GuardedJob,
    RevocableJob,
    CheckedRetryJob,
    CachedJob,
    StaleCacheJob,
    PaddedCacheJob,
    UnrecordedJob,
    UnrecordedFailingJob,
    ThrowerJob,
    SendJob,
    EchoJob,
    AbortedJob,
    OverriddenJob,
    ReplacedJob,
    WhoAmIJob,
    HookedJob,
  ],
  workflows: [CountFlow, WhoAmIFlow],
})
class DeskApp {}

@Job({ name: 'other_job', inputSchema: {}, outputSchema: { ok: z.boolean() } })
class OtherJob extends JobContext {
  async execute() {
    return { ok: true };
  }
}

@App({ id: 'other', name: 'Other', jobs: [OtherJob] })
class OtherApp {}

interface RunResult {
  runId: string;
  state: string;
  result?: unknown;
  logs?: string[];
}

describe('jobs:execute-job flow (#700)', () => {
  let server: DirectMcpServer;
  let scope: Scope;
  let manager: JobExecutionManager;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'execute-job-flow', version: '1.0.0' },
      apps: [DeskApp, OtherApp],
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
    trace.length = 0;
    guardedRuns = 0;
    sendRuns = 0;
  });

  function jobNamed(name: string) {
    const job = scope.jobs?.findByName(name);
    if (!job) throw new Error(`${name} is not registered`);
    return job;
  }

  async function runJob(name: string, input: Record<string, unknown> = {}): Promise<RunResult> {
    const response = await rejectOnToolError(server.callTool('execute_job', { name, input }));
    return response.structuredContent as unknown as RunResult;
  }

  async function waitForRun(runId: string): Promise<JobRunRecord> {
    return waitForRunOf(manager, runId);
  }

  async function waitForRunOf(runs: JobExecutionManager, runId: string): Promise<JobRunRecord> {
    for (let poll = 0; poll < 200; poll++) {
      const run = await runs.getStatus(runId);
      if (run && (run.state === 'completed' || run.state === 'failed')) return run;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`run ${runId} did not finish`);
  }

  it('runs the stages in order, with hooks on each', async () => {
    const run = await runJob('count_job', { n: 4 });

    expect(run).toEqual(expect.objectContaining({ state: 'completed', result: { count: 4 } }));
    expect(run.logs).toEqual([expect.stringContaining('counting 4')]);
    expect(trace.filter((entry) => !entry.startsWith('run:'))).toEqual([
      'did:parseInput:count_job:1',
      'will:checkJobAuthorization:count_job:1',
      'will:validateInput:count_job:1',
      'did:createJobContext:count_job:1',
      'will:execute:count_job:1',
      'did:execute:count_job:1',
      'did:validateOutput:count_job:1',
      'around:updateRunState:count_job:1:ok',
      'will:finalize:count_job:1',
    ]);
    expect(trace).toContain(`run:count_job:${run.runId}`);
  });

  it('runs the flow once per attempt, recording each on the run', async () => {
    const run = await runJob('flaky_job');

    expect(run).toEqual(expect.objectContaining({ state: 'completed', result: { attempt: 3 } }));
    expect(trace.filter((entry) => entry.startsWith('around:updateRunState'))).toEqual([
      'around:updateRunState:flaky_job:1:error',
      'around:updateRunState:flaky_job:2:error',
      'around:updateRunState:flaky_job:3:ok',
    ]);
    await expect(manager.getStatus(run.runId)).resolves.toEqual(
      expect.objectContaining({ state: 'completed', attempt: 3, result: { attempt: 3 } }),
    );
  });

  describe('whose hooks keep changing while an attempt looks its job up', () => {
    /** Refuses the first attempt, which looks its job up 10 times; from then on the hooks rest. */
    beforeEach(() => {
      const { calls } = jest.spyOn(ExecuteJobFlow, 'resolveHookOwnerId').mock;
      jest.spyOn(HookRegistry.prototype, 'revision', 'get').mockImplementation(() => Math.min(calls.length, 10));
    });
    afterEach(() => jest.restoreAllMocks());

    const runInBackground = async (name: string) => {
      const { structuredContent } = await server.callTool('execute_job', { name, input: {}, background: true });
      return waitForRun((structuredContent as unknown as RunResult).runId);
    };

    it('tries again where the job has a retry', async () => {
      revocableRuns = 0;

      expect(await runInBackground('revocable_job')).toEqual(
        expect.objectContaining({ state: 'completed', attempt: 2 }),
      );
      expect(revocableRuns).toBe(1);
    });

    it('fails a job without a retry, which did not run', async () => {
      const run = await runInBackground('count_job');

      expect(run).toEqual(
        expect.objectContaining({
          state: 'failed',
          attempt: 1,
          error: expect.objectContaining({ name: 'EntryUpdatingError' }),
        }),
      );
      expect(trace.some((entry) => entry.startsWith('will:execute:count_job'))).toBe(false);
    });
  });

  it('runs a background run through the flow, in a context of its own with the caller session', async () => {
    const inline = await runJob('whoami_job');
    const response = await server.callTool('execute_job', { name: 'whoami_job', input: {}, background: true });
    const { runId } = response.structuredContent as unknown as RunResult;

    const run = await waitForRun(runId);

    expect(run.state).toBe('completed');
    expect(trace).toContain(`run:whoami_job:${runId}`);
    const inlineIds = inline.result as { sessionId: string; requestId: string };
    const backgroundIds = run.result as { sessionId: string; requestId: string };
    expect(backgroundIds.sessionId).toBe(inlineIds.sessionId);
    expect(backgroundIds.requestId).not.toBe(inlineIds.requestId);
  });

  it('runs each workflow step attempt through the flow', async () => {
    const response = await server.callTool('execute_workflow', { name: 'count_flow' });
    const run = response.structuredContent as unknown as RunResult;

    expect(run.state).toBe('completed');
    expect(trace).toContain('step:count_flow/first:in-run');
    expect(trace).toContain('step:count_flow/second:in-run');
    expect(trace.filter((entry) => entry.startsWith('will:execute:flaky_job'))).toEqual([
      'will:execute:flaky_job:1',
      'will:execute:flaky_job:2',
      'will:execute:flaky_job:3',
    ]);
    // A step's attempts have no run record of their own: the workflow run keeps the steps
    expect(trace.some((entry) => entry.startsWith('run:flaky_job'))).toBe(false);
  });

  it('runs an in-process caller without a request through the flow, in a context for its auth', async () => {
    const result = await manager.executeJob(jobNamed('whoami_job'), {}, { authInfo: { sessionId: 'trigger-session' } });

    expect(result).toEqual(
      expect.objectContaining({
        state: 'completed',
        result: expect.objectContaining({ sessionId: 'trigger-session' }),
      }),
    );
    expect(trace).toContain('did:parseInput:whoami_job:1');
  });

  it("gives a background run without a caller context a fresh context, not the starter's request", async () => {
    const storage = scope.providers.get(FrontMcpContextStorage);
    const outer = await storage.run({ sessionId: 'outer-request', scopeId: scope.id }, async () => {
      const started = await manager.executeJob(
        jobNamed('whoami_job'),
        {},
        {
          background: true,
          authInfo: { sessionId: 'job-session' },
        },
      );
      return { runId: started.runId, requestId: storage.getStore()?.requestId };
    });

    const run = await waitForRun(outer.runId);

    const ids = run.result as { sessionId: string; requestId: string };
    expect(ids.sessionId).toBe('job-session');
    expect(ids.requestId).not.toBe(outer.requestId);
  });

  it('does not retry an attempt a hook denied, and records it as failed', async () => {
    await expect(manager.executeJob(jobNamed('guarded_job'), {})).rejects.toBeInstanceOf(JobNotAuthorizedError);

    expect(guardedRuns).toBe(0);
    expect(trace.filter((entry) => entry.startsWith('will:checkJobAuthorization'))).toEqual([
      'will:checkJobAuthorization:guarded_job:1',
    ]);
    const [run] = await manager.listRuns({ jobId: 'guarded_job' });
    expect(run).toEqual(expect.objectContaining({ state: 'failed', attempt: 1 }));
  });

  it("does not start the next attempt of a WAG principal's run once its entry is disabled", async () => {
    const sub = 'wag:acme-agents:agent-7';
    const workload = { issuer: 'https://wip.acme.example', subject: 'agent-7', entry: 'acme-agents' };
    const authInfo = { clientId: sub, user: { sub }, extra: { principal: { kind: 'machine', sub, workload } } };
    // The entry is live for the start and the first attempt, and disabled before the second
    const live = jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
    const auth = scope.auth as unknown as { isWorkloadOwnerLive?: typeof live };
    auth.isWorkloadOwnerLive = live;

    await expect(manager.executeJob(jobNamed('flaky_job'), {}, { authInfo })).rejects.toBeInstanceOf(
      WorkloadEntryDisabledError,
    );

    expect(trace.filter((entry) => entry.startsWith('will:execute'))).toEqual(['will:execute:flaky_job:1']);
    const [run] = (await manager.listRuns({ jobId: 'flaky_job' })).filter((record) => record.ownerSub === sub);
    expect(run).toEqual(
      expect.objectContaining({
        state: 'failed',
        attempt: 2,
        ownerWorkload: { entry: 'acme-agents', issuer: 'https://wip.acme.example' },
        error: expect.objectContaining({ name: 'WorkloadEntryDisabledError' }),
      }),
    );
    delete auth.isWorkloadOwnerLive;
  });

  describe('the execute permissions and WAG entries after a wait for the registry', () => {
    const sub = 'wag:acme-agents:agent-7';
    const workload = { issuer: 'https://wip.acme.example', subject: 'agent-7', entry: 'acme-agents' };
    const authInfo = { clientId: sub, user: { sub }, extra: { principal: { kind: 'machine', sub, workload } } };
    const auth = () => scope.auth as unknown as { isWorkloadOwnerLive?: jest.Mock };
    /** Live at the start; the attempt's first read fails, after `duringWait` ran; then `later` answers. */
    const registry = (duringWait: () => void, later: () => boolean) =>
      jest
        .fn()
        .mockResolvedValueOnce(true)
        .mockImplementationOnce(async () => {
          duringWait();
          throw new Error('store down');
        })
        .mockImplementation(async () => later());

    beforeEach(() => {
      revocableChecks = 0;
      revocableRuns = 0;
    });

    afterEach(() => {
      revocableRule = () => true;
      delete auth().isWorkloadOwnerLive;
    });

    it('refuses, without a retry, when the permissions deny after the wait', async () => {
      let revoked = false;
      revocableRule = () => !revoked;
      const live = registry(
        () => (revoked = true),
        () => true,
      );
      auth().isWorkloadOwnerLive = live;

      await expect(manager.executeJob(jobNamed('revocable_job'), {}, { authInfo })).rejects.toBeInstanceOf(
        JobNotAuthorizedError,
      );

      // At the start, before the attempt's wait, and after it, where the denial ends the attempt before the registry
      expect(revocableChecks).toBe(3);
      expect(live).toHaveBeenCalledTimes(2);
      expect(revocableRuns).toBe(0);
      const [run] = await manager.listRuns({ jobId: 'revocable_job' });
      expect(run).toEqual(
        expect.objectContaining({
          state: 'failed',
          attempt: 1,
          error: expect.objectContaining({ name: 'JobNotAuthorizedError' }),
        }),
      );

      // Without a wait the attempt asks the rule once
      revoked = false;
      revocableChecks = 0;
      live.mockReset().mockResolvedValue(true);
      await manager.executeJob(jobNamed('revocable_job'), {}, { authInfo });
      expect(revocableChecks).toBe(2);
      expect(revocableRuns).toBe(1);
    });

    it('refuses when the WAG entry is disabled while the permission check after the wait is pending', async () => {
      let disabled = false;
      revocableRule = async (check) => {
        // The entry is disabled while the rule after the wait runs, and the rule then allows
        if (check === 3) disabled = true;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return true;
      };
      const live = registry(
        () => undefined,
        () => !disabled,
      );
      auth().isWorkloadOwnerLive = live;

      await expect(manager.executeJob(jobNamed('revocable_job'), {}, { authInfo })).rejects.toBeInstanceOf(
        WorkloadEntryDisabledError,
      );

      expect(revocableChecks).toBe(3);
      expect(live).toHaveBeenCalledTimes(3);
      expect(revocableRuns).toBe(0);
      const [run] = await manager.listRuns({ jobId: 'revocable_job' });
      expect(run).toEqual(
        expect.objectContaining({
          state: 'failed',
          attempt: 1,
          error: expect.objectContaining({ name: 'WorkloadEntryDisabledError' }),
        }),
      );
    });

    it("ends the attempt at the job's timeout when the permission check after the wait never settles", async () => {
      // The rule never answers after the first attempt's wait; the retry finds the registry readable
      revocableRule = (check) => (check === 3 ? new Promise<boolean>(() => undefined) : true);
      auth().isWorkloadOwnerLive = registry(
        () => undefined,
        () => true,
      );

      const { runId } = await manager.executeJob(jobNamed('revocable_job'), {}, { authInfo });

      await expect(manager.getStatus(runId)).resolves.toEqual(
        expect.objectContaining({ state: 'completed', attempt: 2 }),
      );
      expect(revocableRuns).toBe(1);
      expect(trace.filter((entry) => entry.startsWith('around:updateRunState:revocable_job'))).toEqual([
        'around:updateRunState:revocable_job:1:error',
        'around:updateRunState:revocable_job:2:ok',
      ]);
    }, 10_000);

    it('ends the attempt at a cancel when the permission check after the wait never settles', async () => {
      let stalled!: () => void;
      const stalling = new Promise<void>((resolve) => (stalled = resolve));
      revocableRule = (check) => {
        if (check !== 3) return true;
        stalled();
        return new Promise<boolean>(() => undefined);
      };
      auth().isWorkloadOwnerLive = registry(
        () => undefined,
        () => true,
      );

      const running = manager.executeJob(jobNamed('revocable_job'), {}, { authInfo });
      const outcome = running.then(
        () => undefined,
        (error: unknown) => error,
      );
      await stalling;
      const [run] = (await manager.listRuns({ jobId: 'revocable_job' })).filter((record) => record.state === 'running');
      await manager.cancel(run.runId);

      await expect(outcome).resolves.toEqual(expect.objectContaining({ name: 'JobCancelledError' }));
      expect(revocableRuns).toBe(0);
      expect(trace).toContain('around:updateRunState:revocable_job:1:error');
    });
  });

  it("records a hook's answer as the job's result", async () => {
    const run = await runJob('cached_job');

    expect(run).toEqual(expect.objectContaining({ state: 'completed', result: { cached: true } }));
    expect(trace).not.toContain('did:execute:cached_job:1');
    await expect(manager.getStatus(run.runId)).resolves.toEqual(
      expect.objectContaining({ state: 'completed', result: { cached: true } }),
    );
  });

  it("fails, without retrying, an attempt a hook answered with a result that does not match the job's outputSchema (#816)", async () => {
    staleCacheRuns = 0;
    await expect(manager.executeJob(jobNamed('stale_cache_job'), {})).rejects.toBeInstanceOf(InvalidOutputError);

    expect(staleCacheRuns).toBe(0);
    const [run] = await manager.listRuns({ jobId: 'stale_cache_job' });
    expect(run).toEqual(expect.objectContaining({ state: 'failed', attempt: 1 }));
  });

  it("drops the fields the job's outputSchema does not declare from a hook's answer (#816)", async () => {
    const run = await runJob('padded_cache_job');

    expect(run).toEqual(expect.objectContaining({ state: 'completed', result: { open: 12 } }));
  });

  it('records the outcome even when a hook keeps the stage from recording it', async () => {
    const run = await runJob('unrecorded_job');
    await expect(manager.getStatus(run.runId)).resolves.toEqual(
      expect.objectContaining({ state: 'completed', attempt: 1, result: { ok: true } }),
    );

    await expect(manager.executeJob(jobNamed('unrecorded_failing_job'), {})).rejects.toThrow('always fails');
    const [failed] = await manager.listRuns({ jobId: 'unrecorded_failing_job' });
    expect(failed).toEqual(
      expect.objectContaining({
        state: 'failed',
        attempt: 2,
        error: expect.objectContaining({ message: 'always fails' }),
      }),
    );
  });

  it('records an attempt a hook aborted as failed, with the reason it gave', async () => {
    await expect(manager.executeJob(jobNamed('aborted_job'), {})).rejects.toBeInstanceOf(FlowControl);

    const [run] = await manager.listRuns({ jobId: 'aborted_job' });
    expect(run).toEqual(
      expect.objectContaining({
        state: 'failed',
        error: expect.objectContaining({ message: 'Flow aborted: stopped by a hook' }),
      }),
    );
  });

  it("keeps the job's result when a Finally hook answers in its place", async () => {
    const result = await manager.executeJob(jobNamed('overridden_job'), {});

    expect(result).toEqual(expect.objectContaining({ state: 'completed', result: { count: 1 } }));
    const [run] = await manager.listRuns({ jobId: 'overridden_job' });
    expect(run).toEqual(expect.objectContaining({ state: 'completed', result: { count: 1 } }));
  });

  it("keeps the job's result when a Finally hook replaces it in state and then throws", async () => {
    const result = await manager.executeJob(jobNamed('replaced_job'), {});

    expect(result).toEqual(expect.objectContaining({ state: 'completed', result: { count: 1 } }));
    const [run] = await manager.listRuns({ jobId: 'replaced_job' });
    expect(run).toEqual(expect.objectContaining({ state: 'completed', result: { count: 1 } }));
  });

  it('builds the job with the providers a caller without a context passes', async () => {
    const result = await manager.executeJob(jobNamed('count_job'), { n: 7 }, { contextProviders: scope.providers });

    expect(result).toEqual(expect.objectContaining({ state: 'completed', result: { count: 7 } }));
  });

  it('gives a background run without a caller session an anonymous one', async () => {
    const { runId } = await manager.executeJob(jobNamed('whoami_job'), {}, { background: true });

    const run = await waitForRun(runId);

    expect((run.result as { sessionId: string }).sessionId).toMatch(/^anon:/);
  });

  it('runs a background workflow of a manager without a scope through the flow', async () => {
    const workflow = scope.workflows?.findByName('count_flow');
    const jobs = scope.jobs;
    if (!workflow || !jobs) throw new Error('count_flow is not registered');
    const scopeless = new JobExecutionManager(new MemoryJobStateStore(), scope.logger);

    const { runId } = await scopeless.executeWorkflow(workflow, jobs, { background: true });
    for (let poll = 0; poll < 200; poll++) {
      const run = await scopeless.getStatus(runId);
      if (run?.state === 'completed' || run?.state === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    await expect(scopeless.getStatus(runId)).resolves.toEqual(expect.objectContaining({ state: 'completed' }));
    expect(trace).toContain('step:count_flow/first:in-run');
  });

  it.each([
    ['runs once the check admits it', true, ['running', 'retrying', 'running', 'completed']],
    ['was never running when the check denies it', false, ['running', 'retrying', 'failed']],
  ])('shows a retry as waiting while its permission is checked: it %s', async (_, isAllowed, expected) => {
    const told: unknown[] = [];
    const notifying = new JobExecutionManager(new MemoryJobStateStore(), scope.logger, async ({ state }) => {
      told.push(state);
    });
    let answer: (isAllowed: boolean) => void = () => undefined;
    const isAsked = new Promise<void>((asked) => {
      // The submission and the first attempt ask before the retry does
      revocableRule = (check) => {
        if (check < 3) return true;
        asked();
        return new Promise<boolean>((resolve) => (answer = resolve));
      };
    });
    revocableChecks = 0;
    const { runId } = await notifying.executeJob(jobNamed('checked_retry_job'), {}, { background: true });

    await isAsked;
    await expect(notifying.getStatus(runId)).resolves.toMatchObject({ state: 'retrying', attempt: 1 });
    answer(isAllowed);
    await waitForRunOf(notifying, runId);

    expect(told).toEqual(expected);
    revocableRule = () => true;
  });

  it('tells the start of each later attempt, with its number, as the record shows it', async () => {
    const told: string[] = [];
    const store = new MemoryJobStateStore();
    const notifying = new JobExecutionManager(store, scope.logger, async ({ type, runId, state, attempt }) => {
      const record = await store.getRun(String(runId));
      if (type === 'job:status') told.push([state, attempt ?? '-', record?.state, record?.attempt].join(' '));
    });

    await notifying.executeJob(jobNamed('flaky_job'), {});

    expect(told).toEqual([
      'running - running 1',
      'retrying 1 retrying 1',
      'running 2 running 2',
      'retrying 2 retrying 2',
      'running 3 running 3',
      'completed - completed 3',
    ]);
  });

  it('runs every step of a background workflow of a manager without a scope in one context for the caller session', async () => {
    const workflow = scope.workflows?.findByName('whoami_flow');
    const jobs = scope.jobs;
    if (!workflow || !jobs) throw new Error('whoami_flow is not registered');
    const scopeless = new JobExecutionManager(new MemoryJobStateStore(), scope.logger);

    const { runId } = await scopeless.executeWorkflow(workflow, jobs, {
      background: true,
      sessionId: 'workflow-session',
    });
    const run = await waitForRunOf(scopeless, runId);

    const { stepResults } = run.result as {
      stepResults: Record<string, { outputs: { sessionId: string; requestId: string } }>;
    };
    expect(stepResults['first']?.outputs.sessionId).toBe('workflow-session');
    expect(stepResults['second']?.outputs).toEqual(stepResults['first']?.outputs);
  });

  it('names the server on the runs of a manager without a scope, as on those of a server', async () => {
    const workflow = scope.workflows?.findByName('count_flow');
    const jobs = scope.jobs;
    if (!workflow || !jobs) throw new Error('count_flow is not registered');
    const scopeless = new JobExecutionManager(new MemoryJobStateStore(), scope.logger);

    const { runId: jobRunId } = await scopeless.executeJob(jobNamed('count_job'), { n: 1 });
    const { runId: workflowRunId } = await scopeless.executeWorkflow(workflow, jobs);

    const origin = { serverName: scope.metadata.info.name, scopeId: scope.id };
    expect(origin.serverName).toEqual(expect.any(String));
    await expect(scopeless.getStatus(jobRunId)).resolves.toEqual(expect.objectContaining(origin));
    await expect(scopeless.getStatus(workflowRunId)).resolves.toEqual(expect.objectContaining(origin));
  });

  it('abandons an attempt whose signal was aborted, with a generic reason for a non-Error one', async () => {
    const abandon = new AbortController();
    abandon.abort('gave up');

    await expect(
      runJobAttemptFlow({ job: jobNamed('count_job'), input: {}, attempt: 1, authInfo: {}, signal: abandon.signal }),
    ).rejects.toThrow('The job attempt was abandoned');
    expect(trace).not.toContain('did:createJobContext:count_job:1');
  });

  it('does not run a completed job again when the run store fails to record it, and records it once it can', async () => {
    const recorder = new JobExecutionManager(new FailingCompletionStore(1), scope.logger);

    const result = await recorder.executeJob(jobNamed('send_job'), {});

    expect(result).toEqual(
      expect.objectContaining({ state: 'completed', result: { sent: 1 }, logs: [expect.stringContaining('sent 1')] }),
    );
    expect(sendRuns).toBe(1);
    await expect(recorder.getStatus(result.runId)).resolves.toEqual(
      expect.objectContaining({
        state: 'completed',
        attempt: 1,
        result: { sent: 1 },
        logs: [expect.stringContaining('sent 1')],
      }),
    );
  });

  it('keeps a line logged while the retry of an attempt was written', async () => {
    const recorder = new JobExecutionManager(new LogDuringRetryStore(), scope.logger);

    const result = await recorder.executeJob(jobNamed('echo_job'), {});

    const logs = [
      expect.stringContaining('attempt 1'),
      expect.stringContaining('logged while the retry was written'),
      expect.stringContaining('attempt 2'),
    ];
    expect(result).toEqual(expect.objectContaining({ state: 'completed', logs }));
    await expect(recorder.getStatus(result.runId)).resolves.toEqual(expect.objectContaining({ logs }));
  });

  it("fails a completed job's run, not by running the job again, when the store keeps failing", async () => {
    const recorder = new JobExecutionManager(new FailingCompletionStore(2), scope.logger);

    await expect(recorder.executeJob(jobNamed('send_job'), {})).rejects.toMatchObject({ code: 'JOB_RESULT_NOT_KEPT' });
    expect(sendRuns).toBe(1);
    const [run] = await recorder.listRuns({ jobId: 'send_job' });
    expect(run).toMatchObject({ state: 'failed', attempt: 1, logs: [] });
  });

  it('records a thrown non-Error value as an Error', async () => {
    await expect(manager.executeJob(jobNamed('thrower_job'), {})).rejects.toThrow('not an error object');

    const [run] = await manager.listRuns({ jobId: 'thrower_job' });
    expect(run?.error).toEqual(expect.objectContaining({ message: 'not an error object', name: 'Error' }));
  });

  it("runs the job class's own hooks: static from the first stage, instance ones on the instance", async () => {
    const run = await runJob('hooked_job');

    expect(run).toEqual(expect.objectContaining({ state: 'completed', result: { greeting: 'hello world' } }));
    expect(trace.filter((entry) => entry.startsWith('hooked_job:'))).toEqual([
      'hooked_job:static:checkJobAuthorization:this-is-class=true',
      'hooked_job:instance:createJobContext:true',
      'hooked_job:instance:execute:attempt=1',
    ]);

    await expect(runJob('hooked_job', { who: 'mallory' })).rejects.toMatchObject({ code: 'JOB_NOT_AUTHORIZED' });
  });

  it("does not run an app's job hooks for another app's jobs", async () => {
    const run = await runJob('other_job');

    expect(run.state).toBe('completed');
    expect(trace).toEqual([]);
  });
});

describe('job attempt helpers', () => {
  it('retries until the last attempt, but never an outputSchema mismatch or a denial', () => {
    expect(willRetryJobAttempt(new Error('flaky'), 1, 3)).toBe(true);
    expect(willRetryJobAttempt(new Error('flaky'), 3, 3)).toBe(false);
    expect(willRetryJobAttempt(new InvalidOutputError(), 1, 3)).toBe(false);
    expect(willRetryJobAttempt(new JobNotAuthorizedError('x'), 1, 3)).toBe(false);
  });

  it('retries an attempt that ran past its timeout, in a job run and in a workflow step', () => {
    expect(willRetryJobAttempt(new JobTimeoutError('x', 20), 1, 3)).toBe(true);
    expect(willRetryJobAttempt(new WorkflowJobTimeoutError('x', 20), 1, 3)).toBe(true);
  });

  it.each([
    ['the apps kept changing', new EntryUpdatingError()],
    ['a lazy app did not load this time', new LazyAppLoadError('billing', true)],
    ['no skill bundle is loaded yet', new SkillBundleNotLoadedError('the first load is running')],
  ])('retries what was not run because %s, a job or a tool it called', (_reason, error) => {
    expect(willRetryJobAttempt(error, 1, 3)).toBe(true);
    expect(willRetryJobAttempt(error, 3, 3)).toBe(false);
    expect(willRetryJobAttempt(new CalledToolError('get_ticket', error), 1, 3)).toBe(true);
  });

  it('does not retry a lazy app that needs a fix to load', () => {
    expect(willRetryJobAttempt(new LazyAppLoadError('billing', false), 1, 3)).toBe(false);
  });

  it('reads the error a hook failed the flow with', () => {
    let failure: unknown;
    try {
      FlowControl.fail(new JobNotAuthorizedError('x'));
    } catch (error) {
      failure = error;
    }

    expect(willRetryJobAttempt(failure, 1, 3)).toBe(false);
  });

  it('backs off exponentially up to the cap', () => {
    expect(retryDelayMs({}, 1)).toBe(1000);
    expect(retryDelayMs({ backoffMs: 10, backoffMultiplier: 3 }, 3)).toBe(90);
    expect(retryDelayMs({ backoffMs: 10, backoffMultiplier: 10, maxBackoffMs: 50 }, 4)).toBe(50);
  });

  it('names no hook owner or class for a raw input without a job', () => {
    expect(ExecuteJobFlow.resolveHookOwnerId({}, {} as never)).toBeUndefined();
    expect(ExecuteJobFlow.resolveHookEntryClass({ job: 'count_job' })).toBeUndefined();
  });
});
