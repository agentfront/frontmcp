import {
  getRuntimeContext,
  runOutsideRequest,
  SharedRun,
  startOutsideRequest,
  type RequestEntry,
} from '@frontmcp/utils';

import {
  type EventContext,
  type EventSubscriptionRef,
  type EventUnsubscribeReason,
  type FrontMcpLogger,
} from '../../common';
import { heldSubscriptionInfoOf, type EventPollSubscriptionInfo } from '../event-subscription-info';

/** A poll subscription the server keeps alive while its key keeps polling. */
interface PollLease {
  subscription: EventSubscriptionRef;
  arguments: Record<string, unknown>;
  /** The owner's key, or undefined for the lease anonymous callers share. */
  principalKey: string | undefined;
  /** Whose share of leases this one uses: the reader that started it (see `EventReader.quotaKey`). */
  quotaKey: string | undefined;
  expiresAt: number;
  /** Tells the event the subscription ended. */
  end: (reason: EventUnsubscribeReason) => Promise<void>;
}

/** A lease whose `onSubscribe` is running. */
interface StartingLease {
  quotaKey: string | undefined;
  start: SharedRun<void>;
  /** The lease before it that lapsed, until it is ended. */
  lapsed?: PollLease;
}

export interface PollLeaseRequest {
  subscription: EventSubscriptionRef;
  arguments: Record<string, unknown>;
  principalKey: string | undefined;
  /** Whose share of leases a new lease uses; the owner's key when unset. */
  quotaKey?: string;
  /** How long the lease lasts without another poll. */
  leaseMs: number;
  /** The event's context, whose `onSubscribe` and `onUnsubscribe` the lease calls. */
  context: EventContext;
  /** Enters a request of the caller, for the `onUnsubscribe` of a lease this poll starts. @default outside every request */
  inRequest?: RequestEntry;
}

export interface EventPollLeasesOptions {
  /** `events.subscriptions.maxPerPrincipal`. */
  maxPerPrincipal: number;
  logger: FrontMcpLogger;
}

/** The shortest a poll lease lasts, whatever the poll interval. */
export const POLL_LEASE_MIN_MS = 300_000;
/** How many poll intervals a lease lasts. */
export const POLL_LEASE_INTERVALS = 5;
/** How often lapsed leases are looked for. */
export const POLL_LEASE_SWEEP_INTERVAL_MS = 60_000;
/** How many poll leases one process keeps, for all callers together. */
export const MAX_POLL_LEASES = 10_000;

/** How long a poll lease lasts for a poll interval: five intervals, and at least five minutes. */
export function pollLeaseMs(nextPollMs: number): number {
  return Math.max(POLL_LEASE_MIN_MS, POLL_LEASE_INTERVALS * nextPollMs);
}

/**
 * The lifecycle of poll subscriptions. Poll has no goodbye, so a subscription is a lease its polls renew: `onSubscribe`
 * runs at the first poll of a key, `onUnsubscribe(..., 'expired')` when no poll renewed it in time. In memory only.
 */
export class EventPollLeases {
  private readonly leases = new Map<string, PollLease>();
  /** The leases whose `onSubscribe` is running, so concurrent first polls wait for it instead of calling it again. */
  private readonly starting = new Map<string, StartingLease>();
  private readonly logger: FrontMcpLogger;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private lastSweepAt = 0;

  /** Takes the per-owner lease limit and the logger to report lease ends with. */
  constructor(private readonly options: EventPollLeasesOptions) {
    this.logger = options.logger.child('EventPollLeases');
  }

  /** How many leases are alive. */
  get size(): number {
    return this.leases.size;
  }

  /**
   * Whether a new lease would exceed what one reader (an owner, or an anonymous session), or the process, may hold. A
   * lapsed lease takes no place, also before a sweep ends it.
   */
  isFull(quotaKey: string | undefined): boolean {
    const now = Date.now();
    const live = [...this.leases.values()].filter((lease) => lease.expiresAt > now);
    const starting = [...this.starting].filter(([id]) => !this.leases.has(id)).map(([, start]) => start);
    const taken = [...live, ...starting];
    if (taken.length >= MAX_POLL_LEASES) return true;
    return taken.filter((lease) => lease.quotaKey === quotaKey).length >= this.options.maxPerPrincipal;
  }

  /** Whether the subscription already has a lease that did not lapse, or is getting one. */
  has(subscriptionId: string): boolean {
    const lease = this.leases.get(subscriptionId);
    return (lease !== undefined && lease.expiresAt > Date.now()) || this.starting.has(subscriptionId);
  }

  /** The leases this process holds, of every event or of one, with when each lapses unless a poll renews it. */
  list(eventName?: string): EventPollSubscriptionInfo[] {
    const listed: EventPollSubscriptionInfo[] = [];
    for (const lease of this.leases.values()) {
      if (eventName !== undefined && lease.subscription.name !== eventName) continue;
      const held = heldSubscriptionInfoOf(lease.subscription, lease.principalKey, lease.arguments);
      listed.push({ ...held, mode: 'poll', expiresAt: lease.expiresAt });
    }
    return listed;
  }

  /**
   * Renew the lease of a poll, or start it: a new lease calls the event's `onSubscribe` first. A lease that lapsed ends
   * as `'expired'` before that, also when no sweep has found it yet.
   */
  async renew(request: PollLeaseRequest): Promise<void> {
    const { subscription, leaseMs } = request;
    const now = Date.now();
    const pending = this.starting.get(subscription.id);
    const lease = this.leases.get(subscription.id);
    if (pending || (lease && lease.expiresAt > now)) {
      if (lease) lease.expiresAt = now + leaseMs;
      this.sweepIfDue(now);
      return pending?.start.join(() => this.startLease(request, now, pending));
    }
    // Taken from the sweep, which no poll waits for
    this.leases.delete(subscription.id);
    this.sweepIfDue(now);
    const starting: StartingLease = {
      quotaKey: request.quotaKey ?? request.principalKey,
      start: new SharedRun({ inRequest: true }),
      lapsed: lease,
    };
    this.starting.set(subscription.id, starting);
    return starting.start.join(() => this.startLease(request, now, starting));
  }

  private async startLease(request: PollLeaseRequest, now: number, starting: StartingLease): Promise<void> {
    try {
      await this.subscribe(request, now, starting);
    } finally {
      this.starting.delete(request.subscription.id);
    }
  }

  /** End the lease that lapsed, if any, and call the event's `onSubscribe`; then keep the new lease. */
  private async subscribe(request: PollLeaseRequest, now: number, starting: StartingLease): Promise<void> {
    const { subscription, context, leaseMs, inRequest } = request;
    if (starting.lapsed) await this.end(starting.lapsed, 'expired');
    starting.lapsed = undefined;
    await context.onSubscribe?.(request.arguments, subscription);
    this.leases.set(subscription.id, {
      subscription,
      arguments: request.arguments,
      principalKey: request.principalKey,
      quotaKey: request.quotaKey ?? request.principalKey,
      expiresAt: now + leaseMs,
      end: async (reason) => {
        const tell = async () => context.onUnsubscribe?.(request.arguments, subscription, reason);
        await (inRequest ? inRequest.run(tell) : runOutsideRequest(tell));
      },
    });
  }

  /** End every lease no poll renewed in time. */
  async sweep(now = Date.now()): Promise<void> {
    this.lastSweepAt = now;
    for (const [subscriptionId, lease] of this.leases) {
      if (lease.expiresAt > now) continue;
      this.leases.delete(subscriptionId);
      await this.end(lease, 'expired');
    }
  }

  /** Look for lapsed leases on a timer, where the process is long-lived. */
  start(): void {
    const { runtime, deployment } = getRuntimeContext();
    if (deployment === 'serverless' || runtime === 'edge' || runtime === 'browser') return;
    this.sweepTimer = setInterval(() => this.sweepInBackground(Date.now()), POLL_LEASE_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  /** Stop the timer and forget the leases: a restart starts them again at the next poll. */
  stop(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    this.leases.clear();
  }

  /** Sweep in the background when the last sweep is old enough: the only sweep where no timer runs. */
  private sweepIfDue(now: number): void {
    if (now - this.lastSweepAt < POLL_LEASE_SWEEP_INTERVAL_MS) return;
    this.sweepInBackground(now);
  }

  /** Run a sweep nobody waits for, outside the request that found it due; its failure is logged. */
  private sweepInBackground(now: number): void {
    // Before the sweep has its turn, so nothing starts another meanwhile
    this.lastSweepAt = now;
    startOutsideRequest(() => this.sweep(now)).catch((error: unknown) =>
      this.logger.warn('The poll lease sweep failed', error),
    );
  }

  /** Tell the event a lease ended; a failure there is logged, never thrown. */
  private async end(lease: PollLease, reason: EventUnsubscribeReason): Promise<void> {
    try {
      await lease.end(reason);
    } catch (error) {
      const { id, name } = lease.subscription;
      this.logger.warn(`onUnsubscribe of event "${name}" failed for poll subscription ${id}`, error);
    }
  }
}
