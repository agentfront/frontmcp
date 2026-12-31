import { type NamespacedStorage } from '@frontmcp/utils';

import type { DutyRunContext, FrontMcpLogger } from '../common';
import { ClockedRunOverdueError } from '../errors/clock.errors';
import { outlasts } from '../provider/provider.lifecycle';
import {
  claimDueRun,
  settleCronClaim,
  type CronClaim,
  type CronLedgerStorage,
  type CronSchedule,
} from './cron-schedule';
import { LeaseHolder, type LeaseStorage } from './lease-holder';

/** How long a duty may run where a clock starts it: Cloudflare ends the call of a Cron Trigger after 15 minutes. */
export const CLOCKED_RUN_LIMIT_MS = 14 * 60_000;
/** How long a duty has to end once its `signal` aborted. */
export const CLOCKED_RUN_WIND_DOWN_MS = 30_000;

const MINUTE_MS = 60_000;

/** The store operations that a duty's lease and its last time need. */
export type ClockedDutyStorage = LeaseStorage & CronLedgerStorage & Pick<NamespacedStorage, 'setIfAbsent'>;

export interface ClockedDutyOptions {
  /** What runs, as logs name it. */
  label: string;
  key: string;
  leaseMs: number;
  /** The times of a cron duty; without it the duty runs every `everyMs`. */
  cron?: CronSchedule;
  everyMs?: number;
  /** Keep a time of `cron` owed until its run ended, so that the next tick makes the run of one that was cut off. */
  owedUntilRun?: boolean;
  logger: Pick<FrontMcpLogger, 'warn'>;
  /** Stops the run when what it belongs to is shut down; nothing starts after that. */
  stopped?: AbortSignal;
  /** Makes the run for `scheduledAt`, the time of `cron` it is for. */
  run(context: DutyRunContext, scheduledAt: number): unknown;
}

/** A run that was taken: for a time of a cron, with the claim to settle. */
interface TakenRun {
  scheduledAt: number;
  claim?: CronClaim;
}

/**
 * One turn of a duty where a clock starts it: take the duty's lease, make the run that is due, and give the lease back.
 * The run is noted before it starts, so a time is never run twice, whoever calls the clock and how often; only one that
 * is owed until its run ended is taken again when that run did not.
 *
 * @throws what the run throws, ClockedRunOverdueError for one that goes on after its limit, and the store's error when
 *   the lease could not be asked for; a lease that another isolate holds is no failure
 */
export async function runDutyIfDue(options: ClockedDutyOptions, storage: ClockedDutyStorage): Promise<void> {
  const { label, key, leaseMs, logger, stopped } = options;
  if (stopped?.aborted) return;
  const controller = new AbortController();
  const stopRun = () => controller.abort();
  stopped?.addEventListener('abort', stopRun);
  const lease = new LeaseHolder({
    label,
    key,
    leaseMs,
    storage,
    // Whoever holds the lease meanwhile is no news: the next tick asks again
    logger: { info: () => undefined, warn: (message: string) => logger.warn(message) },
    onAcquired: () => undefined,
    onLost: stopRun,
  });
  await lease.start();
  let hasEnded = true;
  try {
    if (!lease.holding && lease.storeFailure) throw lease.storeFailure.error;
    const taken = lease.holding && !controller.signal.aborted ? await takeDueRun(options, storage) : undefined;
    // Asked again: the stop, or the loss of the lease, may have come while the run was noted
    if (!taken || controller.signal.aborted) return;
    hasEnded = await endsInTime(options, taken.scheduledAt, controller);
    if (!hasEnded) throw new ClockedRunOverdueError(CLOCKED_RUN_LIMIT_MS / MINUTE_MS);
    if (taken.claim && options.owedUntilRun) await settleCronClaim(storage, ranKeyOf(key), taken.claim);
  } finally {
    stopped?.removeEventListener('abort', stopRun);
    await lease.stop(() => hasEnded);
  }
}

/** Run the duty and tell it to stop at the limit; false when it goes on all the same. */
async function endsInTime(
  options: ClockedDutyOptions,
  scheduledAt: number,
  controller: AbortController,
): Promise<boolean> {
  const running = Promise.resolve().then(() => options.run({ signal: controller.signal }, scheduledAt));
  if (!(await outlasts(() => running, CLOCKED_RUN_LIMIT_MS))) return true;
  controller.abort();
  if (!(await outlasts(() => running, CLOCKED_RUN_WIND_DOWN_MS))) return true;
  running.catch(() => undefined);
  return false;
}

export const ranKeyOf = (key: string) => `${key}:ran`;

/** Note the run that is due as taken; undefined when none is. */
async function takeDueRun(options: ClockedDutyOptions, storage: ClockedDutyStorage): Promise<TakenRun | undefined> {
  const { cron, everyMs = MINUTE_MS, owedUntilRun } = options;
  const ranKey = ranKeyOf(options.key);
  if (cron) {
    const claim = await claimDueRun(cron, storage, ranKey, owedUntilRun);
    return claim && { scheduledAt: claim.scheduledAt, claim };
  }
  // In whole minutes, as the clock ticks: a tick that comes a second early is not one too early
  const minute = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;
  const lastMinute = await storage.get(ranKey);
  if (lastMinute !== null && minute - Number(lastMinute) < everyMs) return undefined;
  const ttl = { ttlSeconds: Math.ceil((everyMs + MINUTE_MS) / 1_000) };
  // Only in place of the time that was read: whoever took the lease meanwhile may have noted a later one
  const isNoted = await (lastMinute === null
    ? storage.setIfAbsent(ranKey, String(minute), ttl)
    : storage.setIfEquals(ranKey, lastMinute, String(minute), ttl));
  return isNoted ? { scheduledAt: minute } : undefined;
}
