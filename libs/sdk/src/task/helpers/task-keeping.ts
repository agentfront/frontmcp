/**
 * How long a task's record is kept, and with it the task's place in `tasks.maxConcurrentPerSession`: its `ttl` from its
 * creation, and for as long as it runs. A running task that outlives its ttl is still listed, read and cancelled.
 *
 * @module task/helpers/task-keeping
 */
import { LOST_RUN_MARGIN_MS } from '../../background-run/background-run.types';
import { TASK_DEFAULTS, type TaskRecord } from '../task.types';

/** How often a running task says that its process lives, and for how long that holds. */
export const HEARTBEAT_MS = 10_000;
export const HEARTBEAT_HOLDS_MS = 30_000;
/** How long the client can read how a task ended that ended past its ttl, or whose run was lost. */
const READABLE_AFTER_END_MS = 60_000;

type Kept = Pick<TaskRecord, 'createdAt' | 'ttlMs'>;

const endOfTtl = ({ createdAt, ttlMs }: Kept) => Date.parse(createdAt) + (ttlMs ?? TASK_DEFAULTS.maxTtlMs);

/** Until when a task is kept that runs until `runsUntil` at least (epoch ms): past the moment it counts as lost. */
export function keptWhileRunning(task: Kept, runsUntil = Date.now() + HEARTBEAT_HOLDS_MS): number {
  return Math.max(endOfTtl(task), runsUntil + LOST_RUN_MARGIN_MS + READABLE_AFTER_END_MS);
}

/** Until when a task is kept that ends now. */
export function keptOnceEnded(task: Kept, now = Date.now()): number {
  const ttlEnds = endOfTtl(task);
  return ttlEnds > now ? ttlEnds : now + READABLE_AFTER_END_MS;
}

/** The change a running task makes to be kept longer: none while its ttl is far from its end. */
export function keepRunning(task: Kept): Pick<TaskRecord, 'expiresAt'> | undefined {
  const expiresAt = keptWhileRunning(task);
  return expiresAt > endOfTtl(task) ? { expiresAt } : undefined;
}
