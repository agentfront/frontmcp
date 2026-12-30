import { normalizeIssuer } from '@frontmcp/auth';
import { getHostname, randomUUID, runRequestExclusive } from '@frontmcp/utils';

import { LatestValueFlusher } from '../../background-run/latest-value-flusher';
import { type ScopeEntry } from '../../common';
import { type JobEntry } from '../../common/entries/job.entry';
import { type WorkflowEntry } from '../../common/entries/workflow.entry';
import { type JobProgressTarget } from '../../common/interfaces/job.interface';
import { type FrontMcpLogger } from '../../common/interfaces/logger.interface';
import { type WorkflowExecutionResult } from '../../common/interfaces/workflow.interface';
import { type JobInterruptReason, type JobRunner } from '../../common/metadata/job.metadata';
import { FrontMcpContext } from '../../context';
import { contextStorageOf, keepRequestAlive } from '../../context/frontmcp-context-storage';
import {
  BackgroundRunNotStartedError,
  JobBackgroundLimitError,
  JobCancelledError,
  JobInterruptedError,
  JobNotAuthorizedError,
  JobResultNotKeptError,
  JobRunFinishedError,
  JobRunnerBootError,
  JobRunnerBusyError,
  JobRunnerUnavailableError,
  JobRunNotFoundError,
  JobTimeoutError,
  WorkflowTimeoutError,
  WorkloadEntryDisabledError,
} from '../../errors';
import { outlasts } from '../../provider/provider.lifecycle';
import { isAlive } from '../../task/helpers/process-liveness';
import {
  DEFAULT_WORKFLOW_TIMEOUT_MS,
  WorkflowEngine,
  type WorkflowStepRunResult,
} from '../../workflow/engine/workflow.engine';
import { parseWorkflowInput } from '../../workflow/workflow.utils';
import { backgroundCallerOf, BackgroundRunLimit, COUNT_AGAIN_AFTER_MS } from '../background-run-limit';
import { type JobAdmissionGate } from '../job-admission';
import {
  abortableDelay,
  cleanupTimeoutMs,
  MAX_OWNER_RECHECK_MS,
  OWNER_RECHECK_MS,
  retryDelayMs,
  runJobAttemptFlow,
  runJobCleanup,
  settledWithin,
  storedRunError,
  toJobError,
  willRetryJobAttempt,
  type JobAttemptOutcome,
  type JobAttemptResult,
  type JobRunRecorder,
} from '../job-attempt';
import { detachedRunContext, jobContextProviders } from '../job-context-providers';
import {
  assertRunOwnerLive,
  assertWorkloadCallerLive,
  callerSessionOf,
  isRegisteredByCaller,
  isStartedIn,
  jobRunUri,
  mayUseEntry,
  registrantRefOf,
  runOriginOf,
  runOwnerOf,
  runOwnerRefOf,
  runWorkloadOf,
  ungrantedJobOf,
  type RunOwnerRef,
} from '../job-run-access';
import { type JobRegistryInterface } from '../job.registry';
import { STARTED_RUNNER_SECONDS, startedRunnerOf, waitingRunnerOf } from '../runner/handed-over-runner';
import { type JobRunHandOver } from '../runner/job-run-hand-over';
import { runnerOf, spawnDetachedRunner, type DetachedRunnerProcess } from '../runner/job-runner';
import { RUNNER_HEARTBEAT_TTL_SECONDS, RunnerHeartbeat } from '../runner/run-flusher';
import { isCleanupPending } from '../store/cleanup-pending';
import {
  FINISHED_JOB_STATES,
  type JobCleanupPending,
  type JobExecutionState,
  type JobRunnerInfo,
  type JobRunProgress,
  type JobRunRecord,
  type JobStateStore,
  type UnfinishedRunCondition,
  type WorkflowRunRecord,
} from '../store/job-state.interface';
import { isUnfinishedRun } from '../store/unfinished-run';

/** How long an attempt of a job that sets no `timeout` may run. */
export const DEFAULT_JOB_TIMEOUT_MS = 300_000;

/** How often a detached run writes the progress it reported, and reads the store for a cancel. */
export const DETACHED_FLUSH_MS = 500;

/** How long a detached runner may take to boot before a missing heartbeat means it is gone. */
const DETACHED_BOOT_TTL_SECONDS = 60;

/** The pid of a detached runner whose process has not been recorded yet: its boot lease tells whether it lives. */
const BOOTING_PID = 0;

/** {@link DETACHED_FLUSH_MS} on a Worker, which may send a store 10,000 queries for one run (Cloudflare's limit for D1). */
const WORKER_FLUSH_MS = 2_000;

/** How often a server reads a detached run it watches. */
const DETACHED_WATCH_MS = 1_000;

/** How often a cleanup is taken over from an isolate that stopped during it, which the cleanup itself may cause. */
const MAX_CLEANUP_TAKEOVERS = 3;

/** How often a list of runs asks the store for one page, as settling can take each run of it out of the wanted state. */
const LIST_ROUNDS = 5;

/** How many abandoned runs an isolate of a Worker settles beside a run it starts, each with queries of that request. */
const ABANDONED_RUNS_AT_ONCE = 10;

export interface JobExecutionManagerOptions {
  /** How long an attempt of a job that sets no `timeout` may run, in ms; 0 for no limit. @default 300000 */
  defaultTimeoutMs?: number;
  /** How long a run of a workflow that sets no `timeout` may run, in ms; 0 for no limit. @default 600000 */
  defaultWorkflowTimeoutMs?: number;
  /** When attempts may start (`jobs.admission`); unset admits every attempt at once. */
  admission?: JobAdmissionGate;
  /** How often an active run reads the store for a cancel another process wrote, in ms; unset never reads it. */
  cancelPollMs?: number;
  /** Where the attempts of a job that sets no `runner` run (`jobs.runner`). @default 'inline' */
  runner?: JobRunner;
  /** The job of a run by its name, for a detached run's runner and the cleanup of a run whose runner is gone. */
  findJob?: (name: string) => JobEntry | undefined;
  /** The workflows by name, and the job registry their steps run on, for a detached workflow run's runner. */
  workflows?: { find(name: string): WorkflowEntry | undefined; jobs: JobRegistryInterface };
  /** Why this server cannot start a detached run, and what to do instead; unset when it can. */
  detachedUnavailable?: { why: string; remedy: string };
  /** Starts the process of a detached run. @default a process running the server's own command again */
  spawnDetached?: (runId: string) => DetachedRunnerProcess;
  /** How many detached runs this server holds at once, for all callers and for one (`jobs.detached`). */
  detachedLimits?: DetachedRunLimits;
  /**
   * The runs are those of a Worker's isolates, which stop without a shutdown and have no pid to look up: each run keeps
   * a heartbeat of its own in the store, and whoever starts a run settles some whose runner is gone.
   */
  inWorkerIsolates?: boolean;
  /** Hands each background run over to a place that outlives the request; unset, this process runs them. */
  handOver?: JobRunHandOver;
  /** Why this server can run nothing in the background, and what to do instead; unset when it can. */
  backgroundUnavailable?: { why: string; remedy: string };
  /** How many unfinished background runs one caller may have (`jobs.background.maxRunsPerCaller`); unset for no limit. */
  backgroundLimit?: number;
}

/** How many detached runs a server starts and keeps until they end: in all, and for one caller. */
export interface DetachedRunLimits {
  maxRuns: number;
  maxRunsPerCaller: number;
}

/**
 * The detached run limits of a server: `jobs.detached.maxRuns` (twice the CPUs, at least 4) and `maxRunsPerCaller` (4).
 * With machine-wide admission, at most its `concurrency` runs in all: more would only wait for a slot, each in a process.
 */
export function detachedRunLimitsOf(
  config: { maxRuns?: number; maxRunsPerCaller?: number } = {},
  admission?: { concurrency?: number; scope?: 'process' | 'machine' },
): DetachedRunLimits {
  const machineSlots = admission?.scope === 'machine' ? admission.concurrency : undefined;
  return {
    maxRuns: Math.min(config.maxRuns ?? Math.max(4, 2 * cpuCount()), machineSlots ?? Infinity),
    maxRunsPerCaller: config.maxRunsPerCaller ?? DEFAULT_DETACHED_RUNS_PER_CALLER,
  };
}

/** How many detached runs one caller holds at once unless `jobs.detached.maxRunsPerCaller` says otherwise. */
export const DEFAULT_DETACHED_RUNS_PER_CALLER = 4;

/** A detached run that takes a place of this server until it ends. */
interface HeldDetachedRun {
  /** The caller it counts for. */
  caller?: string;
  /** The runner this server started for it; absent when another process did. */
  startedRunner?: string;
}

/** A run this manager is executing: aborting its controller stops the run, and `settled` resolves once it ended. */
interface ActiveRun {
  controller: AbortController;
  settled: Promise<void>;
  /** Where the run's attempts record how they ended, for an inline job run. */
  recorder?: RunRecorder;
}

export interface ExecuteJobOptions {
  background?: boolean;
  sessionId?: string;
  authInfo?: Partial<Record<string, unknown>>;
  contextProviders?: unknown;
  /**
   * The caller's request context. Each attempt runs its `jobs:execute-job` flow in it, so
   * `this.context` and context accessors work inside the job; a background run gets a copy of its
   * own that outlives the request (#705), or, without one, a fresh context for `authInfo` (#700).
   */
  context?: FrontMcpContext;
  /**
   * The scope's authorities context builder, when one is configured. Passed
   * through so the permission guard resolves roles/claims using the server's
   * own `claimsMapping` rather than a second, divergent notion of where roles
   * live.
   */
  authoritiesContextBuilder?: import('@frontmcp/auth').AuthoritiesContextBuilder;
  /**
   * The progress token (`_meta.progressToken`) and JSON-RPC id of the call that runs the job, which the job's
   * `progress()` notifies under before protocol 2026-07-28. Only an inline run uses it: a background run's call
   * has ended.
   */
  progressTarget?: JobProgressTarget;
  /** When (epoch ms) the place of the run ends it: no retry starts after that. */
  endBefore?: number;
  /** The hash of the run token ({@link issueRunToken}) a caller without a subject reads its run with. */
  runTokenHash?: string;
  /**
   * The stored owner of a detached run, which runs with no caller credentials: as data, never a credential, its WAG
   * entry is checked before each attempt and each workflow step.
   */
  runOwner?: RunOwnerRef;
}

export interface ExecuteWorkflowOptions extends ExecuteJobOptions {
  /** The run's input, which the workflow's `inputSchema` checks. */
  workflowInput?: Record<string, unknown>;
}

/** A workflow run whose caller and input passed their checks, before its record is stored. */
interface PreparedWorkflowRun {
  record: WorkflowRunRecord;
  options: ExecuteWorkflowOptions;
}

export interface InlineJobResult {
  runId: string;
  result: unknown;
  state: JobExecutionState;
  logs: string[];
}

export interface BackgroundJobResult {
  runId: string;
  state: 'pending';
}

/**
 * Manages job and workflow executions, both inline (synchronous)
 * and background (async with status tracking).
 */
export class JobExecutionManager {
  private readonly stateStore: JobStateStore;
  private readonly logger: FrontMcpLogger;
  private readonly notifyFn?: (data: Record<string, unknown>) => Promise<void>;
  private readonly scope?: ScopeEntry;
  private readonly options: JobExecutionManagerOptions;
  private readonly activeRuns = new Map<string, ActiveRun>();
  /** The last write this process queued for each run, so the next one waits for it. */
  private readonly runWrites = new Map<string, Promise<unknown>>();
  /** This process as the runner of its inline and worker runs, alive in the store while it has any. */
  private backgroundLimit?: BackgroundRunLimit;
  private readonly heartbeat: RunnerHeartbeat;
  /** The detached runs this server watches, by run. */
  private readonly watchers = new Map<string, ReturnType<typeof setInterval>>();
  /** The detached runs this server started or watches until they end. */
  private readonly detachedRuns = new Map<string, HeldDetachedRun>();
  /** The cleanups of orphaned runs this process runs, by run: shutdown waits for them. */
  private readonly orphanCleanups = new Map<string, Promise<void>>();
  /** The progress writes of the detached runs this process runs, at most one per {@link DETACHED_FLUSH_MS}. */
  private readonly progressFlushers = new Map<string, LatestValueFlusher<JobRunProgress>>();
  /** The log writes of the job runs this process runs, at most one per {@link DETACHED_FLUSH_MS}. */
  private readonly logFlushers = new Map<string, LatestValueFlusher<string[]>>();
  /** When this isolate last looked for the runs other isolates of the Worker abandoned. */
  private lookedForAbandonedAt = 0;
  /** Aborts as the manager is disposed: a detached run waiting to check its owner stops waiting. */
  private readonly disposal = new AbortController();

  /**
   * @param scope - The scope the manager serves. A background run without a caller context gets a
   *   fresh context of this scope; without a scope, a job's own scope is used. Its subscribers to
   *   `job://runs/{runId}` are told when a run changes.
   */
  constructor(
    stateStore: JobStateStore,
    logger: FrontMcpLogger,
    notifyFn?: (data: Record<string, unknown>) => Promise<void>,
    scope?: ScopeEntry,
    options: JobExecutionManagerOptions = {},
  ) {
    this.stateStore = stateStore;
    this.logger = logger;
    this.notifyFn = notifyFn;
    this.scope = scope;
    this.options = options;
    this.heartbeat = this.newHeartbeat();
  }

  /** How often a run writes what it logged and the progress it reported. */
  private get flushMs(): number {
    return this.options.inWorkerIsolates ? WORKER_FLUSH_MS : DETACHED_FLUSH_MS;
  }

  private newHeartbeat(): RunnerHeartbeat {
    return new RunnerHeartbeat(this.stateStore, randomUUID(), (error) =>
      this.logger.warn(`Could not renew this server's job heartbeat: ${toJobError(error).message}`),
    );
  }

  /** The heartbeat of a run or cleanup this process runs: one each on a Worker, where a timer ends with its request. */
  private heartbeatOfRun(): RunnerHeartbeat {
    return this.options.inWorkerIsolates ? this.newHeartbeat() : this.heartbeat;
  }

  /**
   * Execute a job inline (synchronous) or in background.
   */
  async executeJob(
    job: JobEntry,
    input: unknown,
    opts: ExecuteJobOptions = {},
  ): Promise<InlineJobResult | BackgroundJobResult> {
    // Authorization choke point for a directly executed job
    // (GHSA-58v2-gpcc-jmqv) — the execute_job tool, a trigger, any in-process
    // caller. It runs BEFORE any run record is created, so an unauthorized
    // attempt leaves no state behind and background execution has no async
    // escape hatch. Each attempt's `jobs:execute-job` flow checks the execute
    // permissions again in its `checkJobAuthorization` stage, which is also
    // where workflow STEPS are checked (#700); `create` is checked here only.
    await this.assertMaySubmit(job, opts);
    this.settleAbandonedRuns();

    const runId = randomUUID();
    const retryConfig = job.metadata.retry ?? {};
    const maxAttempts = retryConfig.maxAttempts ?? 1;
    const runner = runnerOf(job, this.options.runner);

    const runRecord: JobRunRecord = {
      runId,
      jobId: job.metadata.id ?? job.name,
      jobName: job.name,
      sessionId: opts.sessionId,
      ...runOwnerOf(opts.authInfo, opts.authoritiesContextBuilder),
      ...runWorkloadOf(opts.authInfo),
      ...(opts.runTokenHash && { runTokenHash: opts.runTokenHash }),
      state: 'pending',
      input,
      startedAt: Date.now(),
      attempt: 1,
      maxAttempts,
      logs: [],
      background: runner === 'detached' || (opts.background ?? false),
      ...runOriginOf(this.scopeOf(job)),
    };

    if (runner === 'detached') return this.startDetached(job, runRecord);
    const create = await this.admitted(job, runRecord, opts, async (record: JobRunRecord) => {
      await this.stateStore.createRun(record);
      return true;
    });
    if (opts.background && this.options.handOver) {
      await this.handOver(job, runRecord, opts, create);
      return { runId, state: 'pending' };
    }

    // Alive in the store before the run is, so a server reconciling the store never takes it for an orphan
    const heartbeat = this.heartbeatOfRun();
    const release = await heartbeat.hold();
    try {
      await create({ ...runRecord, runner: this.ownRunner(runner, heartbeat) });
    } catch (error) {
      release();
      throw error;
    }

    if (opts.background) {
      const runOpts = withBackgroundContext(opts, this.scopeOf(job));
      const request = opts.context && runOpts.context;
      const running = this.startBackground(job, request, () => this.executeJobBackground(job, input, runId, runOpts))
        .catch(async (err) => {
          this.logger.error(`Background job execution failed: ${err}`);
          try {
            await this.updateState(runId, {
              state: 'failed',
              error: { message: err?.message ?? String(err), name: err?.name ?? 'Error' },
              completedAt: Date.now(),
            });
          } catch (updateErr) {
            this.logger.error(`Failed to update run state after error: ${updateErr}`);
          }
        })
        .finally(release);
      keepRequestAlive(running);
      return { runId, state: 'pending' };
    }

    // Inline execution
    try {
      return await this.executeJobInline(job, input, runId, opts);
    } finally {
      release();
    }
  }

  /**
   * Execute a workflow inline or in background. The caller must pass the workflow's `create` and `execute`
   * permissions, and the input its `inputSchema`, before the run is created.
   *
   * @throws JobNotAuthorizedError when the caller may not execute the workflow
   * @throws InvalidInputError when `workflowInput` doesn't match the workflow's `inputSchema`
   */
  async executeWorkflow(
    workflow: WorkflowEntry,
    jobRegistry: JobRegistryInterface,
    opts: ExecuteWorkflowOptions = {},
  ): Promise<InlineJobResult | BackgroundJobResult> {
    return this.submitWorkflow(workflow, jobRegistry, randomUUID(), opts);
  }

  /**
   * Start a background run of the workflow with the id `runId`, unless the store already holds a run with that id: a
   * trigger that may start the same run twice (a schedule's takeover after its holder died) gives it the same id.
   *
   * @returns Whether it started the run
   * @throws JobNotAuthorizedError when the caller may not execute the workflow
   * @throws InvalidInputError when `workflowInput` doesn't match the workflow's `inputSchema`
   * @internal
   */
  async startWorkflowRunOnce(
    workflow: WorkflowEntry,
    jobRegistry: JobRegistryInterface,
    runId: string,
    opts: Omit<ExecuteWorkflowOptions, 'background'>,
  ): Promise<boolean> {
    const existing = await this.stateStore.getRun(runId);
    if (existing) {
      await this.settled(existing);
      return false;
    }
    const run = await this.prepareWorkflowRun(workflow, runId, { ...opts, background: true });
    if (workflow.metadata.runner === 'detached') {
      return (
        (await this.startDetachedWorkflow(workflow, run.record, (record) => this.createRunIfAbsent(record))) !==
        undefined
      );
    }
    return (
      (await this.launchWorkflowRun(workflow, jobRegistry, run, (record) => this.createRunIfAbsent(record))) !==
      undefined
    );
  }

  private async submitWorkflow(
    workflow: WorkflowEntry,
    jobRegistry: JobRegistryInterface,
    runId: string,
    opts: ExecuteWorkflowOptions,
  ): Promise<InlineJobResult | BackgroundJobResult> {
    const run = await this.prepareWorkflowRun(workflow, runId, opts);
    this.settleAbandonedRuns();
    const create = async (record: WorkflowRunRecord) => {
      await this.stateStore.createRun(record);
      return true;
    };
    const started =
      workflow.metadata.runner === 'detached'
        ? await this.startDetachedWorkflow(workflow, run.record, create)
        : await this.launchWorkflowRun(workflow, jobRegistry, run, create);
    return started ?? { runId, state: 'pending' };
  }

  /** Store the run unless one with its id exists: atomically where the store offers `createRunIfAbsent`. */
  private async createRunIfAbsent(record: WorkflowRunRecord): Promise<boolean> {
    if (this.stateStore.createRunIfAbsent) return this.stateStore.createRunIfAbsent(record);
    if (await this.stateStore.getRun(record.runId)) return false;
    await this.stateStore.createRun(record);
    return true;
  }

  /** Check the caller and the input, and build the run's record; nothing is stored yet. */
  private async prepareWorkflowRun(
    workflow: WorkflowEntry,
    runId: string,
    opts: ExecuteWorkflowOptions,
  ): Promise<PreparedWorkflowRun> {
    await this.assertMaySubmit(workflow, opts);
    // Checked before the run exists, so bad input leaves no run behind
    const workflowInput = await parseWorkflowInput(workflow, opts.workflowInput);
    // A run that goes on elsewhere parses the input there, once, as a job's attempt does: it gets the caller's
    const runsElsewhere = workflow.metadata.runner === 'detached' || (opts.background && this.options.handOver);
    const storedInput = runsElsewhere ? (opts.workflowInput ?? {}) : workflowInput;
    const record: WorkflowRunRecord = {
      runId,
      jobId: workflow.metadata.id ?? workflow.name,
      jobName: workflow.name,
      workflowName: workflow.name,
      sessionId: opts.sessionId,
      ...runOwnerOf(opts.authInfo, opts.authoritiesContextBuilder),
      ...runWorkloadOf(opts.authInfo),
      ...(opts.runTokenHash && { runTokenHash: opts.runTokenHash }),
      state: 'pending',
      input: storedInput,
      startedAt: Date.now(),
      attempt: 1,
      maxAttempts: 1,
      logs: [],
      background: opts.background ?? false,
      stepResults: {},
      ...runOriginOf(this.scopeOf(workflow)),
    };
    return { record, options: { ...opts, workflowInput } };
  }

  /**
   * Store a run with `store`, then execute it inline, or start it in the background and answer at once; undefined when
   * `store` stored none. The run names its runner, as a job's does.
   */
  private async launchWorkflowRun(
    workflow: WorkflowEntry,
    jobRegistry: JobRegistryInterface,
    run: PreparedWorkflowRun,
    store: (record: WorkflowRunRecord) => Promise<boolean>,
  ): Promise<InlineJobResult | BackgroundJobResult | undefined> {
    const create = await this.admitted(workflow, run.record, run.options, store);
    if (run.options.background && this.options.handOver) {
      const isStarted = await this.handOver(workflow, run.record, run.options, create);
      return isStarted ? { runId: run.record.runId, state: 'pending' } : undefined;
    }
    const heartbeat = this.heartbeatOfRun();
    const release = await heartbeat.hold();
    let started: InlineJobResult | BackgroundJobResult | undefined;
    try {
      const created = await create({ ...run.record, runner: this.ownRunner('inline', heartbeat) });
      if (created) started = await this.runStoredWorkflow(workflow, jobRegistry, run, release);
      return started;
    } finally {
      // A background run holds it until it ends
      if (started?.state !== 'pending') release();
    }
  }

  private async runStoredWorkflow(
    workflow: WorkflowEntry,
    jobRegistry: JobRegistryInterface,
    { record, options: runOptions }: PreparedWorkflowRun,
    onEnd: () => void = () => undefined,
  ): Promise<InlineJobResult | BackgroundJobResult> {
    const { runId } = record;
    if (runOptions.background) {
      const runOpts = withBackgroundContext(runOptions, this.scopeOf(workflow));
      const request = runOptions.context && runOpts.context;
      const run = () => this.executeWorkflowBackground(workflow, jobRegistry, runId, runOpts);
      const running = this.startBackground(workflow, request, run)
        .catch(async (err) => {
          this.logger.error(`Background workflow execution failed: ${err}`);
          try {
            await this.updateState(runId, {
              state: 'failed',
              error: { message: err?.message ?? String(err), name: err?.name ?? 'Error' },
              completedAt: Date.now(),
            });
          } catch (updateErr) {
            this.logger.error(`Failed to update run state after error: ${updateErr}`);
          }
        })
        .finally(onEnd);
      keepRequestAlive(running);
      return { runId, state: 'pending' };
    }

    return this.executeWorkflowInline(workflow, jobRegistry, runId, runOptions);
  }

  /**
   * Start a background run, which outlives the request that started it, in a turn of its own where requests take turns.
   * All of it runs in `request`, the run's copy of the caller's, so that a channel handles its end as the caller's too.
   * A run started without a caller's context, such as one the server starts itself, has none and enters no request.
   */
  private startBackground<Result>(
    entry: JobEntry | WorkflowEntry,
    request: FrontMcpContext | undefined,
    run: () => Promise<Result>,
  ): Promise<Result> {
    const storage = request && contextStorageOf(this.scopeOf(entry));
    return runRequestExclusive(() => (storage ? storage.runWithContext(request, run) : run()));
  }

  /**
   * Throw unless the caller may submit a run of the entry: its `create` rules and its `execute` rules admit them, they
   * registered it, for an entry registered at runtime, and a WAG caller's entry is live.
   *
   * Uses the same error for "not authorized" as the tools use for "not found",
   * so a caller cannot enumerate which restricted jobs exist by comparing
   * responses.
   */
  private async assertMaySubmit(entry: JobEntry | WorkflowEntry, opts: ExecuteJobOptions): Promise<void> {
    const { name } = entry;
    for (const action of ['create', 'execute'] as const) {
      if (!(await mayUseEntry(this.scopeOf(entry), entry, [action], opts))) {
        this.logger.warn(`Execution of "${name}" denied: the caller may not ${action} it`);
        throw new JobNotAuthorizedError(name);
      }
    }
    this.assertStepAppsGranted(entry, opts.authInfo);
    await assertWorkloadCallerLive(this.authOf(entry), opts.authInfo);
    await this.assertRegistrantLive(entry);
  }

  /** A detached workflow run has no token to check its steps with, so the apps of their jobs are checked before it. */
  private assertStepAppsGranted(entry: JobEntry | WorkflowEntry, authInfo: ExecuteJobOptions['authInfo']): void {
    if (!('steps' in entry.metadata) || entry.metadata.runner !== 'detached') return;
    const jobName = ungrantedJobOf(this.scopeOf(entry), entry, this.options.workflows?.jobs, authInfo);
    if (jobName !== undefined) throw new JobNotAuthorizedError(jobName);
  }

  /** Throw `WorkloadEntryDisabledError` for a runtime job or workflow whose registrant's WAG entry is not live. */
  private async assertRegistrantLive(entry: JobEntry | WorkflowEntry): Promise<void> {
    const registrant = registrantRefOf(entry);
    if (registrant) await assertRunOwnerLive(this.authOf(entry), registrant);
  }

  /** The auth instance the WAG checks of an entry's runs read: the manager's scope, else the entry's own, as runs use. */
  private authOf(entry: JobEntry | WorkflowEntry): unknown {
    return this.scopeOf(entry).auth;
  }

  private scopeOf(entry: JobEntry | WorkflowEntry): ScopeEntry {
    return this.scope ?? entry.providers.getActiveScope();
  }

  /**
   * Get execution status.
   */
  async getStatus(runId: string): Promise<JobRunRecord | WorkflowRunRecord | null> {
    const record = await this.stateStore.getRun(runId);
    return record && this.settled(record);
  }

  /**
   * Cancel a job or workflow run: the cancel is written to the store first, where every process sharing it reads it,
   * then the run's `this.signal` is aborted with `JobCancelledError` when this process runs it (another
   * process polls the store and aborts its own run). A workflow run starts no more steps, and the attempts of its
   * running steps are aborted. The caller checks it may cancel the run.
   *
   * @throws JobRunNotFoundError for an unknown run
   * @throws JobRunFinishedError for a run that already ended
   */
  async cancel(runId: string): Promise<void> {
    const reason = new JobCancelledError(runId);
    const handedOver = await this.withOwnWritesDone(runId, async () => {
      const record = await this.stateStore.getRun(runId);
      if (!record) throw new JobRunNotFoundError(runId);
      if (FINISHED_JOB_STATES.has(record.state)) throw new JobRunFinishedError(runId, record.state);
      await this.stateStore.requestCancel?.(runId);
      if (!(await this.write(runId, { ...cancelledUpdate(reason), ...this.cleanupOwedBy(record) }))) {
        // The runner may have read this cancel and written `cancelled` itself first
        const ended = await this.stateStore.getRun(runId);
        if (ended?.state !== 'cancelled') throw new JobRunFinishedError(runId, ended?.state ?? 'completed');
      }
      return record.runner?.kind === 'durable-object' ? record : undefined;
    });
    this.activeRuns.get(runId)?.controller.abort(reason);
    if (handedOver) await this.tellCancelled(handedOver);
  }

  /** Tell the place a run was handed over to that it was cancelled, which it would else read in the store a bit later. */
  private async tellCancelled(record: JobRunRecord): Promise<void> {
    try {
      await this.options.handOver?.lookAgain(record);
    } catch (error) {
      this.logger.warn(`Could not tell run ${record.runId} that it was cancelled: ${toJobError(error).message}`);
    }
  }

  /** Stop a run this process executes, with `why`: it ends `interrupted`, and its job's cleanup runs. */
  interrupt(runId: string, why: string): void {
    this.activeRuns.get(runId)?.controller.abort(new JobInterruptedError(runId, why));
  }

  /** Read now, not at the next poll, whether another process cancelled or ended a run this one executes. */
  async lookAgain(runId: string): Promise<void> {
    const run = this.activeRuns.get(runId);
    if (run) await this.abortIfEnded(runId, run.controller);
  }

  /**
   * Interrupt every run this manager is executing, as the scope shuts down: each is aborted with
   * `JobInterruptedError`, runs its job's `cleanup`, and ends as `interrupted`. The cleanups of orphaned runs are
   * waited for too. With `timeoutMs`, waits for them at most that long, and logs each orphaned run whose cleanup did
   * not end: its `cleanupPending` mark stays in the store, and the next server that reconciles runs it.
   */
  async dispose(timeoutMs?: number): Promise<void> {
    this.disposal.abort();
    // The detached runs keep running in their own processes
    for (const watch of this.watchers.values()) clearInterval(watch);
    this.watchers.clear();
    this.detachedRuns.clear();
    const runs = [...this.activeRuns.entries()];
    for (const [runId, run] of runs) {
      // A run whose answer finalize settled keeps it: shutdown waits for the hook still holding it, and starts no retry
      if (run.recorder?.finalized) run.recorder.draining = true;
      else run.controller.abort(new JobInterruptedError(runId));
    }
    const orphanCleanups = [...this.orphanCleanups.values()];
    const ended = () => Promise.all([...runs.map(([, run]) => run.settled), ...orphanCleanups]);
    if (timeoutMs === undefined) {
      await ended();
    } else if (await outlasts(ended, timeoutMs)) {
      for (const [runId, run] of runs) await this.handOffFinalized(runId, run);
      if (runs.length > 0) this.logger.warn(`The interrupted job runs did not end within ${timeoutMs} ms`);
      for (const runId of this.orphanCleanups.keys()) {
        this.logger.warn(`The cleanup of orphaned run ${runId} did not end before shutdown`);
      }
    }
  }

  /** Record the answer finalize settled for a run a hook still holds at the end of shutdown, so its caller can read it. */
  private async handOffFinalized(runId: string, run: ActiveRun): Promise<void> {
    const finalized = run.recorder?.finalized;
    if (!finalized || !this.activeRuns.has(runId)) return;
    try {
      await run.recorder?.ensureRecorded(finalized);
      this.logger.warn(`A hook still held the answer of run ${runId} at shutdown; the run was recorded as completed`);
    } catch (error) {
      this.logger.warn(`Could not record the answer of run ${runId} at shutdown: ${toJobError(error).message}`);
    }
  }

  /**
   * Settle the job runs a dead runner left unfinished in the store, and watch the detached runs whose runner is
   * alive. A run whose runner is gone (its heartbeat expired in the store, and its pid does not run on this host)
   * ends `interrupted` and its job's cleanup runs here, or `failed` with `JobRunnerBootError` when its detached
   * runner never took it over. An ended run whose cleanup is still owed (its `cleanupPending` mark outlived the
   * process running the cleanup) gets its cleanup here. One process settles each run and runs each owed cleanup,
   * however many reconcile at once. A run of another server that shares the store is left to that server.
   */
  async reconcile(): Promise<void> {
    for (const record of await this.stateStore.listRuns()) {
      if (this.scope && !isStartedIn(this.scope, record)) continue;
      if (record.cleanupPending) {
        await this.resumeCleanup(record, record.cleanupPending).catch((error: unknown) =>
          this.logger.warn(`Could not run the cleanup run ${record.runId} owes: ${toJobError(error).message}`),
        );
      }
      if (FINISHED_JOB_STATES.has(record.state) || !record.runner) continue;
      if (await this.runnerGone(record.runner, record.startedAt)) await this.endOrphan(record);
      else if (record.runner.kind === 'detached') {
        if (!this.detachedRuns.has(record.runId)) this.detachedRuns.set(record.runId, { caller: callerKeyOf(record) });
        this.watch(record.runId);
      }
    }
  }

  /**
   * Run a detached run in this process, which becomes its runner: its pid goes on the record, its heartbeat in
   * the store, its attempts run as an inline run's do, and its progress is written every 500 ms at most. A cancel
   * written to the store is read every 500 ms. An unknown or finished run is left alone.
   */
  async runDetached(runId: string): Promise<void> {
    const record = await this.stateStore.getRun(runId);
    if (!record?.runner || FINISHED_JOB_STATES.has(record.state)) return;
    if ('workflowName' in record) return this.runDetachedWorkflow(record);
    const job = this.options.findJob?.(record.jobName);
    if (!job) {
      await this.failToBoot(record, `the server has no job named "${record.jobName}"`);
      return;
    }
    const warn = (error: unknown) => this.logger.warn(`Detached run ${runId}: ${toJobError(error).message}`);
    // Held from here, so the runner stays alive to reconciliation while it waits to check the run's owner
    const release = await new RunnerHeartbeat(this.stateStore, record.runner.id, warn).hold();
    try {
      if (await this.refusesRunOwner(record, job)) return;
      const runner = { ...record.runner, pid: currentPid(), hostname: getHostname() };
      if (!(await this.updateState(runId, { runner }))) return;
      const opts = withBackgroundContext<ExecuteJobOptions>(
        { sessionId: record.sessionId, authInfo: {}, runOwner: runOwnerRefOf(record) },
        this.scope ?? job.providers.getActiveScope(),
      );
      await this.executeStoredJob(job, record, opts);
    } finally {
      release();
    }
  }

  /** Run a stored job run, whose end is in its record. The progress it reports is written every so often only. */
  private async executeStoredJob(
    job: JobEntry,
    { runId, input }: JobRunRecord,
    opts: ExecuteJobOptions,
  ): Promise<void> {
    const flusher = new LatestValueFlusher<JobRunProgress>(
      (progress) => this.updateState(runId, { progress }).then(() => undefined),
      this.flushMs,
      (error) => this.logger.warn(`Could not keep the progress of run ${runId}: ${toJobError(error).message}`),
    );
    this.progressFlushers.set(runId, flusher);
    try {
      await this.executeJobInline(job, input, runId, opts).catch(() => undefined);
    } finally {
      flusher.stop();
      this.progressFlushers.delete(runId);
    }
  }

  /** The stored input of a workflow run, parsed once, as a stored job's attempt parses its own, within its timeout. */
  private storedWorkflowInput(workflow: WorkflowEntry, record: WorkflowRunRecord): Promise<Record<string, unknown>> {
    const timeoutMs = workflow.metadata.timeout ?? this.options.defaultWorkflowTimeoutMs ?? DEFAULT_WORKFLOW_TIMEOUT_MS;
    const parsing = parseWorkflowInput(workflow, record.input as Record<string, unknown> | undefined);
    return settledWithin(parsing, undefined, timeoutMs, (ms) => new WorkflowTimeoutError(workflow.name, ms));
  }

  // ---- Runs handed over to another place, such as a Durable Object of their own ----

  /**
   * `create` for a run whose caller may start it, as {@link admitBackgroundRun} checks for a background run. When storing
   * the run takes long, its place in the count may be given away: it is counted again, and ended when none is left.
   */
  private async admitted<Run extends JobRunRecord>(
    entry: JobEntry | WorkflowEntry,
    run: Run,
    opts: ExecuteJobOptions,
    create: (record: Run) => Promise<boolean>,
  ): Promise<(record: Run) => Promise<boolean>> {
    if (!opts.background) return create;
    const countedAt = Date.now();
    await this.admitBackgroundRun(entry, run, opts);
    return async (record) => {
      if (!(await create(record))) return false;
      if (Date.now() - countedAt < COUNT_AGAIN_AFTER_MS) return true;
      try {
        await this.admitBackgroundRun(entry, record, opts);
      } catch (error) {
        await this.endRun(record, toJobError(error));
        throw error;
      }
      return true;
    };
  }

  /** Refuses a background run that nothing here runs, or that is one more than its caller may have; none is stored. */
  private async admitBackgroundRun(
    entry: JobEntry | WorkflowEntry,
    record: JobRunRecord,
    opts: ExecuteJobOptions,
  ): Promise<void> {
    const { backgroundUnavailable, backgroundLimit } = this.options;
    const kind = 'workflowName' in record ? 'Workflow' : 'Job';
    if (backgroundUnavailable) {
      throw new JobRunnerUnavailableError(entry.name, backgroundUnavailable.why, backgroundUnavailable.remedy, kind);
    }
    if (this.options.handOver && isRegisteredByCaller(entry)) {
      const why = 'it was registered at runtime, and the place of a background run does not have it';
      const remedy = 'Run it with background: false, or declare it with @Workflow';
      throw new JobRunnerUnavailableError(entry.name, why, remedy, kind);
    }
    if (!backgroundLimit) return;
    const limit = (this.backgroundLimit ??= new BackgroundRunLimit(this.stateStore, backgroundLimit, (runId) =>
      this.getStatus(runId),
    ));
    if (await limit.take(backgroundCallerOf(record, opts.authInfo), record.runId)) return;
    this.logger.warn(`Background run of "${entry.name}" refused: its caller has ${backgroundLimit} unfinished runs`);
    throw new JobBackgroundLimitError(entry.name, backgroundLimit, kind);
  }

  /**
   * Store a background run with `create` and hand it over; false when `create` declined it. A run that surely did not
   * reach the other place ends `failed`, and its caller gets the error.
   */
  private async handOver<Run extends JobRunRecord>(
    entry: JobEntry | WorkflowEntry,
    run: Run,
    opts: ExecuteJobOptions,
    create: (record: Run) => Promise<boolean>,
  ): Promise<boolean> {
    const { handOver } = this.options;
    if (!handOver) return false;
    const { runner, aliveSeconds, start } = await handOver.prepare(
      run,
      withBackgroundContext(opts, this.scopeOf(entry)),
    );
    await this.stateStore.touchRunner?.(runner.id, aliveSeconds);
    const record = { ...run, runner };
    if (!(await create(record))) return false;
    try {
      await start();
    } catch (error) {
      this.logger.error(`The hand-over of run ${run.runId} was not confirmed: ${reasonOf(error)}`);
      const notStarted = new BackgroundRunNotStartedError('its hand-over failed');
      if (await this.endRun(record, notStarted)) throw notStarted;
    }
    return true;
  }

  /**
   * Run a run that was handed over to this process, as its caller; once, however often it is asked for. The caller is
   * checked as when they started it: a run they may not start any more ends `failed`.
   */
  async runHandedOver(runId: string, opts: ExecuteJobOptions): Promise<void> {
    const waiting = waitingRunnerOf(runId);
    const record = await this.stateStore.getRun(runId);
    if (!record || record.runner?.id !== waiting.id) return;
    const runner = startedRunnerOf(runId);
    await this.stateStore.touchRunner?.(runner.id, STARTED_RUNNER_SECONDS);
    // A cancel, an end or another start that landed first wins
    if (!(await this.withRunLock(runId, () => this.write(runId, { runner }, { ifRunner: waiting })))) return;
    const options = { ...opts, sessionId: record.sessionId };
    try {
      if ('workflowName' in record) await this.runHandedOverWorkflow(record, options);
      else {
        const job = this.options.findJob?.(record.jobName);
        if (!job) throw new BackgroundRunNotStartedError(`the server has no job named "${record.jobName}"`);
        await this.assertMaySubmit(job, options);
        await this.executeStoredJob(job, record, options);
      }
    } catch (error) {
      this.logger.warn(`Run ${runId} did not start: ${reasonOf(error)}`);
      await this.endRun({ ...record, runner }, toJobError(error));
    }
  }

  private async runHandedOverWorkflow(record: WorkflowRunRecord, opts: ExecuteJobOptions): Promise<void> {
    const { workflows } = this.options;
    const workflow = workflows?.find(record.workflowName);
    if (!workflows || !workflow) {
      throw new BackgroundRunNotStartedError(`the server has no workflow named "${record.workflowName}"`);
    }
    await this.assertMaySubmit(workflow, opts);
    const workflowInput = await this.storedWorkflowInput(workflow, record);
    const options = { ...opts, workflowInput };
    await this.executeWorkflowInline(workflow, workflows.jobs, record.runId, options).catch(() => undefined);
  }

  /** End a run that was handed over to this process and may not start; one that started before goes on. */
  async refuseHandedOver(runId: string): Promise<void> {
    const record = await this.stateStore.getRun(runId);
    if (record?.runner?.id === waitingRunnerOf(runId).id) await this.endHandedOver(runId);
  }

  /** End a run that was handed over to this process and is over there, and run the cleanup it owes. */
  async endHandedOver(runId: string): Promise<void> {
    const record = await this.stateStore.getRun(runId);
    const pending = record?.cleanupPending;
    if (pending) await this.resumeCleanup(record, pending, pending.runner.id === startedRunnerOf(runId).id);
    else if (record && !FINISHED_JOB_STATES.has(record.state)) await this.endOrphan(record);
  }

  /** Run a detached workflow run in this process, which becomes its runner, as `runDetached()` runs a job's. */
  private async runDetachedWorkflow(record: WorkflowRunRecord): Promise<void> {
    const { runId } = record;
    const workflow = this.options.workflows?.find(record.workflowName);
    const runner = record.runner;
    if (!workflow || !runner) {
      await this.failToBoot(record, `the server has no workflow named "${record.workflowName}"`);
      return;
    }
    // Held from here, so the boot lease cannot lapse while the owner or an asynchronous validator is checked
    const warn = (error: unknown) => this.logger.warn(`Detached run ${runId}: ${toJobError(error).message}`);
    const release = await new RunnerHeartbeat(this.stateStore, runner.id, warn).hold();
    try {
      if (await this.refusesRunOwner(record, workflow)) return;
      let workflowInput: Record<string, unknown>;
      try {
        workflowInput = await this.storedWorkflowInput(workflow, record);
      } catch (error) {
        await this.endRun(record, toJobError(error));
        return;
      }
      if (!(await this.updateState(runId, { runner: { ...runner, pid: currentPid(), hostname: getHostname() } })))
        return;
      const opts = withBackgroundContext<ExecuteWorkflowOptions>(
        { sessionId: record.sessionId, authInfo: {}, runOwner: runOwnerRefOf(record), workflowInput },
        this.scope ?? workflow.providers.getActiveScope(),
      );
      const jobs = this.options.workflows?.jobs;
      if (!jobs) throw new JobRunnerBootError(runId, 'the server has no jobs for the steps');
      await this.executeWorkflowInline(workflow, jobs, runId, opts).catch(() => undefined);
    } finally {
      release();
    }
  }

  /**
   * List runs with optional filters. With `state` and `limit`, a list behind many stopped runs can be shorter.
   */
  async listRuns(opts?: {
    jobId?: string;
    sessionId?: string;
    state?: JobExecutionState;
    limit?: number;
  }): Promise<(JobRunRecord | WorkflowRunRecord)[]> {
    let listed: (JobRunRecord | WorkflowRunRecord)[] = [];
    for (let round = 0; round < LIST_ROUNDS; round++) {
      const runs = await this.stateStore.listRuns(opts);
      const settled = await Promise.all(runs.map((run) => this.settled(run)));
      listed = opts?.state ? settled.filter(({ state }) => state === opts.state) : settled;
      const mayHaveMore = listed.length < runs.length && runs.length === opts?.limit;
      if (!mayHaveMore) break;
    }
    return listed;
  }

  // ---- Private: runs whose runner stopped ----

  /**
   * The run as it is now. Whoever reads a run whose runner is gone ends it first, once across the processes sharing the
   * store, and runs the cleanup it owes. It is never started again.
   */
  private async settled<Run extends JobRunRecord | WorkflowRunRecord>(record: Run): Promise<Run> {
    return this.settle(record).catch((error: unknown) => {
      this.logNotSettled(record, error);
      return record;
    });
  }

  private async settle<Run extends JobRunRecord | WorkflowRunRecord>(record: Run): Promise<Run> {
    if (this.scope && !isStartedIn(this.scope, record)) return record;
    if (record.cleanupPending) await this.resumeCleanup(record, record.cleanupPending);
    else if (await this.isAbandoned(record)) await this.endOrphan(record);
    else return record;
    return ((await this.stateStore.getRun(record.runId)) as Run | null) ?? record;
  }

  private logNotSettled({ runId }: { runId: string }, error: unknown): void {
    this.logger.warn(`Could not settle run ${runId}, whose runner is gone: ${toJobError(error).message}`);
  }

  /** Whether a run is unfinished and nothing runs it any more. */
  private async isAbandoned(record: JobRunRecord): Promise<boolean> {
    if (FINISHED_JOB_STATES.has(record.state) || !record.runner) return false;
    return this.runnerGone(record.runner, record.startedAt);
  }

  /**
   * Settle runs that other isolates abandoned: their caller got no answer, so nobody else may ask for them. It goes on
   * beside the run that starts, once in the time a heartbeat lasts.
   */
  private settleAbandonedRuns(): void {
    const isDue = Date.now() - this.lookedForAbandonedAt >= RUNNER_HEARTBEAT_TTL_SECONDS * 1_000;
    if (!isDue) return;
    const settling = this.endAbandonedRuns().catch((error: unknown) =>
      this.logger.warn(`Could not look for abandoned runs: ${toJobError(error).message}`),
    );
    keepRequestAlive(settling);
  }

  /**
   * End the runs that isolates of the Worker abandoned as they stopped, some at a time, and run their cleanup.
   *
   * @throws the first failure, once each of them had its turn
   */
  async endAbandonedRuns(): Promise<void> {
    if (!this.options.inWorkerIsolates) return;
    this.lookedForAbandonedAt = Date.now();
    const abandoned = (await this.stateStore.listAbandonedRuns?.(ABANDONED_RUNS_AT_ONCE)) ?? [];
    const failures: unknown[] = [];
    for (const run of abandoned) {
      await this.settle(run).catch((error: unknown) => {
        this.logNotSettled(run, error);
        failures.push(error);
      });
    }
    if (failures.length > 0) throw failures[0];
  }

  // ---- Private: detached runs ----

  /**
   * Start a detached run: a heartbeat that lasts while its process boots, the process, then the run record with
   * that process as its runner. Answers at once; this server watches the run until it ends.
   */
  private async startDetached(job: JobEntry, record: JobRunRecord): Promise<BackgroundJobResult> {
    const unavailable = this.options.detachedUnavailable;
    if (unavailable) throw new JobRunnerUnavailableError(job.name, unavailable.why, unavailable.remedy);
    this.reserveDetached(job.name, record, 'Job');
    try {
      const runner: JobRunnerInfo = { kind: 'detached', id: randomUUID(), pid: 0, hostname: getHostname() };
      await this.stateStore.touchRunner?.(runner.id, DETACHED_BOOT_TTL_SECONDS);
      const child = this.spawnRunner(record.runId, runner.id);
      const created = this.stateStore.createRun({ ...record, runner: { ...runner, pid: child.pid ?? 0 } });
      child.once('error', (error) => {
        void created.then(
          () => this.failToBoot(record, error.message),
          () => undefined,
        );
      });
      await created;
    } catch (error) {
      this.detachedRuns.delete(record.runId);
      throw error;
    }
    this.watch(record.runId);
    return { runId: record.runId, state: 'pending' };
  }

  /**
   * Count a detached run against the server's limits before anything of it exists: every caller's runs together, and
   * one caller's. A run that would exceed one is refused with `JobRunnerBusyError`, and no process is started for it.
   */
  private reserveDetached(name: string, record: JobRunRecord, kind: 'Job' | 'Workflow'): void {
    const limits = this.options.detachedLimits ?? detachedRunLimitsOf();
    if (this.detachedRuns.size >= limits.maxRuns) {
      this.logger.warn(`Detached run of "${name}" refused: ${this.detachedRuns.size} detached runs are active`);
      throw new JobRunnerBusyError(name, this.detachedRuns.size, 'server', kind);
    }
    const caller = callerKeyOf(record);
    if (caller !== undefined) {
      let held = 0;
      for (const holder of this.detachedRuns.values()) if (holder.caller === caller) held++;
      if (held >= limits.maxRunsPerCaller) throw new JobRunnerBusyError(name, held, 'caller', kind);
    }
    this.detachedRuns.set(record.runId, { caller });
  }

  /** Start a detached run's process; one that can't be started is logged and refused with `JobRunnerBootError`. */
  private spawnRunner(runId: string, runnerId: string): DetachedRunnerProcess {
    try {
      const child = (this.options.spawnDetached ?? spawnDetachedRunner)(runId);
      const held = this.detachedRuns.get(runId);
      if (held) held.startedRunner = runnerId;
      return child;
    } catch (error) {
      const reason = toJobError(error).message;
      this.logger.error(`The detached runner of run ${runId} could not be started: ${reason}`);
      throw new JobRunnerBootError(runId, reason);
    }
  }

  /**
   * Start a detached workflow run. The run is stored first, through `create`, which may decline it (a run another
   * process started already), with no process of its own, under its boot lease, until the process it then starts is
   * recorded or takes the run over; a process that can't be started ends the run with `JobRunnerBootError`. Answers at once; this server watches the
   * run until it ends. Answers undefined when `create` declined.
   */
  private async startDetachedWorkflow(
    workflow: WorkflowEntry,
    record: WorkflowRunRecord,
    create: (record: WorkflowRunRecord) => Promise<boolean>,
  ): Promise<BackgroundJobResult | undefined> {
    const unavailable = this.options.detachedUnavailable;
    if (unavailable) {
      throw new JobRunnerUnavailableError(workflow.name, unavailable.why, unavailable.remedy, 'Workflow');
    }
    // Another call is starting a run of this id: it holds the reservation, which this one must not count or release
    if (this.detachedRuns.has(record.runId)) return undefined;
    this.reserveDetached(workflow.name, record, 'Workflow');
    const runner: JobRunnerInfo = { kind: 'detached', id: randomUUID(), pid: BOOTING_PID, hostname: getHostname() };
    const stored: WorkflowRunRecord = { ...record, background: true, runner };
    let child: DetachedRunnerProcess;
    try {
      await this.stateStore.touchRunner?.(runner.id, DETACHED_BOOT_TTL_SECONDS);
      if (!(await create(stored))) {
        this.detachedRuns.delete(record.runId);
        return undefined;
      }
    } catch (error) {
      this.detachedRuns.delete(record.runId);
      throw error;
    }
    try {
      child = this.spawnRunner(record.runId, runner.id);
    } catch (error) {
      await this.endRun(stored, toJobError(error)).catch(() => undefined);
      this.detachedRuns.delete(record.runId);
      throw error;
    }
    child.once('error', (error) => void this.failToBoot(stored, error.message));
    if (child.pid) {
      // The run is accepted: until the pid lands, the boot lease keeps it alive
      await this.updateState(record.runId, { runner: { ...runner, pid: child.pid } }).catch((error: unknown) => {
        this.logger.warn(`Could not record the runner pid of run ${record.runId}: ${toJobError(error).message}`);
      });
    }
    this.watch(record.runId);
    return { runId: record.runId, state: 'pending' };
  }

  /** Read a detached run every second: tell its subscribers when it changed, and settle it if its runner is gone. */
  private watch(runId: string): void {
    if (this.watchers.has(runId)) return;
    let revision: number | undefined;
    let reading = false;
    const timer = setInterval(async () => {
      if (reading) return;
      reading = true;
      try {
        const record = await this.stateStore.getRun(runId);
        if (record && record.revision !== revision) {
          revision = record.revision;
          this.scope?.resources.notifyContentChanged(jobRunUri(runId));
        }
        if (!record || FINISHED_JOB_STATES.has(record.state)) {
          this.unwatch(runId);
          if (record) await this.notify(statusOf(record, record.state));
        } else if (record.runner && (await this.runnerGone(record.runner, record.startedAt))) {
          // The runner may have ended the run as its last act: the next look tells it
          const latest = await this.stateStore.getRun(runId);
          if (latest && FINISHED_JOB_STATES.has(latest.state)) return;
          this.unwatch(runId);
          await this.endOrphan(record);
        }
      } catch (error) {
        this.logger.warn(`Could not read detached run ${runId}: ${toJobError(error).message}`);
      } finally {
        reading = false;
      }
    }, DETACHED_WATCH_MS);
    timer.unref?.();
    this.watchers.set(runId, timer);
  }

  private unwatch(runId: string): void {
    clearInterval(this.watchers.get(runId));
    this.watchers.delete(runId);
    this.detachedRuns.delete(runId);
  }

  /**
   * Whether the runner of a run started at `startedAt` is gone. A detached runner with no process recorded yet is
   * booting, and its boot lease in the store decides. This manager, and another process that runs on this host under the
   * runner's pid, are alive: a busy event loop misses heartbeats. A runner this server started itself is gone once its
   * pid is. For all others the heartbeat decides, also on this host: two machines may share a host name and a pid.
   * Without heartbeats in the store, a runner on another host counts as alive, and this process's own pid on a run
   * older than this process was an earlier process's.
   */
  private async runnerGone(runner: JobRunnerInfo, startedAt: number): Promise<boolean> {
    if (runner.kind === 'detached' && runner.pid === BOOTING_PID) {
      if (!this.stateStore.isRunnerAlive) return Date.now() - startedAt > DETACHED_BOOT_TTL_SECONDS * 1_000;
      return !(await this.stateStore.isRunnerAlive(runner.id));
    }
    const isOnThisHost = runner.hostname !== undefined && runner.hostname === getHostname();
    const hasOwnPid = isOnThisHost && runner.pid === currentPid();
    if (runner.id === this.heartbeat.runnerId) return false;
    if (isOnThisHost && !hasOwnPid) {
      if (isAlive(runner.pid)) return false;
      if (this.hasStartedRunner(runner.id)) return true;
    }
    if (!this.stateStore.isRunnerAlive) return isOnThisHost && (!hasOwnPid || startedAt < performance.timeOrigin);
    return !(await this.stateStore.isRunnerAlive(runner.id));
  }

  private hasStartedRunner(runnerId: string): boolean {
    return [...this.detachedRuns.values()].some(({ startedRunner }) => startedRunner === runnerId);
  }

  /**
   * End a run whose runner is gone, once across the processes sharing the store, and run its job's cleanup. The run's
   * end and its `cleanupPending` mark are one write, so a crash during the cleanup leaves it owed in the store.
   */
  private async endOrphan(listed: JobRunRecord): Promise<void> {
    const { runId } = listed;
    if (this.stateStore.claimRun && !(await this.stateStore.claimRun(runId))) return;
    // Ended only while it is the runner's that was found gone
    const record = { ...((await this.stateStore.getRun(runId)) ?? listed), runner: listed.runner };
    const error =
      (record.state === 'pending' && notStartedError(record)) || new JobInterruptedError(runId, 'its runner is gone');
    // A workflow has no cleanup of its own
    const job = record.state === 'running' && !('workflowName' in record) ? this.cleanupJobOf(record) : undefined;
    if (!job) {
      await this.endRun(record, error);
      return;
    }
    const heartbeat = this.heartbeatOfRun();
    const release = await heartbeat.hold();
    try {
      const cleanupPending = this.cleanupMark(heartbeat);
      const state = await this.endRun(record, error, { cleanupPending });
      if (!state) return release();
      if (!(await this.stateStore.getRun(runId))?.cleanupPending)
        await this.stateStore.updateRun(runId, { cleanupPending });
      await this.afterAnswer(this.cleanupOrphan(job, record, state === 'cancelled' ? 'cancel' : 'interrupt', release));
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * Run the cleanup an ended run still owes when the process that took it on is gone (it crashed or was killed
   * during the cleanup): once across the processes sharing the store, by the one process that swaps the stored mark
   * for its own while it still names the gone process.
   *
   * @param isKnownGone - Whether the caller knows that the process is gone, before its time in the store has passed
   */
  private async resumeCleanup(record: JobRunRecord, pending: JobCleanupPending, isKnownGone = false): Promise<void> {
    const { runId } = record;
    if (!isKnownGone && !(await this.runnerGone(pending.runner, pending.since))) return;
    const job = this.cleanupJobOf(record);
    const takeovers = (pending.takeovers ?? 0) + 1;
    const isGivenUp = this.options.inWorkerIsolates && takeovers > MAX_CLEANUP_TAKEOVERS;
    if (!job || isGivenUp) {
      const isRemoved = await this.swapCleanupPending(runId, pending, undefined);
      if (isRemoved && isGivenUp) {
        this.logger.warn(`The cleanup of run ${runId} is given up: ${takeovers} isolates stopped before it ended`);
      }
      return;
    }
    const heartbeat = this.heartbeatOfRun();
    const release = await heartbeat.hold();
    try {
      const mark = { ...this.cleanupMark(heartbeat), ...(this.options.inWorkerIsolates ? { takeovers } : {}) };
      if (!(await this.swapCleanupPending(runId, pending, mark))) return release();
      this.logger.warn(`Run ${runId} still owes its job's cleanup, which a stopped process began: it runs now`);
      const reason = record.state === 'cancelled' ? 'cancel' : 'interrupt';
      await this.afterAnswer(this.cleanupOrphan(job, record, reason, release));
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * With a cancel on a Worker: the cleanup the run owes, marked for its runner, which removes the mark once it ran it.
   * When that isolate has stopped already, whoever settles the run next takes the cleanup over.
   */
  private cleanupOwedBy(record: JobRunRecord | WorkflowRunRecord): Partial<JobRunRecord> {
    const { runner, state } = record;
    if (!this.options.inWorkerIsolates || !runner || state !== 'running' || 'workflowName' in record) return {};
    return this.cleanupJobOf(record) ? { cleanupPending: { runner, since: Date.now() } } : {};
  }

  /** Wait for `cleanup`, unless the request that found it is kept alive for it after its answer (`waitUntil`). */
  private async afterAnswer(cleanup: Promise<void>): Promise<void> {
    if (!keepRequestAlive(cleanup)) await cleanup;
  }

  /** The job of a run, when it has a cleanup. */
  private cleanupJobOf(record: JobRunRecord): JobEntry | undefined {
    const job = this.options.findJob?.(record.jobName);
    return job?.metadata.cleanup ? job : undefined;
  }

  /** This process as the one running a run's owed cleanup, from now. */
  private cleanupMark(heartbeat: RunnerHeartbeat): JobCleanupPending {
    return { runner: this.ownRunner('inline', heartbeat), since: Date.now() };
  }

  private async swapCleanupPending(
    runId: string,
    expected: JobCleanupPending,
    next: JobCleanupPending | undefined,
  ): Promise<boolean> {
    if (this.stateStore.swapCleanupPending) return this.stateStore.swapCleanupPending(runId, expected, next);
    if (!isCleanupPending((await this.stateStore.getRun(runId))?.cleanupPending, expected)) return false;
    await this.stateStore.updateRun(runId, { cleanupPending: next });
    return true;
  }

  private async clearCleanupPending(runId: string): Promise<void> {
    try {
      await this.writeTwice(`that the cleanup of run ${runId} ended`, () =>
        this.stateStore.updateRun(runId, { cleanupPending: undefined }),
      );
    } catch (error) {
      this.logger.warn(`Could not record that the cleanup of run ${runId} ended: ${toJobError(error).message}`);
    }
  }

  /**
   * End a run that is still unfinished, and still its runner's in `record`, with `error` (and `extra` in the same
   * write), stop watching it, and notify; a cancel written first wins. Answers the state written, or undefined when the
   * run had already ended.
   */
  private async endRun(
    record: JobRunRecord,
    error: Error,
    extra: Partial<JobRunRecord> = {},
  ): Promise<JobExecutionState | undefined> {
    const { runId } = record;
    const state = await this.withOwnWritesDone(runId, async () => {
      const current = await this.stateStore.getRun(runId);
      if (!current || FINISHED_JOB_STATES.has(current.state)) return undefined;
      const failed = { state: 'failed' as const, attempt: current.attempt, error };
      return this.writeOutcome(runId, failed, undefined, extra, { ifRunner: record.runner });
    });
    if (!state) return undefined;
    this.unwatch(runId);
    await this.notify(statusOf(record, state));
    return state;
  }

  /**
   * Run the job's cleanup for a run whose runner is gone, on an instance built here for the run's input and in a context
   * of its own, which is nobody's and not that of the request which found the run, then remove
   * the run's `cleanupPending` mark and `release` this process's heartbeat. Reconciliation waits for the input's
   * validation as long as the cleanup may take; a validation still going on then is not waited for, and the cleanup
   * runs once it ends, which the manager's shutdown waits for.
   */
  private async cleanupOrphan(
    job: JobEntry,
    record: JobRunRecord,
    reason: JobInterruptReason,
    release: () => void,
  ): Promise<void> {
    const { runId } = record;
    const couldNotRun = (error: unknown) =>
      this.logger.warn(`The ${reason} cleanup of run ${runId} could not run: ${toJobError(error).message}`);
    const context = this.cleanupContext(record, this.scopeOf(job));
    const building = this.startBackground(job, context, () => this.orphanInstance(job, record, context));
    const cleanup = building
      .then(
        (built) => this.startBackground(job, context, () => runJobCleanup(job, built, reason, this.logger)),
        couldNotRun,
      )
      .then(() => this.clearCleanupPending(runId))
      .finally(() => {
        release();
        this.orphanCleanups.delete(runId);
      });
    this.orphanCleanups.set(runId, cleanup);
    try {
      await settledWithin(building, undefined, cleanupTimeoutMs(job), (ms) => new OrphanInputPendingError(ms));
    } catch (error) {
      if (error instanceof OrphanInputPendingError) {
        this.logger.warn(
          `The ${reason} cleanup of run ${runId} waits for its input, not validated within ${error.ms} ms: ` +
            'it runs once the input is',
        );
        return;
      }
    }
    await cleanup;
  }

  /** The job's instance for an orphaned run, built on the run's input as the job's `inputSchema` parses it. */
  private async orphanInstance(job: JobEntry, record: JobRunRecord, context: FrontMcpContext) {
    const contextProviders = await jobContextProviders(job, context);
    const input = await job.parseInput(record.input);
    return job.create(input, { authInfo: {}, contextProviders, attempt: record.attempt, runId: record.runId });
  }

  /** The context of an orphaned run's cleanup: the run's session, nobody's auth, and the platform's bindings. */
  private cleanupContext(record: JobRunRecord, scope: ScopeEntry): FrontMcpContext {
    return new FrontMcpContext({
      sessionId: record.sessionId ?? `anon:${randomUUID()}`,
      scopeId: scope.id,
      authInfo: {},
      config: scope.metadata.fetch,
      platformEnv: contextStorageOf(scope)?.getStore()?.platformEnv,
    });
  }

  /**
   * Whether a stored run must not start: the WAG entry of its owner, or of a runtime entry's registrant, is disabled or
   * removed, which ends the run. While the registry cannot be read the run stays pending and its runner checks again,
   * waiting longer each time, until the check is made, the run ended meanwhile (a cancel), or the manager is disposed.
   */
  private async refusesRunOwner(record: JobRunRecord, entry: JobEntry | WorkflowEntry): Promise<boolean> {
    for (let waitMs = OWNER_RECHECK_MS; ; waitMs = Math.min(waitMs * 2, MAX_OWNER_RECHECK_MS)) {
      try {
        await assertRunOwnerLive(this.authOf(entry), record);
        await this.assertRegistrantLive(entry);
        // A manager disposed while the entry was read starts nothing: its shutdown would not stop the run
        return this.disposal.signal.aborted;
      } catch (error) {
        if (error instanceof WorkloadEntryDisabledError) {
          this.logger.warn(`Run ${record.runId} did not start: ${error.message}`);
          await this.endRun(record, error);
          return true;
        }
        this.logger.warn(
          `Run ${record.runId} waits to start: its owner could not be checked: ${toJobError(error).message}`,
        );
      }
      await waitUnlessAborted(waitMs, this.disposal.signal);
      if (this.disposal.signal.aborted) return true;
      try {
        const current = await this.stateStore.getRun(record.runId);
        if (!current || FINISHED_JOB_STATES.has(current.state)) return true;
      } catch (error) {
        this.logger.warn(
          `Run ${record.runId} waits to start: its state could not be read: ${toJobError(error).message}`,
        );
      }
    }
  }

  /** End a detached run whose runner did not start, with `JobRunnerBootError`; why goes to the log only. */
  private async failToBoot(record: JobRunRecord, reason: string): Promise<void> {
    this.logger.error(`The detached runner of run ${record.runId} did not start: ${reason}`);
    try {
      await this.endRun(record, new JobRunnerBootError(record.runId, reason));
    } catch (error) {
      this.logger.error(`Could not record that run ${record.runId} did not start: ${toJobError(error).message}`);
    }
  }

  /** This process as the runner of an inline or worker run, alive while `heartbeat` is. Isolates have no host to tell. */
  private ownRunner(kind: JobRunner, heartbeat: RunnerHeartbeat): JobRunnerInfo {
    const hostname = this.options.inWorkerIsolates ? undefined : getHostname();
    return { kind, id: heartbeat.runnerId, pid: currentPid(), hostname };
  }

  // ---- Private: inline execution ----

  private async executeJobInline(
    job: JobEntry,
    input: unknown,
    runId: string,
    opts: ExecuteJobOptions,
  ): Promise<InlineJobResult> {
    const { signal, end } = this.startRun(runId);
    try {
      return await this.runJobAttempts(job, input, runId, opts, signal);
    } finally {
      end();
    }
  }

  /**
   * Track a run this process executes until `end()`: its abort controller, and its watch of the store for a cancel
   * or for an end another process wrote (one that took this process for gone).
   */
  private startRun(runId: string): { signal: AbortSignal; end: () => void } {
    const controller = new AbortController();
    let settle: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => (settle = resolve));
    const { cancelPollMs } = this.options;
    const watch = cancelPollMs ? setInterval(() => void this.abortIfEnded(runId, controller), cancelPollMs) : undefined;
    watch?.unref?.();
    this.activeRuns.set(runId, { controller, settled });
    const end = () => {
      clearInterval(watch);
      this.activeRuns.delete(runId);
      settle();
    };
    return { signal: controller.signal, end };
  }

  private async abortIfEnded(runId: string, controller: AbortController): Promise<void> {
    try {
      if (await this.cancelRequested(runId)) {
        controller.abort(new JobCancelledError(runId));
      } else if (FINISHED_JOB_STATES.has((await this.stateStore.getRun(runId))?.state ?? 'pending')) {
        controller.abort(new JobInterruptedError(runId, 'another process ended it'));
      }
    } catch (error) {
      this.logger.warn(`Could not read whether run ${runId} was cancelled or ended: ${toJobError(error).message}`);
    }
  }

  private async runJobAttempts(
    job: JobEntry,
    input: unknown,
    runId: string,
    opts: ExecuteJobOptions,
    signal: AbortSignal,
  ): Promise<InlineJobResult> {
    // A run cancelled, or ended by another process, before it started never starts
    const refused = await this.markRunning(runId);
    if (refused) {
      await this.notify({ type: 'job:status', runId, state: finishedStateOf(refused), jobName: job.name });
      throw refused;
    }
    await this.notify({ type: 'job:status', runId, state: 'running', jobName: job.name });

    const maxAttempts = job.metadata.retry?.maxAttempts ?? 1;
    // The lines the job logs reach the run record while it runs, every so often
    const logFlusher = new LatestValueFlusher<string[]>(
      (logs) => this.updateState(runId, { logs }).then(() => undefined),
      this.flushMs,
      (error) => this.logger.warn(`Could not keep the logs of run ${runId}: ${toJobError(error).message}`),
    );
    this.logFlushers.set(runId, logFlusher);
    const run = new RunRecorder(
      runId,
      maxAttempts,
      (attempt) => this.startAttempt(job, runId, attempt),
      (outcome, logs) => this.recordAttempt(job, runId, outcome, logs),
      (progress) => this.recordProgress(runId, progress),
      (logs) => logFlusher.push(logs),
    );
    const active = this.activeRuns.get(runId);
    if (active) active.recorder = run;
    try {
      return await this.runAttempts(job, input, runId, opts, signal, run);
    } finally {
      // A cancel from another isolate marked the cleanup as owed; an attempt that it stopped has run it already
      if (run.endedAs === 'cancelled' && this.options.inWorkerIsolates && job.metadata.cleanup) {
        await run.cleanUp('cancel');
        await this.clearCleanupPending(runId);
      }
      logFlusher.stop();
      this.logFlushers.delete(runId);
    }
  }

  private async runAttempts(
    job: JobEntry,
    input: unknown,
    runId: string,
    opts: ExecuteJobOptions,
    signal: AbortSignal,
    run: RunRecorder,
  ): Promise<InlineJobResult> {
    const retryConfig = job.metadata.retry ?? {};
    const { maxAttempts } = run;
    const timeoutMs = job.metadata.timeout ?? this.options.defaultTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;

    // Each attempt is one run of the `jobs:execute-job` flow, which records how it ended (#700).
    // The first attempt always runs; `retry.maxAttempts` is at least 1.
    for (let attempt = 1; ; attempt++) {
      let answer: JobAttemptResult;
      try {
        answer = await runJobAttemptFlow({
          job,
          input,
          attempt,
          authInfo: opts.authInfo ?? {},
          context: opts.context,
          contextProviders: opts.contextProviders,
          authoritiesContextBuilder: opts.authoritiesContextBuilder,
          runOwner: opts.runOwner,
          run,
          signal,
          timeoutMs,
          admission: this.options.admission,
          progressTarget: opts.progressTarget,
        });
      } catch (err) {
        const error = toJobError(err);
        const delayMs = retryDelayMs(retryConfig, attempt);
        const retry = willRetryJobAttempt(error, attempt, maxAttempts) && !run.draining;
        // The flow records a failed attempt, unless it failed before it could
        await this.recordFailure(run, { state: retry ? 'retrying' : 'failed', attempt, error });
        if (!retry) throw error;
        if (opts.endBefore !== undefined && Date.now() + delayMs >= opts.endBefore) {
          await run.recordAttempt({ state: 'failed', attempt, error });
          throw error;
        }
        try {
          await abortableDelay(delayMs, signal);
        } catch (stopped) {
          // Cancelled or interrupted between two attempts
          const stoppedError = toJobError(stopped);
          await run.recordAttempt({ state: 'failed', attempt, error: stoppedError });
          throw stoppedError;
        }
        continue;
      }
      // The flow records a completed attempt only once its answer is checked, here. The job ran: a store error from
      // here on is never retried.
      const { result, logs } = answer;
      const notKept = await this.recordCompletion(run, { state: 'completed', attempt, result, logs });
      // A cancel that came while a hook still held the answer ended the run, as its record says; so did another
      // process that took the run for gone, and runs the job's cleanup itself
      if (run.endedAs === 'cancelled') {
        await run.cleanUp('cancel');
        throw new JobCancelledError(runId);
      }
      if (notKept) throw notKept;
      if (run.endedAs !== 'completed') {
        throw new JobInterruptedError(runId, 'another process ended it before its completion was recorded');
      }
      // Every attempt's lines, as the run record keeps them
      return { runId, result, state: 'completed', logs: [...run.logs] };
    }
  }

  /** Record a failed attempt its flow did not. A store that refuses it gets it without the lines the run logged. */
  private async recordFailure(run: RunRecorder, outcome: JobAttemptOutcome): Promise<void> {
    try {
      await run.ensureRecorded(outcome);
    } catch (error) {
      this.logger.warn(
        `Could not record run ${run.runId} as ${outcome.state}, writing it without its logs: ${toJobError(error).message}`,
      );
      await run.recordWithoutLogs(outcome);
    }
  }

  /** Write `what` ended, or how; a store that fails the write gets it once more. */
  private async writeTwice<Written>(what: string, write: () => Promise<Written>): Promise<Written> {
    try {
      return await write();
    } catch (error) {
      this.logger.warn(`Could not record ${what}, writing it once more: ${toJobError(error).message}`);
      return write();
    }
  }

  /**
   * Record a completed attempt. A store that refuses it twice, for its size or for what it holds, gets the run as
   * failed without its result and logs, with the error this answers.
   */
  private async recordCompletion(
    run: RunRecorder,
    completed: Extract<JobAttemptOutcome, { state: 'completed' }>,
  ): Promise<JobResultNotKeptError | undefined> {
    const { runId } = run;
    try {
      await this.writeTwice(`run ${runId} as completed`, () => run.ensureRecorded(completed));
      return undefined;
    } catch (error) {
      this.logger.error(`Could not keep the result of run ${runId}: ${toJobError(error).message}`);
    }
    const notKept = new JobResultNotKeptError(runId);
    try {
      await run.recordNotKept(completed, notKept);
    } catch (error) {
      this.logger.error(`Could not record run ${runId} as failed: ${toJobError(error).message}`);
    }
    return run.endedAs === 'completed' ? undefined : notKept;
  }

  /** Keep the progress a run reported: at once, or with the next flush of a detached run. */
  private async recordProgress(runId: string, progress: JobRunProgress): Promise<void> {
    const flusher = this.progressFlushers.get(runId);
    if (flusher) flusher.push(progress);
    else await this.updateState(runId, { progress });
  }

  /**
   * Write how an attempt ended to the run record, with the lines every attempt so far logged, and send the run's
   * status notification.
   */
  private async recordAttempt(
    job: JobEntry,
    runId: string,
    outcome: JobAttemptOutcome,
    logs: readonly string[],
  ): Promise<JobExecutionState | undefined> {
    await this.progressFlushers.get(runId)?.flush();
    // The outcome carries every line logged so far
    this.logFlushers.get(runId)?.drop();
    const state = await this.withRunLock(runId, () => this.writeOutcome(runId, outcome, logs));
    if (!state) return undefined;
    const attempt = state === 'retrying' ? { attempt: outcome.attempt } : {};
    await this.notify({ type: 'job:status', runId, state, jobName: job.name, ...attempt });
    return state;
  }

  /**
   * Write how an attempt ended, answering the state written; a cancel written to the store wins over it, and a
   * run another process already ended (its runner taken for gone) keeps that end.
   */
  private async writeOutcome(
    runId: string,
    outcome: JobAttemptOutcome,
    allLogs?: readonly string[],
    extra: Partial<JobRunRecord> = {},
    condition?: UnfinishedRunCondition,
  ): Promise<JobExecutionState | undefined> {
    // A failed or retried attempt keeps what it logged too, after the lines of the attempts before it
    const logs = allLogs ? { logs: [...allLogs] } : {};
    if (await this.cancelRequested(runId)) {
      if (outcome.state === 'retrying') return undefined;
      const cancelledRun = {
        ...cancelledUpdate(new JobCancelledError(runId)),
        attempt: outcome.attempt,
        ...logs,
        ...extra,
      };
      const cancelled = await this.writeEnd(runId, cancelledRun, condition);
      // The run ended before the cancel, maybe with an earlier write of this outcome
      if (cancelled) return cancelled;
    }
    switch (outcome.state) {
      case 'completed':
        return this.writeEnd(runId, {
          state: 'completed',
          result: outcome.result,
          completedAt: Date.now(),
          attempt: outcome.attempt,
          logs: allLogs ? [...allLogs] : [...outcome.logs],
        });
      case 'retrying':
        return this.writeEnd(runId, { state: 'retrying', attempt: outcome.attempt, ...logs });
      case 'failed': {
        const { error } = outcome;
        const failedRun = {
          state: finishedStateOf(error),
          error: storedRunError(error, `Run ${runId}`, this.logger),
          completedAt: Date.now(),
          attempt: outcome.attempt,
          ...logs,
          ...extra,
        };
        return this.writeEnd(runId, failedRun, condition);
      }
    }
  }

  /**
   * Write the state a run moves to unless it already ended, answering the state written; when another process
   * ended it first, a cancel is still this run's end to tell, and any other end is not, unless it is this end with
   * this result (an earlier write the store kept before it failed).
   */
  private async writeEnd(
    runId: string,
    update: Partial<JobRunRecord | WorkflowRunRecord> & { state: JobExecutionState },
    condition?: UnfinishedRunCondition,
  ): Promise<JobExecutionState | undefined> {
    if (await this.write(runId, update, condition)) return update.state;
    const stored = await this.stateStore.getRun(runId);
    if (stored?.state === 'cancelled') return 'cancelled';
    return 'result' in update && stored?.state === update.state && sameResult(stored, update)
      ? update.state
      : undefined;
  }

  // ---- Private: background execution ----

  private async executeJobBackground(
    job: JobEntry,
    input: unknown,
    runId: string,
    opts: ExecuteJobOptions,
  ): Promise<void> {
    try {
      await this.executeJobInline(job, input, runId, opts);
    } catch {
      // Error already recorded in state store
    }
  }

  /**
   * Run a stored workflow run in this process, under its signal: a cancel (in this process, or read from the store) or
   * a shutdown aborts it, and it then starts no more steps and ends `cancelled` or `interrupted`. A run cancelled
   * before it started never starts.
   */
  private async executeWorkflowInline(
    workflow: WorkflowEntry,
    jobRegistry: JobRegistryInterface,
    runId: string,
    opts: ExecuteWorkflowOptions,
  ): Promise<InlineJobResult> {
    const status = (state: JobExecutionState) =>
      this.notify({ type: 'workflow:status', runId, state, workflowName: workflow.name });
    const { signal, end } = this.startRun(runId);
    try {
      const refused = await this.markRunning(runId);
      if (refused) {
        await status(finishedStateOf(refused));
        throw refused;
      }
      await status('running');

      // Each step's result reaches the run record as the step ends, so `get_workflow_status` shows the run's steps
      // while it goes on, and keeps them when the run fails, times out or is cancelled
      const stepResults: WorkflowRunRecord['stepResults'] = {};
      const onStepResult = (stepId: string, step: WorkflowStepRunResult) => {
        stepResults[stepId] = step;
        this.updateState(runId, { stepResults: { ...stepResults } }).catch((error: unknown) =>
          this.logger.warn(`Could not record step "${stepId}" of run ${runId}: ${toJobError(error).message}`),
        );
      };

      let result: WorkflowExecutionResult;
      try {
        const engine = new WorkflowEngine(workflow.metadata, jobRegistry, this.logger, {
          onStepResult,
          authInfo: opts.authInfo ?? {},
          contextProviders: opts.contextProviders,
          context: opts.context,
          authoritiesContextBuilder: opts.authoritiesContextBuilder,
          runOwner: opts.runOwner,
          workflowRegistrant: registrantRefOf(workflow),
          workflowRunId: runId,
          admission: this.options.admission,
          defaultTimeoutMs: this.options.defaultTimeoutMs,
          defaultWorkflowTimeoutMs: this.options.defaultWorkflowTimeoutMs,
          signal,
        });
        result = await engine.execute(opts.workflowInput);
      } catch (err) {
        const error = toJobError(err);
        const { state } = await this.recordWorkflowEnd(runId, { state: finishedStateOf(error), error, stepResults });
        if (state) await status(state);
        throw error;
      }

      const ended = result.state === 'completed' ? 'completed' : 'failed';
      const { state, notKept } = await this.recordWorkflowEnd(runId, { state: ended, result, stepResults });
      if (state) await status(state);
      if (notKept && state !== 'cancelled') throw notKept;
      if (state === ended) return { runId, result, state, logs: [] };
      // Another end won the write: answer what the store keeps
      const stored = await this.stateStore.getRun(runId);
      return { runId, result: stored?.result, state: stored?.state ?? state ?? ended, logs: [] };
    } finally {
      end();
    }
  }

  /**
   * Record how a workflow run ended, answering the state written. A store that refuses it twice gets the run without
   * its result and what its steps gave; a run that had a result is then failed, with the error this answers too.
   */
  private async recordWorkflowEnd(
    runId: string,
    outcome: WorkflowRunEnd,
  ): Promise<{ state?: JobExecutionState; notKept?: JobResultNotKeptError }> {
    const write = (end: WorkflowRunEnd) => this.withRunLock(runId, () => this.writeWorkflowEnd(runId, end));
    try {
      return { state: await this.writeTwice(`run ${runId} as ${outcome.state}`, () => write(outcome)) };
    } catch (error) {
      this.logger.error(`Could not keep the result of run ${runId}: ${toJobError(error).message}`);
    }
    const notKept = outcome.error ? undefined : new JobResultNotKeptError(runId);
    const stepStates = Object.entries(outcome.stepResults).map(([stepId, { state }]) => [stepId, { state }]);
    const stepResults: WorkflowRunRecord['stepResults'] = Object.fromEntries(stepStates);
    const end: WorkflowRunEnd = notKept
      ? { state: 'failed', error: notKept, stepResults }
      : { ...outcome, stepResults };
    try {
      const state = await write(end);
      if (state) return { state, notKept };
      // The run already ended, maybe with an earlier write of this outcome
      const earlier = await write(outcome);
      return earlier ? { state: earlier } : { notKept };
    } catch (error) {
      this.logger.error(`Could not record run ${runId} as ${end.state}: ${toJobError(error).message}`);
      return { notKept };
    }
  }

  /**
   * Write how a workflow run ended, answering the state written: a cancel written to the store wins over it, and a
   * run another process already ended (its runner taken for gone) keeps that end.
   */
  private async writeWorkflowEnd(runId: string, outcome: WorkflowRunEnd): Promise<JobExecutionState | undefined> {
    const steps = { stepResults: { ...outcome.stepResults } };
    if (await this.cancelRequested(runId)) {
      const cancelled = await this.writeEnd(runId, { ...cancelledUpdate(new JobCancelledError(runId)), ...steps });
      // The run ended before the cancel, maybe with an earlier write of this outcome
      if (cancelled) return cancelled;
    }
    const { error } = outcome;
    return this.writeEnd(runId, {
      ...steps,
      state: outcome.state,
      ...(outcome.result === undefined ? {} : { result: outcome.result }),
      ...(error ? { error: storedRunError(error, `Run ${runId}`, this.logger) } : {}),
      completedAt: Date.now(),
    });
  }

  private async executeWorkflowBackground(
    workflow: WorkflowEntry,
    jobRegistry: JobRegistryInterface,
    runId: string,
    opts: ExecuteWorkflowOptions,
  ): Promise<void> {
    try {
      await this.executeWorkflowInline(workflow, jobRegistry, runId, opts);
    } catch {
      // Error already recorded in state store
    }
  }

  // ---- Helpers ----

  /** Write to the run record once this process's earlier writes to it landed (see {@link write}). */
  private updateState(runId: string, updates: Partial<JobRunRecord | WorkflowRunRecord>): Promise<boolean> {
    return this.withRunLock(runId, () => this.write(runId, updates));
  }

  /**
   * Write to the run record unless the run already ended or `condition` no longer holds, in one step on a store that can
   * (`updateUnfinishedRun`), and tell the subscribers to `job://runs/{runId}`; resolves to whether it wrote. Callers
   * hold the run's lock.
   */
  private async write(
    runId: string,
    updates: Partial<JobRunRecord | WorkflowRunRecord>,
    condition?: UnfinishedRunCondition,
  ): Promise<boolean> {
    const store = this.stateStore;
    let written: boolean;
    if (store.updateUnfinishedRun) {
      written = await store.updateUnfinishedRun(runId, updates, condition);
    } else {
      const current = await store.getRun(runId);
      written = !!current && isUnfinishedRun(current, condition);
      if (written) await store.updateRun(runId, updates);
    }
    if (written) this.scope?.resources.notifyContentChanged(jobRunUri(runId));
    return written;
  }

  /**
   * Mark the run `running` again as its job starts a later attempt, and notify; until then it waits as `retrying`. A run
   * that stops from here on owes its job's cleanup, as in the first attempt, which is marked before its checks.
   */
  private async startAttempt(job: JobEntry, runId: string, attempt: number): Promise<void> {
    if (attempt === 1) return;
    const refused = await this.writeTwice(`run ${runId} as running`, () => this.markRunning(runId, attempt));
    if (refused) throw refused;
    await this.notify({ type: 'job:status', runId, state: 'running', jobName: job.name, attempt });
  }

  /**
   * Mark a stored run, or a later `attempt` of it, `running` unless it was cancelled or already ended, in one step with
   * the write; resolves to why it did not start: `JobCancelledError`, or `JobInterruptedError` for a run another process
   * ended.
   */
  private markRunning(runId: string, attempt?: number): Promise<Error | undefined> {
    return this.withRunLock(runId, async () => {
      if (await this.cancelRequested(runId)) return new JobCancelledError(runId);
      if (await this.write(runId, { state: 'running', ...(attempt && { attempt }) })) return undefined;
      const ended = (await this.stateStore.getRun(runId))?.state;
      return ended && ended !== 'cancelled'
        ? new JobInterruptedError(runId, 'another process ended it')
        : new JobCancelledError(runId);
    });
  }

  /**
   * Run `task` once the writes this process queued for the run before it are done. A store's update reads
   * the run and writes it back, so two writes that overlap would lose one of them.
   */
  private withRunLock<T>(runId: string, task: () => Promise<T>): Promise<T> {
    const queued = (this.runWrites.get(runId) ?? Promise.resolve()).then(task);
    const done = queued.catch(() => undefined);
    this.runWrites.set(runId, done);
    void done.then(() => {
      if (this.runWrites.get(runId) === done) this.runWrites.delete(runId);
    });
    return queued;
  }

  /**
   * {@link withRunLock} for a write that ends the run from outside. On a Worker it does not wait: a run whose request
   * ended during a write never finishes that write, and the store changes a run in one atomic step.
   */
  private withOwnWritesDone<T>(runId: string, task: () => Promise<T>): Promise<T> {
    return this.options.inWorkerIsolates ? task() : this.withRunLock(runId, task);
  }

  /** Whether the run was cancelled: the store's cancel request, or its state on a store that keeps none. */
  private async cancelRequested(runId: string): Promise<boolean> {
    if (this.stateStore.isCancelRequested) return this.stateStore.isCancelRequested(runId);
    return (await this.stateStore.getRun(runId))?.state === 'cancelled';
  }

  private async notify(data: Record<string, unknown>): Promise<void> {
    if (this.notifyFn) {
      try {
        await this.notifyFn(data);
      } catch (err) {
        this.logger.warn(`Failed to send notification: ${err}`);
      }
    }
  }
}

/**
 * A background run outlives the request, so it runs with a context of its own: a copy of the caller's
 * context (same session, auth, trace and context tokens, no transport), or, for a caller without one
 * (a trigger, in-process code), a fresh context for its auth and session in `scope`, with the scope's `fetch` settings.
 */
function withBackgroundContext<Options extends ExecuteJobOptions>(opts: Options, scope: ScopeEntry): Options {
  // The call ends before the run does: progress is kept on the run, not sent under the call's token
  opts = { ...opts, progressTarget: undefined };
  if (opts.context) return { ...opts, context: detachedRunContext(opts.context) };
  const sessionFromAuth = opts.authInfo?.['sessionId'];
  const sessionId =
    opts.sessionId ?? (typeof sessionFromAuth === 'string' && sessionFromAuth ? sessionFromAuth : undefined);
  const context = new FrontMcpContext({
    sessionId: sessionId ?? `anon:${randomUUID()}`,
    scopeId: scope.id,
    // The caller's auth as it handed it to the job execution manager
    authInfo: opts.authInfo as ConstructorParameters<typeof FrontMcpContext>[0]['authInfo'],
    config: scope.metadata.fetch,
  });
  return { ...opts, context };
}

/**
 * The run recorder a run's attempts write through, remembering which attempts it recorded, so the
 * manager records an attempt only when its flow did not (it failed before `updateRunState`, a hook
 * kept that stage from running, or the run store failed the write). It keeps the lines every attempt
 * logged: those of the attempts that ended, then the running one's.
 */
class RunRecorder implements JobRunRecorder {
  private readonly recorded = new Set<number>();
  private finished = false;
  /** The lines of the attempts that ended, as the run record keeps them. */
  private ended: string[] = [];
  /** The lines the running attempt logged so far. */
  private current: string[] = [];
  /** The state the run record took when the run's last attempt was written: `cancelled` when a cancel won. */
  endedAs?: JobExecutionState;
  /** The run of the job's `cleanup` for the last attempt that started. */
  private cleanup?: (reason: JobInterruptReason) => Promise<void>;
  /** The same for a later attempt whose job is built and has not started. */
  private nextCleanup?: (reason: JobInterruptReason) => Promise<void>;
  /** The answer finalize settled for the running attempt, until an outcome of it is recorded. */
  finalized?: Extract<JobAttemptOutcome, { state: 'completed' }>;
  /** Set when shutdown waits for the run's finalized answer: no attempt follows this one. */
  draining = false;

  constructor(
    readonly runId: string,
    readonly maxAttempts: number,
    private readonly start: (attempt: number) => Promise<void>,
    private readonly write: (
      outcome: JobAttemptOutcome,
      logs: readonly string[],
    ) => Promise<JobExecutionState | undefined>,
    private readonly writeProgress: (progress: JobRunProgress) => Promise<void>,
    private readonly writeLogs: (logs: string[]) => void,
  ) {}

  /** Every line the run's attempts logged, once the last one recorded how it ended. */
  get logs(): readonly string[] {
    return this.ended;
  }

  async startAttempt(attempt: number): Promise<void> {
    await this.start(attempt);
    this.cleanup = this.nextCleanup ?? this.cleanup;
  }

  async recordProgress(progress: JobRunProgress): Promise<void> {
    // A run that ended keeps what it last reported
    if (!this.finished) await this.writeProgress(progress);
  }

  recordLog(line: string): void {
    if (this.finished) return;
    this.current.push(line);
    this.writeLogs([...this.ended, ...this.current]);
  }

  async recordAttempt(outcome: JobAttemptOutcome): Promise<void> {
    this.finalized = undefined;
    if (outcome.state !== 'retrying') this.finished = true;
    // A completed attempt's answer carries its lines (a hook may have answered for it)
    const taken = this.current.length;
    const ended = [...this.ended, ...(outcome.state === 'completed' ? outcome.logs : this.current)];
    const state = await this.write(outcome, ended);
    if (outcome.state !== 'retrying') this.endedAs = state;
    // Lines the ended attempt logged while the write was pending are kept with it, for the next write
    this.ended = [...ended, ...this.current.slice(taken)];
    this.current = [];
    this.recorded.add(outcome.attempt);
  }

  async ensureRecorded(outcome: JobAttemptOutcome): Promise<void> {
    if (!this.recorded.has(outcome.attempt)) await this.recordAttempt(outcome);
  }

  /** Record how an attempt ended without the lines of the run, which the store refused with it. */
  async recordWithoutLogs(outcome: JobAttemptOutcome): Promise<void> {
    this.ended = [];
    this.current = [];
    await this.recordAttempt(outcome);
  }

  /**
   * Record a completed attempt whose result the store refused as failed with `error`. When the run already ended, the
   * completion is written again, which recognises an earlier write of it that the store kept.
   */
  async recordNotKept(
    completed: Extract<JobAttemptOutcome, { state: 'completed' }>,
    error: JobResultNotKeptError,
  ): Promise<void> {
    const { ended, current } = this;
    await this.recordWithoutLogs({ state: 'failed', attempt: completed.attempt, error });
    if (this.endedAs) return;
    this.ended = ended;
    this.current = current;
    await this.recordAttempt(completed);
  }

  keepCleanup(cleanup: (reason: JobInterruptReason) => Promise<void>): void {
    if (this.recorded.size === 0) this.cleanup = cleanup;
    else this.nextCleanup = cleanup;
  }

  cleanupStarted(): void {
    this.cleanup = undefined;
  }

  keepFinalized(outcome: Extract<JobAttemptOutcome, { state: 'completed' }>): void {
    this.finalized = outcome;
  }

  /** Run the job's `cleanup` for the last attempt that started, unless it already ran. */
  async cleanUp(reason: JobInterruptReason): Promise<void> {
    await this.cleanup?.(reason);
  }
}

/** How a workflow run ended, as its record keeps it. */
interface WorkflowRunEnd {
  state: JobExecutionState;
  result?: WorkflowExecutionResult;
  error?: Error;
  stepResults: WorkflowRunRecord['stepResults'];
}

/** Why a run that is still pending did not start, when it was to start in another place than its call. */
function notStartedError({ runId, runner }: JobRunRecord): Error | undefined {
  if (runner?.kind === 'detached') {
    return new JobRunnerBootError(runId, 'its process exited before it took the run over');
  }
  return runner?.kind === 'durable-object'
    ? new BackgroundRunNotStartedError('it did not start in the time it had')
    : undefined;
}

/** What went wrong, for the server's log. */
function reasonOf(error: unknown): string {
  return error instanceof BackgroundRunNotStartedError ? error.getInternalMessage() : toJobError(error).message;
}

/** This process's pid; 0 where there is no process. */
function currentPid(): number {
  return typeof process === 'undefined' ? 0 : process.pid;
}

/** The caller a detached run counts for: its owner, or the session of a caller without a subject; none for a trigger. */
function callerKeyOf(
  record: Pick<JobRunRecord, 'ownerSub' | 'ownerIss' | 'ownerTenant' | 'sessionId'>,
): string | undefined {
  const { ownerIss, ownerTenant, ownerSub } = record;
  const issuer = ownerIss && normalizeIssuer(ownerIss);
  if (ownerSub) return `owner:${JSON.stringify([issuer, ownerTenant, ownerSub])}`;
  const sessionId = callerSessionOf(record.sessionId);
  return sessionId ? `session:${sessionId}` : undefined;
}

/** The CPUs this process may use; 1 where that can't be read. */
function cpuCount(): number {
  try {
    const os = require('node:os') as typeof import('node:os');
    return typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length || 1;
  } catch {
    return 1;
  }
}

/** The status notification of a run that reached `state`: `workflow:status` for a workflow run, else `job:status`. */
function statusOf(record: JobRunRecord | WorkflowRunRecord, state: JobExecutionState): Record<string, unknown> {
  if ('workflowName' in record)
    return { type: 'workflow:status', runId: record.runId, state, workflowName: record.workflowName };
  return { type: 'job:status', runId: record.runId, state, jobName: record.jobName };
}

/** What a cancel writes to the run record. */
function cancelledUpdate(reason: JobCancelledError): Partial<JobRunRecord> & { state: 'cancelled' } {
  return { state: 'cancelled', error: { message: reason.message, name: reason.name }, completedAt: Date.now() };
}

/** Whether a stored end has the result `update` writes, from the same attempt (a workflow run has only one). */
function sameResult(stored: JobRunRecord, update: Partial<JobRunRecord>): boolean {
  if (update.attempt !== undefined && stored.attempt !== update.attempt) return false;
  try {
    return JSON.stringify(stored.result) === JSON.stringify(update.result);
  } catch {
    return false;
  }
}

/** The state a run ends in when its last attempt failed with `error`. */
function finishedStateOf(error: Error): JobExecutionState {
  if (error instanceof JobCancelledError) return 'cancelled';
  if (error instanceof JobInterruptedError) return 'interrupted';
  if (error instanceof JobTimeoutError) return 'timed_out';
  return 'failed';
}

/** The input of an orphaned run is still being validated when its cleanup's time ran out. */
class OrphanInputPendingError extends Error {
  constructor(readonly ms: number) {
    super(`its input was not validated within ${ms} ms`);
  }
}

/** Resolve after `ms`, or at once when `signal` aborts. */
function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}
