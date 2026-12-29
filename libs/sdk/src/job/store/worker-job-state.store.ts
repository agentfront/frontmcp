import { FINISHED_JOB_STATES } from './job-state.interface';
import { claimKey, parseRun, runKey, runnerKey, StorageJobStateStore, type RunRecord } from './storage-job-state.store';

const OPEN_RUN_PREFIX = 'open:';

/** How long a claim holds: an isolate that stops before it ended the run leaves it to the next one. */
const CLAIM_SECONDS = 60;

/**
 * The job store of a Worker, on D1 or a Durable Object. Its isolates come and go, and none reads every run when it
 * starts, so each run that is unfinished or owes its cleanup also has a key `open:<runId>`, which holds the id of its
 * runner: the runs whose runner is gone are found without reading any other.
 */
export class WorkerJobStateStore extends StorageJobStateStore {
  override async createRun(record: RunRecord): Promise<void> {
    await this.markOpen(record);
    await super.createRun(record);
  }

  override async createRunIfAbsent(record: RunRecord): Promise<boolean> {
    // Before the run, as in createRun(): one that is stored without its key would not be found
    const { runner } = record;
    const ttlSeconds = this.ttlSeconds;
    if (runner) await this.storage.setIfAbsent(`${OPEN_RUN_PREFIX}${record.runId}`, runner.id, { ttlSeconds });
    if (!(await super.createRunIfAbsent(record))) return false;
    await this.markOpen(record);
    return true;
  }

  override claimRun(runId: string): Promise<boolean> {
    return this.storage.setIfAbsent(claimKey(runId), '1', { ttlSeconds: CLAIM_SECONDS });
  }

  async listAbandonedRuns(limit: number): Promise<RunRecord[]> {
    const openKeys = await this.storage.keys(`${OPEN_RUN_PREFIX}*`);
    if (openKeys.length === 0) return [];
    const runnerIds = await this.storage.mget(openKeys);
    const heartbeats = await this.storage.mget(runnerIds.map((runnerId) => runnerKey(runnerId ?? '')));
    const abandoned = openKeys.filter((_key, index) => heartbeats[index] === null);
    // From a place of its own each time, so runs that nobody can end don't hide the others
    const first = Math.floor(Math.random() * abandoned.length);
    const looked = [...abandoned.slice(first), ...abandoned.slice(0, first)].slice(0, limit);
    if (looked.length === 0) return [];
    const found = await this.storage.mget(looked.map((key) => runKey(key.slice(OPEN_RUN_PREFIX.length))));
    const runs = found.filter((raw): raw is string => raw !== null).map(parseRun);
    // An isolate that stopped right after a run's end left its key
    const ended = runs.filter((run) => FINISHED_JOB_STATES.has(run.state) && !run.cleanupPending);
    await Promise.all(ended.map((run) => this.markOpen(run)));
    return runs.filter((run) => !ended.includes(run));
  }

  protected override async updated(run: RunRecord, updates: Partial<RunRecord>): Promise<void> {
    const isOther = 'runner' in updates || 'cleanupPending' in updates;
    if (isOther || FINISHED_JOB_STATES.has(run.state)) await this.markOpen(run);
  }

  /** Keep the run's `open` key while somebody has to end the run or its cleanup, and remove it after that. */
  private async markOpen(run: RunRecord): Promise<void> {
    const runner = run.cleanupPending?.runner ?? (FINISHED_JOB_STATES.has(run.state) ? undefined : run.runner);
    const key = `${OPEN_RUN_PREFIX}${run.runId}`;
    if (runner) await this.storage.set(key, runner.id, { ttlSeconds: this.ttlSeconds });
    else await this.storage.delete(key);
  }
}
