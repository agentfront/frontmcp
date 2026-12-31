import type { AuthoritiesContextBuilder } from '@frontmcp/auth';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { isProduction } from '@frontmcp/utils';

import { FlowControl } from '../common';
import { type JobEntry } from '../common/entries/job.entry';
import { type JobProgressTarget } from '../common/interfaces/job.interface';
import { type FrontMcpLogger } from '../common/interfaces/logger.interface';
import {
  MAX_JOB_TIMER_MS,
  type JobCleanup,
  type JobInterruptReason,
  type JobRetryConfig,
} from '../common/metadata/job.metadata';
import { type FrontMcpContext } from '../context';
import { contextStorageOf } from '../context/frontmcp-context-storage';
import {
  EntryUpdatingError,
  InvalidInputError,
  InvalidOutputError,
  isCalledToolError,
  JobAdmissionLostError,
  JobCancelledError,
  JobInterruptedError,
  JobTimeoutError,
  LazyAppLoadError,
  PublicMcpError,
  WorkflowJobTimeoutError,
  WorkloadEntryDisabledError,
} from '../errors';
import { answeringErrorOf, failureOf } from '../errors/mcp-answer';
import { shortenZodMessage } from '../errors/validation-issues';
import { outlasts } from '../provider/provider.lifecycle';
import { SkillBundleNotLoadedError } from '../skill/errors/skill-bundle-not-loaded.error';
import { type JobAdmissionGate, type JobAdmissionSlot } from './job-admission';
import { type RunOwnerRef } from './job-run-access';
import { type JobRunProgress } from './store/job-state.interface';

/** The flow that runs one attempt of a job. */
export const EXECUTE_JOB_FLOW = 'jobs:execute-job' as const;

/** How one attempt of a job run ended, as the run record keeps it. */
export type JobAttemptOutcome =
  | { state: 'completed'; attempt: number; result: unknown; logs: readonly string[] }
  | { state: 'retrying' | 'failed'; attempt: number; error: Error };

/**
 * Where the attempts of one job run record how they ended: the run's `JobExecutionManager`, which
 * writes the run record and sends the run's status notification. A workflow step has none: its
 * workflow run keeps the record.
 */
export interface JobRunRecorder {
  /** The run the attempts belong to. */
  readonly runId: string;
  /** The attempts the run allows, so an attempt that fails knows whether another one follows. */
  readonly maxAttempts: number;
  /**
   * Record that the job's `execute()` starts, once every check before it passed; rejects with why it must not, for a run
   * that was cancelled or ended meanwhile.
   */
  startAttempt?(attempt: number): Promise<void>;
  /** Write how an attempt ended to the run record, and notify about it. */
  recordAttempt(outcome: JobAttemptOutcome): Promise<void>;
  /** Keep the progress the job reported on the run record, and notify about it. */
  recordProgress?(progress: JobRunProgress): Promise<void>;
  /** Keep a line the job logged on the run record while the run goes on. */
  recordLog?(line: string): void;
  /** Keep the attempt's run of the job's `cleanup` (once), for a cancel that wins over the attempt's completion. */
  keepCleanup?(cleanup: (reason: JobInterruptReason) => Promise<void>): void;
  /** The attempt runs its job's `cleanup`: the attempt before it owes none any more. */
  cleanupStarted?(): void;
  /** Keep the answer `finalize` settled while a hook after it may still hold it, for a shutdown to wait for or record. */
  keepFinalized?(outcome: Extract<JobAttemptOutcome, { state: 'completed' }>): void;
}

/** The workflow step an attempt runs for. */
export interface JobAttemptWorkflowStep {
  /** The workflow's name. */
  name?: string;
  /** The step's id in the workflow. */
  stepId: string;
  /** The workflow run the step belongs to. */
  runId?: string;
}

/** One attempt of a job, as the `jobs:execute-job` flow runs it. */
export interface JobAttemptRequest {
  job: JobEntry;
  /** The job's input, before its `inputSchema` parses it. */
  input: unknown;
  /** 1 for the first attempt, 2 for the first retry, and so on. */
  attempt: number;
  /** The caller's auth, which the job's permissions are checked against. */
  authInfo: Partial<Record<string, unknown>>;
  /**
   * The context the attempt runs in: the caller's request context for an inline run, a context of
   * the run's own for a background run. Without one, the attempt runs in the active context, or the
   * flow creates one for `authInfo`.
   */
  context?: FrontMcpContext;
  /** Providers the caller built for the job, used only when it passes no `context`. */
  contextProviders?: unknown;
  /** The scope's authorities context builder, so the permission check reads roles as the server maps them. */
  authoritiesContextBuilder?: AuthoritiesContextBuilder;
  /** The stored owner of a detached run, whose WAG entry is checked before the attempt; never a credential. */
  runOwner?: RunOwnerRef;
  /** The registrant of a runtime workflow whose step the attempt runs, whose WAG entry is checked before it. */
  workflowRegistrant?: RunOwnerRef;
  /** The run the attempt records its outcome on; a workflow step has none. */
  run?: JobRunRecorder;
  /** The workflow step the attempt runs for, if any. */
  workflow?: JobAttemptWorkflowStep;
  /**
   * Aborted when the caller gave up on the attempt (the run was cancelled or interrupted, a workflow
   * step's timeout passed): a job not started yet is not started, and a started one reads it as
   * `this.signal` while its flow ends as failed and runs the job's `cleanup`.
   */
  signal?: AbortSignal;
  /** How long the job's `execute()` may run, in ms; unset or 0 for no limit. */
  timeoutMs?: number;
  /** The scope's admission; the attempt waits for a slot before its job is built. */
  admission?: JobAdmissionGate;
  /** The call the job's `progress()` notifies before protocol 2026-07-28: an inline run's caller. */
  progressTarget?: JobProgressTarget;
}

/**
 * Where an attempt leaves how to settle the answer its flow returned: an answer a hook gave that no stage checked (one
 * given after `finalize`, or by a hook that skipped it) is checked then, before the attempt returns it.
 */
export interface JobLateAnswer {
  resultOf?: (answer: JobAttemptResult) => Promise<JobAttemptResult>;
}

/** What a successful attempt returns. */
export interface JobAttemptResult {
  /** The job's result, as its `outputSchema` parses it. */
  result: unknown;
  /** What the job logged with `this.log()`. */
  logs: string[];
}

/**
 * Run one attempt of a job through the `jobs:execute-job` flow of the job's scope, so every hook on
 * that flow sees it: inline and background runs, each retry, and workflow steps (#700).
 *
 * @param request - The attempt to run
 * @returns The job's result and logs
 */
export async function runJobAttemptFlow(request: JobAttemptRequest): Promise<JobAttemptResult> {
  const { job, context } = request;
  const scope = job.providers.getActiveScope();
  // The slot the attempt's `admit` stage takes is freed here, however the flow ends.
  const admission: JobAdmissionSlot | undefined = request.admission?.slot();
  const lateAnswer: JobLateAnswer = {};
  const run = async () => {
    const answer = await scope.runFlowForOutput(EXECUTE_JOB_FLOW, {
      job,
      input: request.input,
      attempt: request.attempt,
      ctx: {
        authInfo: request.authInfo,
        contextProviders: context ? undefined : request.contextProviders,
        authoritiesContextBuilder: request.authoritiesContextBuilder,
        runOwner: request.runOwner,
        workflowRegistrant: request.workflowRegistrant,
        run: request.run,
        workflow: request.workflow,
        signal: request.signal,
        timeoutMs: request.timeoutMs,
        admission,
        progressTarget: request.progressTarget,
        lateAnswer,
      },
    });
    return lateAnswer.resultOf ? lateAnswer.resultOf(answer) : answer;
  };

  try {
    const storage = contextStorageOf(scope);
    return !context || !storage || storage.getStore() === context
      ? await run()
      : await storage.runWithContext(context, run);
  } finally {
    admission?.release();
  }
}

/**
 * The job's input as its `inputSchema` parses it. Input the schema refuses fails with `InvalidInputError`
 * (`INVALID_INPUT`, with the issues), which is not retried.
 */
export async function parseJobInput(job: JobEntry, input: unknown): ReturnType<JobEntry['parseInput']> {
  try {
    return await job.parseInput(input);
  } catch (error) {
    if (error instanceof z.ZodError) throw new InvalidInputError(`Invalid input for job "${job.name}"`, error.issues);
    throw error;
  }
}

/**
 * Whether a failed attempt is followed by another one. A result that failed the job's `outputSchema`
 * is not retried, because the job ran to completion and running it again would repeat its side
 * effects; nor is a `PublicMcpError` (bad input, a denial, a cancel, a shutdown, an admission refusal,
 * or a failure the job chose to report), which another attempt would only repeat. A timeout is, and so is a public
 * error that says to call again later, see {@link isNotReadyYet}. A failed `this.callTool()` (`CalledToolError`) is
 * judged by the error of the innermost tool that failed.
 */
export function willRetryJobAttempt(error: unknown, attempt: number, maxAttempts: number): boolean {
  if (attempt >= maxAttempts) return false;
  let cause = error instanceof FlowControl ? ((error as { originalError?: unknown }).originalError ?? error) : error;
  // A failed `this.callTool()`, maybe through tools calling tools: retried as the innermost tool's error would be
  while (isCalledToolError(cause)) cause = cause.cause;
  if (cause instanceof JobTimeoutError || cause instanceof WorkflowJobTimeoutError) return true;
  if (isNotReadyYet(cause)) return true;
  return !(cause instanceof PublicMcpError || cause instanceof InvalidOutputError);
}

/**
 * Whether the job, or the tool it called, was not run because the server was not ready for it: its apps kept changing, a
 * lazy app did not load this time, or no skill bundle is loaded yet.
 */
function isNotReadyYet(error: unknown): boolean {
  return (
    error instanceof EntryUpdatingError ||
    error instanceof SkillBundleNotLoadedError ||
    (error instanceof LazyAppLoadError && error.retryable)
  );
}

/** How long a job's `cleanup` may take when it sets no `timeoutMs`. */
const DEFAULT_CLEANUP_TIMEOUT_MS = 3_000;

/**
 * Run the job's `cleanup` on an attempt's instance, bounded by its own time limit; a throw or an overrun is
 * logged and changes nothing else.
 */
export async function runJobCleanup(
  job: JobEntry,
  jobContext: Parameters<JobCleanup>[0],
  reason: JobInterruptReason,
  logger: FrontMcpLogger,
): Promise<void> {
  const cleanup = job.metadata.cleanup;
  if (!cleanup) return;
  const run = typeof cleanup === 'function' ? cleanup : cleanup.run;
  const timeoutMs = cleanupTimeoutMs(job);
  try {
    if (await outlasts(() => run(jobContext, reason), timeoutMs)) {
      logger.warn(`cleanup: the ${reason} cleanup did not finish within ${timeoutMs} ms`);
    }
  } catch (error) {
    logger.warn(`cleanup: the ${reason} cleanup failed: ${toJobError(error).message}`);
  }
}

/** How long the job's `cleanup` may take: its own `timeoutMs`, else {@link DEFAULT_CLEANUP_TIMEOUT_MS}. */
export function cleanupTimeoutMs(job: JobEntry): number {
  const cleanup = job.metadata.cleanup;
  return (typeof cleanup === 'object' ? cleanup.timeoutMs : undefined) ?? DEFAULT_CLEANUP_TIMEOUT_MS;
}

/** What the job's `cleanup` is told about why its attempt stopped, from the reason its signal was aborted with. */
export function interruptReasonOf(reason: unknown): JobInterruptReason {
  if (reason instanceof JobCancelledError) return 'cancel';
  if (reason instanceof JobInterruptedError || reason instanceof JobAdmissionLostError) return 'interrupt';
  return 'timeout';
}

/** `work`'s outcome, or a rejection with `signal`'s reason as soon as it aborts; `work` itself keeps going. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    if (signal.aborted) aborted();
    else signal.addEventListener('abort', aborted, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

/**
 * `work`'s outcome, or a rejection with `signal`'s reason as soon as it aborts, or with `timedOut(timeoutMs)` once
 * `timeoutMs` passes (no limit when unset or 0); `work` itself keeps going.
 */
export async function settledWithin<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  timedOut: (timeoutMs: number) => Error,
): Promise<T> {
  if (!signal && !timeoutMs) return work;
  const bound = new AbortController();
  const follow = () => bound.abort(signal?.reason);
  if (signal?.aborted) follow();
  else signal?.addEventListener('abort', follow, { once: true });
  const stopTimer = timeoutMs ? afterDelay(timeoutMs, () => bound.abort(timedOut(timeoutMs))) : undefined;
  try {
    return await untilAborted(work, bound.signal);
  } finally {
    stopTimer?.();
    signal?.removeEventListener('abort', follow);
  }
}

/** Call `fire` once `ms` passed, a delay longer than one timer holds included; answers a function that stops it. */
export function afterDelay(ms: number, fire: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (left: number) => {
    timer = setTimeout(
      () => (left > MAX_JOB_TIMER_MS ? arm(left - MAX_JOB_TIMER_MS) : fire()),
      Math.min(left, MAX_JOB_TIMER_MS),
    );
  };
  arm(ms);
  return () => clearTimeout(timer);
}

/** Wait `ms`, or reject with `signal`'s reason as soon as it aborts. */
export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const aborted = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', aborted);
      resolve();
    }, ms);
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

// The WAG owner wait lives here, with the jobs chunk: job-run-access loads with chunks/http.js on every HTTP server,
// and an import of this module from there would load chunks/jobs.js at startup too (#2035)

/** The first wait before a WAG owner is checked again while the registry cannot be read; it doubles up to the maximum. */
export const OWNER_RECHECK_MS = 1_000;
export const MAX_OWNER_RECHECK_MS = 30_000;

/** Run a WAG owner check until it is made, backing off while the registry can't be read; `signal` stops it mid-check. */
export async function untilOwnerChecked(
  check: () => Promise<void>,
  signal: AbortSignal,
  onWait: (error: unknown, waitMs: number) => void,
): Promise<void> {
  for (let waitMs = OWNER_RECHECK_MS; ; waitMs = Math.min(waitMs * 2, MAX_OWNER_RECHECK_MS)) {
    try {
      await untilAborted(check(), signal);
      return;
    } catch (error) {
      if (error instanceof WorkloadEntryDisabledError) throw error;
      if (signal.aborted) throw signal.reason;
      onWait(error, waitMs);
    }
    await abortableDelay(waitMs, signal);
  }
}

/** How long to wait before the attempt after `attempt`, from the job's (or step's) retry config. */
export function retryDelayMs(retry: JobRetryConfig, attempt: number): number {
  const backoffMs = retry.backoffMs ?? 1000;
  const backoffMultiplier = retry.backoffMultiplier ?? 2;
  const maxBackoffMs = retry.maxBackoffMs ?? 60000;
  return Math.min(backoffMs * Math.pow(backoffMultiplier, attempt - 1), maxBackoffMs);
}

/** An Error for anything thrown. */
export function toJobError(error: unknown): Error {
  shortenZodMessage(error);
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * The error a run record keeps of `what` that failed, which the run's owner reads: its name and message. In production
 * an internal error's message is masked, as in every answer, and is in the log under the error id the masked one names.
 */
export function storedRunError(
  error: unknown,
  what: string,
  logger: Pick<FrontMcpLogger, 'error'>,
): { name: string; message: string } {
  const { name, message } = toJobError(error);
  if (!isProduction()) return { name, message };
  const answered = answeringErrorOf(failureOf(error), { method: 'tools/call', stage: 'framework' });
  if (!answered.isPublic) logger.error(`${what} failed (error ID: ${answered.errorId}): ${message}`);
  return { name, message: answered.getPublicMessage() };
}
