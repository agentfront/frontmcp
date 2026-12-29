import { isCleanupPending } from './cleanup-pending';
import {
  FINISHED_JOB_STATES,
  type JobCleanupPending,
  type JobExecutionState,
  type JobRunRecord,
  type JobStateStore,
  type UnfinishedRunCondition,
  type WorkflowRunRecord,
} from './job-state.interface';
import { isUnfinishedRun } from './unfinished-run';

/** How long the memory store keeps a finished run after its last write, as the Redis and SQLite stores do. */
export const MEMORY_JOB_RUN_TTL_SECONDS = 86_400;

/** How many finished runs the memory store keeps at most; the oldest go first. */
export const MEMORY_JOB_MAX_FINISHED_RUNS = 1_000;

export interface MemoryJobStateStoreOptions {
  /** How long a finished run is kept after its last write, in seconds. @default 86400 */
  ttlSeconds?: number;
  /** How many finished runs are kept at most; the oldest are removed first. @default 1000 */
  maxFinishedRuns?: number;
}

/**
 * In-memory implementation of JobStateStore, the default when the server has no Redis or SQLite.
 * A finished run is kept for `ttlSeconds` after its last write, and at most `maxFinishedRuns` of them;
 * an unfinished run is kept until it ends.
 */
export class MemoryJobStateStore implements JobStateStore {
  private readonly runs = new Map<string, JobRunRecord | WorkflowRunRecord>();
  /** The finished runs, in the order of their last write. */
  private readonly finished = new Set<string>();
  private readonly cancelRequests = new Set<string>();
  private readonly runnerExpiries = new Map<string, number>();
  private readonly claims = new Set<string>();
  private readonly leases = new Map<string, { value: string; expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly maxFinishedRuns: number;

  constructor(options: MemoryJobStateStoreOptions = {}) {
    this.ttlMs = (options.ttlSeconds ?? MEMORY_JOB_RUN_TTL_SECONDS) * 1000;
    this.maxFinishedRuns = Math.max(0, options.maxFinishedRuns ?? MEMORY_JOB_MAX_FINISHED_RUNS);
  }

  async createRun(record: JobRunRecord | WorkflowRunRecord): Promise<void> {
    this.removeExpired();
    this.removeExpiredRunners();
    this.keep({ ...record, revision: 1, updatedAt: Date.now() });
  }

  async createRunIfAbsent(record: JobRunRecord | WorkflowRunRecord): Promise<boolean> {
    this.removeExpired();
    if (this.runs.has(record.runId)) return false;
    this.keep({ ...record, revision: 1, updatedAt: Date.now() });
    return true;
  }

  async updateRun(runId: string, updates: Partial<JobRunRecord | WorkflowRunRecord>): Promise<void> {
    const existing = this.liveRun(runId);
    if (existing) this.merge(existing, updates);
  }

  async updateUnfinishedRun(
    runId: string,
    updates: Partial<JobRunRecord | WorkflowRunRecord>,
    condition?: UnfinishedRunCondition,
  ): Promise<boolean> {
    const existing = this.liveRun(runId);
    if (!existing || !isUnfinishedRun(existing, condition)) return false;
    this.merge(existing, updates);
    return true;
  }

  private merge(existing: JobRunRecord | WorkflowRunRecord, updates: Partial<JobRunRecord | WorkflowRunRecord>): void {
    const { runId: _ignoreRunId, ...safeUpdates } = updates;
    const revision = (existing.revision ?? 0) + 1;
    this.keep({ ...existing, ...safeUpdates, revision, updatedAt: Date.now() });
  }

  /** Store a run; a finished one goes last in the finish order, and the oldest beyond the cap are removed. */
  private keep(record: JobRunRecord | WorkflowRunRecord): void {
    this.runs.set(record.runId, record);
    this.finished.delete(record.runId);
    if (!FINISHED_JOB_STATES.has(record.state)) return;
    this.finished.add(record.runId);
    for (const oldest of this.finished) {
      if (this.finished.size <= this.maxFinishedRuns) break;
      this.remove(oldest);
    }
  }

  async getRun(runId: string): Promise<JobRunRecord | WorkflowRunRecord | null> {
    const record = this.liveRun(runId);
    return record ? { ...record } : null;
  }

  /** The run, unless it finished longer than the retention ago, which removes it. */
  private liveRun(runId: string): JobRunRecord | WorkflowRunRecord | undefined {
    this.removeExpired();
    return this.runs.get(runId);
  }

  /** Remove the finished runs whose last write is older than the retention: the first ones in the finish order. */
  private removeExpired(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const runId of this.finished) {
      const record = this.runs.get(runId);
      if (record && (record.updatedAt ?? record.startedAt) > cutoff) break;
      this.remove(runId);
    }
  }

  private removeExpiredRunners(): void {
    const now = Date.now();
    for (const [runnerId, expiresAt] of this.runnerExpiries) {
      if (expiresAt <= now) this.runnerExpiries.delete(runnerId);
    }
  }

  private remove(runId: string): void {
    this.runs.delete(runId);
    this.finished.delete(runId);
    this.cancelRequests.delete(runId);
    this.claims.delete(runId);
  }

  async listRuns(opts?: {
    jobId?: string;
    sessionId?: string;
    state?: JobExecutionState;
    limit?: number;
  }): Promise<(JobRunRecord | WorkflowRunRecord)[]> {
    this.removeExpired();
    let results = [...this.runs.values()];

    if (opts?.jobId) {
      results = results.filter((r) => r.jobId === opts.jobId);
    }
    if (opts?.sessionId) {
      results = results.filter((r) => r.sessionId === opts.sessionId);
    }
    if (opts?.state) {
      results = results.filter((r) => r.state === opts.state);
    }

    // Sort by startedAt descending
    results.sort((a, b) => b.startedAt - a.startedAt);

    if (opts?.limit !== undefined && opts.limit > 0) {
      results = results.slice(0, opts.limit);
    }

    return results.map((r) => ({ ...r }));
  }

  async cleanup(olderThanMs: number): Promise<number> {
    const cutoff = Date.now() - olderThanMs;
    let removed = 0;
    for (const [runId, record] of this.runs) {
      if (record.startedAt < cutoff) {
        this.remove(runId);
        removed++;
      }
    }
    return removed;
  }

  async requestCancel(runId: string): Promise<void> {
    this.cancelRequests.add(runId);
  }

  async isCancelRequested(runId: string): Promise<boolean> {
    return this.cancelRequests.has(runId);
  }

  async touchRunner(runnerId: string, ttlSeconds: number): Promise<void> {
    this.runnerExpiries.set(runnerId, Date.now() + ttlSeconds * 1000);
  }

  async isRunnerAlive(runnerId: string): Promise<boolean> {
    return (this.runnerExpiries.get(runnerId) ?? 0) > Date.now();
  }

  async swapCleanupPending(
    runId: string,
    expected: JobCleanupPending,
    next: JobCleanupPending | undefined,
  ): Promise<boolean> {
    const existing = this.liveRun(runId);
    if (!existing || !isCleanupPending(existing.cleanupPending, expected)) return false;
    this.merge(existing, { cleanupPending: next });
    return true;
  }

  async claimRun(runId: string): Promise<boolean> {
    if (this.claims.has(runId)) return false;
    this.claims.add(runId);
    return true;
  }

  async readLeases(key: string): Promise<string> {
    return this.liveLease(key)?.value ?? '';
  }

  async swapLeases(key: string, expected: string, next: string, ttlSeconds: number): Promise<boolean> {
    if ((this.liveLease(key)?.value ?? '') !== expected) return false;
    this.leases.set(key, { value: next, expiresAt: Date.now() + ttlSeconds * 1000 });
    return true;
  }

  /** The lease `key`, unless it expired, which removes it. */
  private liveLease(key: string): { value: string; expiresAt: number } | undefined {
    const lease = this.leases.get(key);
    if (lease && lease.expiresAt <= Date.now()) {
      this.leases.delete(key);
      return undefined;
    }
    return lease;
  }

  async dispose(): Promise<void> {
    this.leases.clear();
    this.runs.clear();
    this.finished.clear();
    this.cancelRequests.clear();
    this.runnerExpiries.clear();
    this.claims.clear();
  }
}
