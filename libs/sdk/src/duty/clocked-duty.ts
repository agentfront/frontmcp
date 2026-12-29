import { type RootStorage } from '@frontmcp/utils';

import type { DutyRunContext, FrontMcpLogger } from '../common';
import { outlasts } from '../provider/provider.lifecycle';
import { claimDueRun, settleCronClaim, type CronClaim, type CronSchedule } from './cron-schedule';
import { LeaseHolder } from './lease-holder';

/** How long a duty may run where a clock starts it: Cloudflare ends the call of a Cron Trigger after 15 minutes. */
export const CLOCKED_RUN_LIMIT_MS = 14 * 60_000;
/** How long a duty has to end once its `signal` aborted. */
export const CLOCKED_RUN_WIND_DOWN_MS = 30_000;

const MINUTE_MS = 60_000;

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
 */
export async function runDutyIfDue(options: ClockedDutyOptions, storage: RootStorage): Promise<void> {
  const { label, key, leaseMs, logger } = options;
  const controller = new AbortController();
  const lease = new LeaseHolder({
    label,
    key,
    leaseMs,
    storage,
    // Whoever holds the lease meanwhile is no news: the next tick asks again
    logger: { info: () => undefined, warn: (message: string) => logger.warn(message) },
    onAcquired: () => undefined,
    onLost: () => controller.abort(),
  });
  await lease.start();
  let hasEnded = true;
  try {
    const taken = lease.holding ? await takeDueRun(options, storage) : undefined;
    if (taken) hasEnded = await endsInTime(options, taken.scheduledAt, controller);
    if (taken?.claim && options.owedUntilRun && hasEnded) await settleCronClaim(storage, ranKeyOf(key), taken.claim);
  } finally {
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
  options.logger.warn(`${options.label} did not end within ${CLOCKED_RUN_LIMIT_MS / MINUTE_MS} minutes`);
  return false;
}

const ranKeyOf = (key: string) => `${key}:ran`;

/** Note the run that is due as taken; undefined when none is. */
async function takeDueRun(options: ClockedDutyOptions, storage: RootStorage): Promise<TakenRun | undefined> {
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
  await storage.set(ranKey, String(minute), { ttlSeconds: Math.ceil((everyMs + MINUTE_MS) / 1_000) });
  return { scheduledAt: minute };
}
