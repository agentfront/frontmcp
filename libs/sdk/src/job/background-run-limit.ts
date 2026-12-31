import { isAnonymousSubject } from '@frontmcp/auth';
import { sha256Hex } from '@frontmcp/utils';

import { workflowTriggerOf } from '../common/utils/principal.utils';
import { JobStoreNotSupportedError } from '../errors';
import { FINISHED_JOB_STATES, type JobRunRecord, type JobStateStore } from './store/job-state.interface';

/** How many background runs a caller may have where each takes a Durable Object, unless the host says otherwise. */
export const DEFAULT_BACKGROUND_RUNS_PER_CALLER = 16;

/** How long the count of a caller is kept after their last start: 30 days, as a job without a timeout may run on. */
const KEPT_SECONDS = 30 * 86_400;

/** How long a counted run may have no record: it is counted before it is stored. */
const STORED_WITHIN_MS = 60_000;

/** A run that took longer than this to be stored is counted once more, as its place may be given away. */
export const COUNT_AGAIN_AFTER_MS = STORED_WITHIN_MS / 2;

/** How often a start reads the count again after another start changed it. */
const MAX_SWAPS = 100;

/** A counted run: its id, and when it was counted. */
type CountedRun = [runId: string, since: number];

/** Counts the background runs of each caller that have not ended, in the job store: all instances of a server count together. */
export class BackgroundRunLimit {
  /** @param readRun - Reads a run as it is now: one whose runner is gone has ended */
  constructor(
    private readonly store: JobStateStore,
    readonly maxRunsPerCaller: number,
    private readonly readRun: (runId: string) => Promise<JobRunRecord | null>,
  ) {
    if (store.readLeases && store.swapLeases) return;
    throw new JobStoreNotSupportedError(
      'jobs.background.maxRunsPerCaller needs a job store that counts: a D1 database, a Durable Object, Redis or SQLite',
    );
  }

  /**
   * Counts `runId` for `caller`, once however often it is asked for; false when the caller has as many unfinished runs
   * as they may.
   */
  async take(caller: string, runId: string): Promise<boolean> {
    const key = `background:${sha256Hex(caller).slice(0, 32)}`;
    for (let swap = 0; swap < MAX_SWAPS; swap++) {
      const kept = (await this.store.readLeases?.(key)) ?? '';
      let counted: CountedRun[] = kept ? JSON.parse(kept) : [];
      const others = counted.filter(([id]) => id !== runId);
      if (others.length < counted.length) counted = others;
      else if (counted.length >= this.maxRunsPerCaller) {
        const isUnfinished = await Promise.all(counted.map((run) => this.isUnfinished(run)));
        counted = counted.filter((_, index) => isUnfinished[index]);
        if (counted.length >= this.maxRunsPerCaller) return false;
      }
      const next = JSON.stringify([...counted, [runId, Date.now()]]);
      if (await this.store.swapLeases?.(key, kept, next, KEPT_SECONDS)) return true;
    }
    return false;
  }

  private async isUnfinished([runId, since]: CountedRun): Promise<boolean> {
    const run = await this.readRun(runId);
    return run ? !FINISHED_JOB_STATES.has(run.state) : Date.now() - since < STORED_WITHIN_MS;
  }
}

/** Who a background run counts for at its server: its owner, the trigger that started it, or everyone without an identity together. */
export function backgroundCallerOf(
  { serverName, ownerIss, ownerTenant, ownerSub }: JobRunRecord,
  authInfo: Record<string, unknown> | undefined,
): string {
  const trigger = workflowTriggerOf(authInfo);
  if (trigger) return JSON.stringify([serverName, 'trigger', trigger.role]);
  if (!ownerSub || isAnonymousSubject(ownerSub)) return JSON.stringify([serverName, 'anonymous']);
  return JSON.stringify([serverName, 'owner', ownerIss, ownerTenant, ownerSub]);
}
