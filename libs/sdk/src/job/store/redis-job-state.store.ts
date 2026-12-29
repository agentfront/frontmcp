import { scanRedisKeys, type RedisScanClient } from '@frontmcp/utils';

import { type FrontMcpLogger } from '../../common/interfaces/logger.interface';
import { isCleanupPending } from './cleanup-pending';
import {
  type JobCleanupPending,
  type JobExecutionState,
  type JobRunRecord,
  type JobStateStore,
  type UnfinishedRunCondition,
  type WorkflowRunRecord,
} from './job-state.interface';
import { isUnfinishedRun } from './unfinished-run';

/**
 * Minimal Redis client interface covering operations used by this store.
 *
 * Since 1.14 runs are listed with SCAN (on every master of a cluster), not KEYS: `scan` replaces `keys`.
 */
export interface RedisStateStoreLike extends RedisScanClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: (string | number)[]): Promise<unknown>;
  del(key: string | string[]): Promise<number>;
  sadd(key: string, ...members: string[]): Promise<number>;
  srem(key: string, ...members: string[]): Promise<number>;
  smembers(key: string): Promise<string[]>;
  expire?(key: string, seconds: number): Promise<unknown>;
  /** `EVAL script numKeys ...keys ...args`: the leases and a run's end are swapped by a script on one key. */
  eval(script: string, numKeys: number, ...keysAndArgs: (string | number)[]): Promise<unknown>;
  quit?(): Promise<unknown>;
}

export interface RedisJobStateStoreOptions {
  /** Close the client on `dispose()`: set when the store created it (the factory does). @default false */
  ownsClient?: boolean;
}

/** How many times a conditional write of a run is read again after another write landed first. */
const MAX_SWAPS = 20;

/** Replace a key's value while it holds the expected one (an absent key holds `''`), with a TTL. */
const SWAP_SCRIPT = `
local current = redis.call('GET', KEYS[1]) or ''
if current ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1
`;

/** The stored run `raw` with `updates` merged in (never its `runId`), at the next revision. */
function updatedRun(raw: string, updates: Partial<JobRunRecord | WorkflowRunRecord>): string {
  const existing = JSON.parse(raw) as JobRunRecord;
  const { runId: _ignoreRunId, ...safeUpdates } = updates;
  return JSON.stringify({ ...existing, ...safeUpdates, revision: (existing.revision ?? 0) + 1, updatedAt: Date.now() });
}

/**
 * Redis implementation of JobStateStore.
 * Uses Redis hashes with TTL for production deployments.
 */
export class RedisJobStateStore implements JobStateStore {
  private readonly client: RedisStateStoreLike;
  private readonly keyPrefix: string;
  private readonly logger?: FrontMcpLogger;
  private readonly ttlSeconds: number;
  private ownsClient: boolean;

  constructor(
    client: RedisStateStoreLike,
    logger: FrontMcpLogger | undefined,
    keyPrefix = 'mcp:jobs:',
    ttlSeconds = 86400,
    options: RedisJobStateStoreOptions = {},
  ) {
    this.client = client;
    this.logger = logger;
    this.keyPrefix = keyPrefix;
    this.ttlSeconds = ttlSeconds;
    this.ownsClient = options.ownsClient ?? false;
  }

  private key(runId: string): string {
    return `${this.keyPrefix}run:${runId}`;
  }

  private indexKey(field: string, value: string): string {
    return `${this.keyPrefix}idx:${field}:${value}`;
  }

  private cancelKey(runId: string): string {
    return `${this.keyPrefix}cancel:${runId}`;
  }

  async createRun(record: JobRunRecord | WorkflowRunRecord): Promise<void> {
    const key = this.key(record.runId);
    const data = JSON.stringify({ ...record, revision: 1, updatedAt: Date.now() });
    await this.client.set(key, data, 'EX', this.ttlSeconds);
    await this.indexRun(record);
  }

  async createRunIfAbsent(record: JobRunRecord | WorkflowRunRecord): Promise<boolean> {
    const data = JSON.stringify({ ...record, revision: 1, updatedAt: Date.now() });
    const stored = await this.client.set(this.key(record.runId), data, 'EX', this.ttlSeconds, 'NX');
    if (stored !== 'OK') return false;
    await this.indexRun(record);
    return true;
  }

  /**
   * Index the run by jobId and sessionId for queries; an index lives as long as its newest run. Its members
   * outlive the runs they name (each new run renews the set's TTL), so {@link listRuns} drops the ones whose
   * run expired.
   */
  private async indexRun(record: JobRunRecord | WorkflowRunRecord): Promise<void> {
    if (record.jobId) await this.index(this.indexKey('jobId', record.jobId), record.runId);
    if (record.sessionId) await this.index(this.indexKey('sessionId', record.sessionId), record.runId);
  }

  private async index(key: string, runId: string): Promise<void> {
    await this.client.sadd(key, runId);
    await this.client.expire?.(key, this.ttlSeconds);
  }

  async updateRun(runId: string, updates: Partial<JobRunRecord | WorkflowRunRecord>): Promise<void> {
    const key = this.key(runId);
    const raw = await this.client.get(key);
    if (!raw) return;
    await this.client.set(key, updatedRun(raw, updates), 'EX', this.ttlSeconds);
  }

  async updateUnfinishedRun(
    runId: string,
    updates: Partial<JobRunRecord | WorkflowRunRecord>,
    condition?: UnfinishedRunCondition,
  ): Promise<boolean> {
    return this.updateRunIf(runId, (run) => isUnfinishedRun(run, condition), updates);
  }

  async swapCleanupPending(
    runId: string,
    expected: JobCleanupPending,
    next: JobCleanupPending | undefined,
  ): Promise<boolean> {
    return this.updateRunIf(runId, (run) => isCleanupPending(run.cleanupPending, expected), { cleanupPending: next });
  }

  private async updateRunIf(
    runId: string,
    applies: (run: JobRunRecord) => boolean,
    updates: Partial<JobRunRecord | WorkflowRunRecord>,
  ): Promise<boolean> {
    const key = this.key(runId);
    for (let swaps = 0; swaps < MAX_SWAPS; swaps++) {
      const raw = await this.client.get(key);
      if (!raw || !applies(JSON.parse(raw) as JobRunRecord)) return false;
      if ((await this.client.eval(SWAP_SCRIPT, 1, key, raw, updatedRun(raw, updates), this.ttlSeconds)) === 1) {
        return true;
      }
    }
    throw new Error(`run ${runId} changed under each of ${MAX_SWAPS} writes`);
  }

  async getRun(runId: string): Promise<JobRunRecord | WorkflowRunRecord | null> {
    const raw = await this.client.get(this.key(runId));
    if (!raw) return null;
    return JSON.parse(raw);
  }

  async listRuns(opts?: {
    jobId?: string;
    sessionId?: string;
    state?: JobExecutionState;
    limit?: number;
  }): Promise<(JobRunRecord | WorkflowRunRecord)[]> {
    let runIds: string[];
    let indexKey: string | undefined;

    if (opts?.jobId) {
      indexKey = this.indexKey('jobId', opts.jobId);
      runIds = await this.client.smembers(indexKey);
    } else if (opts?.sessionId) {
      indexKey = this.indexKey('sessionId', opts.sessionId);
      runIds = await this.client.smembers(indexKey);
    } else {
      // Scan for all run keys (expensive, use with caution)
      const keys = await scanRedisKeys(this.client, `${this.keyPrefix}run:*`);
      runIds = keys.map((k: string) => k.replace(`${this.keyPrefix}run:`, ''));
    }

    const results: (JobRunRecord | WorkflowRunRecord)[] = [];
    const expired: string[] = [];
    for (const runId of runIds) {
      const record = await this.getRun(runId);
      if (!record) {
        expired.push(runId);
        continue;
      }
      if (opts?.state && record.state !== opts.state) continue;
      results.push(record);
    }

    // A run is stored before it is indexed, so an id without a run names one that expired or was removed
    if (indexKey && expired.length > 0) await this.dropFromIndex(indexKey, expired);

    results.sort((a, b) => b.startedAt - a.startedAt);

    if (opts?.limit) {
      return results.slice(0, opts.limit);
    }

    return results;
  }

  /** Drop the ids of runs that are gone from an index; a failure only leaves them for the next listing. */
  private async dropFromIndex(indexKey: string, runIds: string[]): Promise<void> {
    try {
      await this.client.srem(indexKey, ...runIds);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger?.warn(`Could not drop ${runIds.length} expired run(s) from ${indexKey}: ${message}`);
    }
  }

  async cleanup(olderThanMs: number): Promise<number> {
    // Redis TTL handles cleanup; this is for manual purge
    const cutoff = Date.now() - olderThanMs;
    const keys = await scanRedisKeys(this.client, `${this.keyPrefix}run:*`);
    let removed = 0;

    for (const key of keys) {
      const raw = await this.client.get(key);
      if (!raw) continue;
      const record = JSON.parse(raw);
      if (record.startedAt < cutoff) {
        await this.client.del(key);

        // Remove runId from index sets to prevent stale references
        const runId = key.replace(`${this.keyPrefix}run:`, '');
        if (record.jobId) {
          await this.client.srem(this.indexKey('jobId', record.jobId), runId);
        }
        if (record.sessionId) {
          await this.client.srem(this.indexKey('sessionId', record.sessionId), runId);
        }

        removed++;
      }
    }

    return removed;
  }

  async requestCancel(runId: string): Promise<void> {
    await this.client.set(this.cancelKey(runId), '1', 'EX', this.ttlSeconds);
  }

  async isCancelRequested(runId: string): Promise<boolean> {
    return (await this.client.get(this.cancelKey(runId))) !== null;
  }

  async touchRunner(runnerId: string, ttlSeconds: number): Promise<void> {
    await this.client.set(`${this.keyPrefix}runner:${runnerId}`, '1', 'EX', ttlSeconds);
  }

  async isRunnerAlive(runnerId: string): Promise<boolean> {
    return (await this.client.get(`${this.keyPrefix}runner:${runnerId}`)) !== null;
  }

  async claimRun(runId: string): Promise<boolean> {
    return (await this.client.set(`${this.keyPrefix}claim:${runId}`, '1', 'NX', 'EX', this.ttlSeconds)) === 'OK';
  }

  async readLeases(key: string): Promise<string> {
    return (await this.client.get(this.leaseKey(key))) ?? '';
  }

  async swapLeases(key: string, expected: string, next: string, ttlSeconds: number): Promise<boolean> {
    return (await this.client.eval(SWAP_SCRIPT, 1, this.leaseKey(key), expected, next, ttlSeconds)) === 1;
  }

  private leaseKey(key: string): string {
    return `${this.keyPrefix}lease:${key}`;
  }

  async dispose(): Promise<void> {
    // A client passed in is shared and outlives the store
    if (!this.ownsClient) return;
    this.ownsClient = false;
    try {
      await this.client.quit?.();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger?.warn(`Could not close the job state store's redis client: ${message}`);
    }
  }
}
