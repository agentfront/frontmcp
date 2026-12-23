// file: libs/sdk/src/job/flows/execute-job.flow.ts
import type { AuthoritiesContextBuilder } from '@frontmcp/auth';
import { internalZ as z } from '@frontmcp/lazy-zod';

import {
  Flow,
  FlowBase,
  FlowControl,
  FlowHooksOf,
  type FlowOutputOf,
  type FlowPlan,
  type FlowRunOptions,
  type JobInterruptReason,
  type ScopeEntry,
  type Token,
} from '../../common';
import { JobEntry } from '../../common/entries/job.entry';
import { JobContext } from '../../common/interfaces/job.interface';
import { runOnSurface } from '../../context/call-surface';
import { InternalMcpError, JobNotAuthorizedError, JobTimeoutError } from '../../errors';
import { entryClassHooksJoin } from '../../hooks/entry-class-hooks';
import { hooksBoundTo } from '../../hooks/hooks.utils';
import type ProviderRegistry from '../../provider/provider.registry';
import { type JobAdmissionSlot } from '../job-admission';
import {
  afterDelay,
  EXECUTE_JOB_FLOW,
  interruptReasonOf,
  parseJobInput,
  runJobCleanup,
  settledWithin,
  toJobError,
  untilAborted,
  untilOwnerChecked,
  willRetryJobAttempt,
  type JobAttemptOutcome,
  type JobAttemptResult,
  type JobAttemptWorkflowStep,
  type JobLateAnswer,
  type JobRunRecorder,
} from '../job-attempt';
import { jobContextProviders } from '../job-context-providers';
import {
  assertRunOwnerLive,
  assertWorkloadCallerLive,
  mayUseEntry,
  registrantRefOf,
  type RunOwnerRef,
} from '../job-run-access';
import { runnerOf } from '../runner/job-runner';
import { type JobRunProgress } from '../store/job-state.interface';

/** A job's input once its `inputSchema` parsed it. */
type JobInput = Awaited<ReturnType<JobEntry['parseInput']>>;
/** What a job's `execute()` returns, before its `outputSchema` parses it. */
type JobOutput = Parameters<JobEntry['parseOutput']>[0];

/** A job entry, typed with the default job generics that `create()` and the parse methods use. */
const jobEntrySchema = z.custom<JobEntry>((value) => value instanceof JobEntry, { message: 'Expected a job entry' });

const workflowStepSchema: z.ZodType<JobAttemptWorkflowStep> = z.object({
  name: z.string().optional(),
  stepId: z.string(),
  runId: z.string().optional(),
});

const inputSchema = z.object({
  /** The job to run, as the caller resolved it (a workflow resolves its steps from its own registry). */
  job: jobEntrySchema,
  /** The job's input, before its `inputSchema` parses it. */
  input: z.unknown(),
  /** 1 for the first attempt, 2 for the first retry, and so on. */
  attempt: z.number().int().min(1),
  ctx: z.object({
    authInfo: z.record(z.string(), z.unknown()),
    contextProviders: z.unknown().optional(),
    authoritiesContextBuilder: z.custom<AuthoritiesContextBuilder>().optional(),
    /** The stored owner of a detached run, checked as data: its WAG entry must be live. */
    runOwner: z.custom<RunOwnerRef>().optional(),
    /** The registrant of a runtime workflow whose step the attempt runs: its WAG entry must be live. */
    workflowRegistrant: z.custom<RunOwnerRef>().optional(),
    run: z.custom<JobRunRecorder>().optional(),
    workflow: workflowStepSchema.optional(),
    signal: z.instanceof(AbortSignal).optional(),
    /** How long the job's `execute()` may run, in ms; unset or 0 for no limit. */
    timeoutMs: z.number().int().nonnegative().optional(),
    /** The attempt's admission slot, freed by the caller once the flow ends. */
    admission: z.custom<JobAdmissionSlot>().optional(),
    /** The call the job's `progress()` notifies before protocol 2026-07-28: an inline run's caller. */
    progressTarget: z
      .object({ token: z.union([z.string(), z.number()]), requestId: z.union([z.string(), z.number()]).optional() })
      .optional(),
    /** Where an answer a hook gave that no stage checked is checked, for the caller to await. */
    lateAnswer: z.custom<JobLateAnswer>().optional(),
  }),
});

const outputSchema = z.object({
  /** The job's result, as its `outputSchema` parses it. */
  result: z.unknown(),
  /** What the job logged with `this.log()`. */
  logs: z.array(z.string()),
});

const stateSchema = z.object({
  job: jobEntrySchema,
  attempt: z.number(),
  /** The run this attempt belongs to; undefined for a workflow step. */
  runId: z.string().optional(),
  /** The workflow step this attempt runs for, if any. */
  workflow: workflowStepSchema.optional(),
  authInfo: z.record(z.string(), z.unknown()),
  /** The job's input as given; a hook before `validateInput` may replace it. */
  input: z.unknown(),
  /** The job's input as its `inputSchema` parsed it. */
  parsedInput: z.custom<JobInput>(),
  jobContext: z.instanceof(JobContext),
  /** Aborts the attempt: at its timeout, or when the caller's `ctx.signal` aborts; the job reads it as `this.signal`. */
  attemptAbort: z.instanceof(AbortController),
  /** What `execute()` returned, or passed to `this.respond()`. */
  output: z.custom<JobOutput>(),
  /** The attempt's answer: set by `validateOutput`, or by a hook that answered for the job with `respond()`. */
  answer: outputSchema,
  /** The answer a hook gave with `respond()`, until it is checked against the job's `outputSchema`. */
  answerToCheck: outputSchema,
  /** Why the attempt failed, set by the flow runner before the finalize stages. */
  flowError: z.instanceof(Error),
});

const plan = {
  pre: ['parseInput', 'checkJobAuthorization', 'validateInput', 'admit', 'createJobContext'],
  execute: ['execute', 'validateOutput'],
  error: ['cleanup'],
  finalize: ['updateRunState', 'finalize'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'jobs:execute-job': FlowRunOptions<
      ExecuteJobFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = EXECUTE_JOB_FLOW;

/** Where the hooks a job class declares join a run: instance methods run on the instance 'createJobContext' builds. */
export const jobClassHooksJoin = entryClassHooksJoin({ flow: name, plan, contextStage: 'createJobContext' });
const { Stage } = FlowHooksOf<'jobs:execute-job'>(name);

/** The job a run's raw input names. */
function jobOf(rawInput: unknown): JobEntry | undefined {
  const job = (rawInput as { job?: unknown } | undefined)?.job;
  return job instanceof JobEntry ? job : undefined;
}

/**
 * Runs one attempt of a job (#700). Every way a job runs goes through it: `execute_job`, inline or in
 * the background, each retry, each workflow step, and any in-process caller of the job execution
 * manager. So hooks on `jobs:execute-job` (audit, metrics, quota, authorization) see every attempt, and
 * the hooks a `@Job` class declares run on the job's own attempts.
 */
@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
})
export default class ExecuteJobFlow extends FlowBase<typeof name> {
  /**
   * The app a job belongs to, so the hooks of an app's plugins and providers run for that app's jobs
   * only. A job the server declares outside every app runs every app's hooks.
   */
  static override resolveHookOwnerId(rawInput: unknown, scope: ScopeEntry): string | undefined {
    const job = jobOf(rawInput);
    if (!job) return undefined;
    // The app whose provider registry the job is built on, or one below it (an ESM app's loaded version)
    const appProviders = job.providers.subtreeBelow(scope.providers as ProviderRegistry);
    return scope.apps.getApps().find((app) => app.providers === appProviders)?.id;
  }

  /** The class of the job, whose `static` hooks run from `parseInput` on (#701). */
  static override resolveHookEntryClass(rawInput: unknown): Token | undefined {
    return jobOf(rawInput)?.record.provide;
  }

  logger = this.scopeLogger.child('ExecuteJobFlow');

  /** Why the answer a hook gave was refused: the attempt fails with it instead of answering. */
  private refusedAnswer?: Error;
  /** Set once `finalize` settled the answer: a later `respond()` is checked for the caller to await. */
  private answerSettled = false;
  /** The answers hooks gave, as `respond()` received them, with their check once it started. */
  private readonly answerChecks = new Map<FlowOutputOf<typeof name>, Promise<JobAttemptResult> | undefined>();
  /** The job's `cleanup` for an aborted attempt, once it started: it runs once. */
  private cleaning?: Promise<void>;
  /** When the attempt's `ctx.timeoutMs` runs out: from the start of `execute()`, or of the first check of an answer. */
  private deadline?: number;

  @Stage('parseInput')
  async parseInput() {
    const { job, input, attempt, ctx } = this.input;
    this.state.set({ job, input, attempt, runId: ctx.run?.runId, workflow: ctx.workflow, authInfo: ctx.authInfo });
    this.logger = this.logger.child(`ExecuteJobFlow(${job.name})`);
    this.logger.verbose(`parseInput: attempt ${attempt}`);
  }

  /**
   * The job's `permissions` for `execute`, and that the caller registered it, for a job registered at runtime, checked
   * on every attempt, and the WAG entries of a caller that is a WAG principal, of the stored owner of a detached run, and
   * of the registrant of a runtime job or workflow. A denial is not retried. Both are checked within `ctx.signal` and `ctx.timeoutMs`, the `permissions` first; while the registry
   * cannot be read the attempt waits and checks both again, so each is fresh at admission. The job execution manager
   * also checks them when a run starts, before any run record exists, so a caller that may not run the job leaves no
   * state behind.
   */
  @Stage('checkJobAuthorization')
  async checkJobAuthorization() {
    const { job } = this.state.required;
    let refusal: { error: unknown } | undefined;
    await this.untilOwnersChecked(async () => {
      // A failed permission check ends the attempt; only a failed registry read is waited out
      refusal = await this.assertMayExecute().then(
        () => undefined,
        (error: unknown) => ({ error }),
      );
      if (refusal) return;
      await assertWorkloadCallerLive(this.scope.auth, this.state.authInfo);
      const { runOwner, workflowRegistrant } = this.input.ctx;
      const owners = [runOwner, workflowRegistrant, registrantRefOf(job)];
      for (const owner of owners) {
        if (owner) await assertRunOwnerLive(this.scope.auth, owner);
      }
    });
    if (refusal) throw refusal.error;
  }

  /** Refuse the attempt with `JobNotAuthorizedError` when the caller may not execute the job, as `mayUseEntry` decides. */
  private async assertMayExecute(): Promise<void> {
    const { job } = this.state.required;
    const { authInfo } = this.state;
    const { runOwner, authoritiesContextBuilder } = this.input.ctx;
    if (!(await mayUseEntry(job, ['execute'], { authInfo, runOwner, authoritiesContextBuilder }))) {
      this.logger.warn(`checkJobAuthorization: the caller may not execute "${job.name}"`);
      throw new JobNotAuthorizedError(job.name);
    }
  }

  /**
   * The input must match the job's `inputSchema`; a mismatch fails the attempt with `INVALID_INPUT`, which is not retried.
   * A cancel or shutdown stops the wait for an asynchronous validator, and past `ctx.timeoutMs` the attempt fails with
   * `JobTimeoutError`.
   */
  @Stage('validateInput')
  async validateInput() {
    const { job } = this.state.required;
    const { signal, timeoutMs } = this.input.ctx;
    const parsing = parseJobInput(job, this.state.input);
    const timedOut = (ms: number) => new JobTimeoutError(job.name, ms);
    try {
      this.state.set('parsedInput', await settledWithin(parsing, signal, timeoutMs, timedOut));
    } catch (error) {
      this.throwIfAborted();
      throw error;
    }
  }

  /**
   * Wait for a slot under `jobs.admission`; past its `maxWaitMs` the attempt is refused with
   * `JobAdmissionTimeoutError`, which is not retried. A cancel or shutdown stops the wait.
   */
  @Stage('admit')
  async admit() {
    const { job } = this.state.required;
    await this.input.ctx.admission?.acquire(job.name, this.input.ctx.signal);
  }

  /**
   * Build the job's instance for this attempt, with the CONTEXT-scoped providers of the context the
   * attempt runs in (#705), and load its `this.auth`. The hooks the job class declares as instance
   * methods join the run here.
   */
  @Stage('createJobContext')
  async createJobContext() {
    const { job, parsedInput } = this.state.required;
    const { ctx, attempt } = this.input;
    // Every flow run has a context: the caller's, the background run's own, or one the flow created
    const contextProviders = ctx.contextProviders ?? (await jobContextProviders(job, this.context));
    // An attempt its caller gave up on while its providers were built never builds the job.
    this.throwIfAborted();

    // A slot lost while the attempt runs stops it, as a cancel does
    const attemptAbort = abortControllerFollowing(ctx.signal, ctx.admission?.lost);
    this.state.set('attemptAbort', attemptAbort);
    const jobContext = job.create(parsedInput, {
      authInfo: this.state.authInfo ?? {},
      contextProviders,
      attempt,
      signal: attemptAbort.signal,
      onProgress: progressUntilAborted(ctx.run, attemptAbort.signal),
      // `this.runId` is the stored run's id: the job's run, or a step's workflow run
      runId: ctx.run?.runId ?? ctx.workflow?.runId,
      progressTarget: ctx.progressTarget,
      onLog: logsUntilAborted(ctx.run, attemptAbort.signal),
    });
    // `authorities.pipes` may be async: run them before any hook or execute() reads `this.auth`.
    await jobContext.loadAuthContext();
    this.throwIfAborted();

    this.appendContextHooks(hooksBoundTo(this.scope.hooks.getClsHooks(job.record.provide), jobContext));
    this.state.set('jobContext', jobContext);
    ctx.run?.keepCleanup?.((reason) => this.cleanupOnce(reason));
  }

  /**
   * Run the job's `execute()` on the `'job'` surface, in a worker thread of the offload pool for a job on the
   * worker runner. A value passed to `this.respond()` is its result.
   * Past `ctx.timeoutMs` the attempt is aborted with `JobTimeoutError`. An attempt that is aborted ends
   * at once with the abort's reason, however the job ends; `execute()` itself is not stopped.
   */
  @Stage('execute')
  async execute() {
    const { job, jobContext, parsedInput, attemptAbort } = this.state.required;
    this.throwIfAborted();
    const timeoutMs = this.input.ctx.timeoutMs;
    if (timeoutMs) this.deadline = Date.now() + timeoutMs;
    const timer = timeoutMs
      ? setTimeout(() => attemptAbort.abort(new JobTimeoutError(job.name, timeoutMs)), timeoutMs)
      : undefined;
    const onWorker = runnerOf(job, this.scope.metadata.jobs?.runner) === 'worker';
    let output: unknown;
    try {
      output = await untilAborted(
        runOnSurface('job', async () =>
          onWorker
            ? (await import('../../offload/run-job-in-worker.js')).runJobInWorker(
                jobContext,
                job,
                parsedInput,
                attemptAbort.signal,
              )
            : jobContext.execute(parsedInput),
        ),
        attemptAbort.signal,
      );
    } catch (error) {
      this.throwIfAborted();
      if (!(error instanceof FlowControl && error.type === 'respond')) throw toJobError(error);
      output = error.output;
    } finally {
      clearTimeout(timer);
    }
    this.throwIfAborted();
    this.state.set('output', output);
  }

  /**
   * The result must match the job's `outputSchema`, whose validator may be asynchronous; a mismatch fails the attempt,
   * which is not retried. A cancel or shutdown stops the wait, and past `ctx.timeoutMs` the attempt fails with
   * `JobTimeoutError`.
   */
  @Stage('validateOutput')
  async validateOutput() {
    this.throwIfAborted();
    const { job, jobContext } = this.state.required;
    let result: unknown;
    try {
      result = await this.withinAttempt(job.parseOutputAsync(this.state.output));
    } catch (error) {
      this.throwIfAborted();
      throw error;
    }
    this.state.set('answer', { result, logs: [...jobContext.getLogs()] });
  }

  /**
   * Run the job's `cleanup` when the attempt was aborted after its job was built: it timed out, the run
   * was cancelled, or the server shut down. It gets its own time limit, and its failure is logged.
   */
  @Stage('cleanup')
  async cleanup() {
    await this.cleanupIfAborted();
  }

  /**
   * Record how the attempt ended on the run record, and notify: `completed` with its result,
   * `retrying` when another attempt follows, `failed` when none does. A workflow step has no run
   * record of its own; its workflow run records the step.
   *
   * A run store that fails the write does not fail the attempt, which would run a completed job
   * again: the attempt ends as it did, and the manager records it once more. When a later hook may still
   * replace the answer (`ctx.lateAnswer`), the attempt is recorded as completed only once its answer is checked.
   */
  @Stage('updateRunState')
  async updateRunState() {
    await this.settleAnswer();
    const run = this.input.ctx.run;
    if (!run) return;
    const { attempt } = this.input;
    const { flowError, answer } = this.state;
    let outcome: JobAttemptOutcome;
    if (!flowError && answer) {
      if (this.input.ctx.lateAnswer) return;
      outcome = { state: 'completed', attempt, result: answer.result, logs: answer.logs };
    } else {
      const error = flowError ?? new InternalMcpError('The job attempt ended before it produced a result');
      outcome = { state: willRetryJobAttempt(error, attempt, run.maxAttempts) ? 'retrying' : 'failed', attempt, error };
    }
    try {
      await run.recordAttempt(outcome);
    } catch (error) {
      this.logger.warn(
        `updateRunState: could not record attempt ${attempt} as ${outcome.state}: ${toJobError(error).message}`,
      );
    }
  }

  @Stage('finalize')
  async finalize() {
    await this.settleAnswer();
    this.answerSettled = true;
    if (this.refusedAnswer) throw this.refusedAnswer;
    const { flowError, answer } = this.state;
    if (flowError || !answer) return;
    const { attempt, ctx } = this.input;
    ctx.run?.keepFinalized?.({ state: 'completed', attempt, result: answer.result, logs: answer.logs });
    this.respond(answer);
  }

  /**
   * Answer for the job. A hook's answer is checked against the job's `outputSchema`, as `execute()`'s result
   * is: undeclared fields are dropped, and a mismatch fails the attempt with `InvalidOutputError`. The check, which
   * may be asynchronous, runs before the attempt records or returns the answer; an answer no stage checked (given after
   * `finalize`, or by a hook that skipped it) is checked before the attempt returns it. A cancel, a shutdown or the
   * attempt's timeout stops the check, and runs the job's `cleanup`.
   */
  override respond(output: FlowOutputOf<typeof name>) {
    if (output === this.state.answer) throw FlowControl.respond(output);
    const answer = outputSchema.parse(output);
    const lateAnswer = this.input.ctx.lateAnswer;
    if (lateAnswer) {
      lateAnswer.resultOf ??= (returned) => this.resultOf(returned);
      this.answerChecks.set(answer, undefined);
      if (!this.answerSettled) this.state.set('answerToCheck', answer);
      throw FlowControl.respond(answer);
    }
    if (this.answerSettled) {
      const checked = { result: this.input.job.parseOutput(answer.result as JobOutput), logs: answer.logs };
      this.state.set('answer', checked);
      throw FlowControl.respond(checked);
    }
    this.state.set('answerToCheck', answer);
    throw FlowControl.respond(answer);
  }

  /** Check the answer a hook gave against the job's `outputSchema`: it becomes the answer, or the attempt fails. */
  private async settleAnswer(): Promise<void> {
    const answer = this.state.answerToCheck;
    if (!answer) return;
    this.state.set({ answerToCheck: undefined });
    try {
      this.state.set('answer', await this.checkOnce(answer));
    } catch (error) {
      this.refusedAnswer = toJobError(error);
      if (!this.state.flowError) this.state.set('flowError', this.refusedAnswer);
    }
  }

  /** The attempt's result for the answer its flow returned: a hook's answer is checked once, the flow's own as it is. */
  private async resultOf(answer: FlowOutputOf<typeof name>): Promise<JobAttemptResult> {
    return this.answerChecks.has(answer) ? this.checkOnce(answer) : answer;
  }

  /** The check of a hook's answer, started on the first call. */
  private checkOnce(answer: FlowOutputOf<typeof name>): Promise<JobAttemptResult> {
    let checking = this.answerChecks.get(answer);
    if (!checking) {
      checking = this.checkedAnswer(answer);
      this.answerChecks.set(answer, checking);
    }
    return checking;
  }

  /** A hook's answer as the job's `outputSchema` parses it; a check the attempt's abort stopped runs the cleanup first. */
  private async checkedAnswer(answer: FlowOutputOf<typeof name>): Promise<JobAttemptResult> {
    try {
      return {
        result: await this.withinAttempt(this.input.job.parseOutputAsync(answer.result as JobOutput)),
        logs: answer.logs,
      };
    } catch (error) {
      await this.cleanupIfAborted();
      throw toJobError(error);
    }
  }

  /** Run the job's `cleanup`, once, when the attempt was aborted after its job was built. */
  private cleanupIfAborted(): Promise<void> {
    const { attemptAbort } = this.state;
    if (!attemptAbort?.signal.aborted) return Promise.resolve();
    return this.cleanupOnce(interruptReasonOf(attemptAbort.signal.reason));
  }

  /** Run the job's `cleanup` once its job was built, the first time it is asked for. */
  private cleanupOnce(reason: JobInterruptReason): Promise<void> {
    const { job, jobContext } = this.state;
    if (!job || !jobContext) return Promise.resolve();
    this.cleaning ??= runJobCleanup(job, jobContext, reason, this.logger);
    return this.cleaning;
  }

  /**
   * `work`, stopped with the reason when the attempt is cancelled or the server shuts down, and with `JobTimeoutError`,
   * which aborts the attempt, once `ctx.timeoutMs` ran out; a value that came after that time is refused so too.
   */
  private async withinAttempt<T>(work: Promise<T>): Promise<T> {
    const { job, ctx } = this.input;
    const timeoutMs = ctx.timeoutMs;
    if (timeoutMs) this.deadline ??= Date.now() + timeoutMs;
    const attemptAbort = this.state.attemptAbort;
    const left = this.deadline === undefined ? undefined : Math.max(this.deadline - Date.now(), 1);
    const timedOut = () => {
      const error = new JobTimeoutError(job.name, timeoutMs ?? 0);
      attemptAbort?.abort(error);
      return error;
    };
    const value = await settledWithin(work, attemptAbort?.signal ?? ctx.signal, left, timedOut);
    if (this.deadline !== undefined && Date.now() > this.deadline) throw timedOut();
    return value;
  }

  /** Run the WAG owner checks until they are made, as a detached boot does; `JobTimeoutError` past `ctx.timeoutMs`. */
  private async untilOwnersChecked(check: () => Promise<void>): Promise<void> {
    const { job } = this.state.required;
    const { signal, timeoutMs } = this.input.ctx;
    const waiting = abortControllerFollowing(signal);
    const stopTimer = timeoutMs
      ? afterDelay(timeoutMs, () => waiting.abort(new JobTimeoutError(job.name, timeoutMs)))
      : undefined;
    const onWait = (error: unknown, waitMs: number) =>
      this.logger.warn(`checkJobAuthorization: the WAG owner could not be checked, again in ${waitMs} ms`, error);
    try {
      await untilOwnerChecked(check, waiting.signal, onWait);
    } catch (error) {
      this.throwIfAborted();
      throw error;
    } finally {
      stopTimer?.();
    }
  }

  private throwIfAborted(): void {
    const signal = this.state.attemptAbort?.signal ?? this.input.ctx.signal;
    if (!signal?.aborted) return;
    throw signal.reason instanceof Error ? signal.reason : new InternalMcpError('The job attempt was abandoned');
  }
}

/** A controller of its own for the attempt, aborted with the caller's reason when the caller's signal aborts. */
function abortControllerFollowing(...signals: Array<AbortSignal | undefined>): AbortController {
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal?.aborted) controller.abort(signal.reason);
    signal?.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller;
}

/** What the attempt's `this.log()` keeps on its run while it runs, until it is aborted; a workflow step keeps none. */
function logsUntilAborted(run: JobRunRecorder | undefined, signal: AbortSignal): ((line: string) => void) | undefined {
  const record = run?.recordLog?.bind(run);
  if (!record) return undefined;
  return (line) => {
    if (!signal.aborted) record(line);
  };
}

/** What the attempt's `this.progress()` keeps on its run, until the attempt is aborted; a workflow step keeps none. */
function progressUntilAborted(
  run: JobRunRecorder | undefined,
  signal: AbortSignal,
): ((progress: JobRunProgress) => Promise<void>) | undefined {
  const record = run?.recordProgress?.bind(run);
  if (!record) return undefined;
  return async (progress) => {
    if (!signal.aborted) await record(progress);
  };
}
