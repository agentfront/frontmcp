import { type MachineClientRef } from '@frontmcp/auth';

import { type JobRunner } from '../../common/metadata/job.metadata';

export type JobExecutionState =
  'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'retrying' | 'timed_out' | 'interrupted';

/** The states a run ends in. */
export const FINISHED_JOB_STATES: ReadonlySet<JobExecutionState> = new Set([
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'interrupted',
]);

/** The last progress a run's job reported with `this.progress()`. */
export interface JobRunProgress {
  progress: number;
  total?: number;
  message?: string;
}

/** Where a run runs: as its job asks for, or in a Durable Object, as the background runs of a Cloudflare Worker do. */
export type JobRunRunner = JobRunner | 'durable-object';

/** The process, or the Durable Object, that runs a run, and the id it is alive under in the store. */
export interface JobRunnerInfo {
  kind: JobRunRunner;
  id: string;
  pid: number;
  hostname?: string;
}

/** The job cleanup an ended run still owes, and the process running it. */
export interface JobCleanupPending {
  runner: JobRunnerInfo;
  /** When `runner` took the cleanup on. */
  since: number;
  /** How often it was taken over from an isolate of a Worker that stopped. */
  takeovers?: number;
}

export interface JobRunRecord {
  runId: string;
  jobId: string;
  jobName: string;
  sessionId?: string;
  /**
   * Subject that started the run. Run status carries the job's inputs and
   * results, so reads are scoped to the owner rather than to whoever guesses a
   * runId (GHSA-58v2-gpcc-jmqv).
   */
  ownerSub?: string;
  /** Issuer of the token `ownerSub` came from; a run written by 1.12.0 has none, as a token without an issuer. */
  ownerIss?: string;
  /** Tenant of the caller who started the run (`auth.tenant`); none without one, or for a run stored before. */
  ownerTenant?: string;
  /**
   * The Workload Identity Provider entry of an owner that is a WAG principal: the token's `wag.entry` and the
   * provider's issuer. The run does not start once the entry is disabled or removed.
   * @experimental
   */
  ownerWorkload?: { entry: string; issuer: string };
  /** The client of an owner that acts for itself. The run does not start once the client changed or is gone. */
  ownerClient?: MachineClientRef;
  /** SHA-256 (base64url) of the run token its anonymous starter got; the token itself is never stored. */
  runTokenHash?: string;
  state: JobExecutionState;
  input: unknown;
  result?: unknown;
  /** How the run failed; `stack` only in a record a release before 1.14 wrote. */
  error?: { message: string; name: string; stack?: string };
  startedAt: number;
  completedAt?: number;
  attempt: number;
  maxAttempts: number;
  logs: string[];
  background: boolean;
  progress?: JobRunProgress;
  /** 1 when the run is created, and one more on each update. */
  revision?: number;
  /** When the store last wrote the run. */
  updatedAt?: number;
  /** The process running the run; a run without one was written before runners were recorded. */
  runner?: JobRunnerInfo;
  /** The scope whose job registry holds the job. */
  scopeId?: string;
  /** The `info.name` of the server that started the run; none in a run an earlier version stored. */
  serverName?: string;
  /**
   * Set with the end of a run whose runner was gone, while its job's cleanup is owed, and removed when the cleanup
   * ends. A server that finds it after its runner is gone runs the cleanup.
   */
  cleanupPending?: JobCleanupPending;
}

export interface WorkflowRunRecord extends JobRunRecord {
  workflowName: string;
  stepResults: Record<
    string,
    {
      jobName: string;
      /** How the step ended: `completed`, `failed`, or `skipped` (by its `condition`, or a failed dependency). */
      state: JobExecutionState | 'skipped';
      outputs?: Record<string, unknown>;
      error?: { message: string; name?: string };
      startedAt: number;
      completedAt?: number;
    }
  >;
}

/** What must still hold of an unfinished run for a write to it, checked in the same step as the write. */
export interface UnfinishedRunCondition {
  /** The run is still this runner's: neither taken over nor started by another one meanwhile. */
  ifRunner?: JobRunnerInfo;
}

export interface JobStateStore {
  /** Store a new run at revision 1. */
  createRun(record: JobRunRecord | WorkflowRunRecord): Promise<void>;
  /** Store a new run unless one with its id exists, in one atomic step; resolves to whether it stored it. */
  createRunIfAbsent?(record: JobRunRecord | WorkflowRunRecord): Promise<boolean>;
  /** Merge `updates` into the run (never its `runId`), bump its revision and stamp `updatedAt`; an unknown run is ignored. */
  updateRun(runId: string, updates: Partial<JobRunRecord | WorkflowRunRecord>): Promise<void>;
  /**
   * {@link updateRun}, unless the run already ended (a state of {@link FINISHED_JOB_STATES}) or `condition` no longer
   * holds, in one atomic step; resolves to whether it wrote. A store without it is read, then written.
   */
  updateUnfinishedRun?(
    runId: string,
    updates: Partial<JobRunRecord | WorkflowRunRecord>,
    condition?: UnfinishedRunCondition,
  ): Promise<boolean>;
  getRun(runId: string): Promise<JobRunRecord | WorkflowRunRecord | null>;
  listRuns(opts?: {
    jobId?: string;
    sessionId?: string;
    state?: JobExecutionState;
    limit?: number;
  }): Promise<(JobRunRecord | WorkflowRunRecord)[]>;
  cleanup(olderThanMs: number): Promise<number>;
  /**
   * Record that the run was cancelled, where every process sharing the store reads it; a run never loses it.
   * A store without it is read for a run whose state is `cancelled`.
   */
  requestCancel?(runId: string): Promise<void>;
  isCancelRequested?(runId: string): Promise<boolean>;
  /**
   * Record that a runner is alive for `ttlSeconds`, expired by the store's own TTL. Without it (and
   * `isRunnerAlive`) a runner is judged by its pid on its own host only.
   */
  touchRunner?(runnerId: string, ttlSeconds: number): Promise<void>;
  isRunnerAlive?(runnerId: string): Promise<boolean>;
  /** True for the one caller that claims an orphaned run, so only one process ends it and runs its cleanup. */
  claimRun?(runId: string): Promise<boolean>;
  /** Up to `limit` runs whose runner, or whose cleanup's runner, has no heartbeat left, without reading the others. */
  listAbandonedRuns?(limit: number): Promise<(JobRunRecord | WorkflowRunRecord)[]>;
  /**
   * Replace a run's `cleanupPending` with `next` (none when undefined) while it is still `expected` (the same runner
   * id and `since`), in one atomic step; resolves to whether it wrote. One process takes a gone runner's cleanup over
   * this way, however many reconcile. A store without it is read, then written.
   */
  swapCleanupPending?(
    runId: string,
    expected: JobCleanupPending,
    next: JobCleanupPending | undefined,
  ): Promise<boolean>;
  /**
   * The value `key` holds, `''` when none. With {@link swapLeases}, the leases `jobs.admission` with `scope: 'machine'`
   * keeps: one value per machine, which lists its running attempts.
   */
  readLeases?(key: string): Promise<string>;
  /**
   * Write `next` to `key` for `ttlSeconds` while it holds `expected` (`''`: none), in one atomic step; resolves to
   * whether it did.
   */
  swapLeases?(key: string, expected: string, next: string, ttlSeconds: number): Promise<boolean>;
  dispose(): Promise<void>;
}
