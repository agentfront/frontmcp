import type { EventDeliveryErrorCategory } from '@frontmcp/protocol';
import {
  AsyncLocalStorage,
  getAsyncContextMode,
  getMachineId,
  getRuntimeContext,
  randomUUID,
  runEach,
  type NamespacedStorage,
} from '@frontmcp/utils';

import { type FrontMcpLogger } from '../../common';
import { type EventPriority, type EventsConfig } from '../../common/metadata/event.metadata';
import { deliverySlotsPerSubscriber } from '../../common/utils/event-delivery-slots.utils';
import { deserializeAndDecrypt, encryptAndSerialize } from '../../elicitation/store/elicitation-encryption';
import { outlasts } from '../../provider/provider.lifecycle';
import { type EventMetrics } from './event-metrics';

/** What a delivery carries: an occurrence of an event, or an envelope: the subscription ended, or events were skipped. */
export type EventDeliveryKind = 'event' | 'terminated' | 'gap';

/** The callback and secrets of a delivery whose subscription is no longer stored. */
export interface EventDeliveryTarget {
  url: string;
  secret: string;
  previousSecret?: string;
  previousSecretUntil?: number;
}

export interface EventDeliveryRecord {
  id: string;
  kind: EventDeliveryKind;
  subscriptionId: string;
  eventName: string;
  /** The body, serialized once: these exact bytes are signed and sent on every attempt. */
  body: string;
  /** The `webhook-id`, the same on every attempt. */
  webhookId: string;
  /** How many attempts were made. */
  attempt: number;
  nextAttemptAt: number;
  firstAttemptAt: number;
  /** The process that holds the delivery until `leaseUntil`. */
  leaseOwner: string;
  leaseUntil: number;
  /** Set for a `terminated` envelope, whose subscription was removed before it is sent. */
  target?: EventDeliveryTarget;
  /** The owner of the subscription, whose deliveries share `concurrencyPerSubscriber`; unset, the subscription's own. */
  principalKey?: string;
  /** Which of its owner's waiting deliveries it starts before; unset, as in a record of an older version, `normal`. */
  priority?: EventPriority;
}

/** What `enqueue` takes: the outbox adds the id, the attempt count, the times and the lease. */
export type NewEventDelivery = Pick<
  EventDeliveryRecord,
  'kind' | 'subscriptionId' | 'eventName' | 'body' | 'webhookId' | 'target' | 'principalKey' | 'priority'
>;

export type EventDeliveryOutcome =
  | { result: 'delivered' }
  | { result: 'dropped'; reason: 'gone' | 'refused' }
  | { result: 'failed'; category: EventDeliveryErrorCategory }
  | { result: 'waiting' };

export interface EventOutboxOptions {
  /** The storage of the subscription store: the outbox keeps its records under `outbox:`. */
  storage: NamespacedStorage;
  /** Encrypts each record, as the subscription store does. */
  secret?: string;
  /** Whether the storage outlives the process: only then can another process finish a delivery. */
  durable: boolean;
  settings: EventsConfig['webhook']['delivery'];
  /** Makes one attempt of a delivery. */
  attempt: (delivery: EventDeliveryRecord) => Promise<EventDeliveryOutcome>;
  /**
   * The running request, set where the platform ends a request together with all it awaits (an edge runtime). Each has
   * slots of its own there ({@link EventOutbox.forRequest}).
   */
  runningRequest?: () => object | undefined;
  metrics: EventMetrics;
  logger: FrontMcpLogger;
  /** @default Math.random */
  random?: () => number;
}

const RECORD_PREFIX = 'outbox:';
/** How often deliveries another process left behind are looked for. */
export const OUTBOX_SWEEP_INTERVAL_MS = 30_000;
/** How long after an attempt could have ended its lease is still held. */
const LEASE_MARGIN_MS = 30_000;
/** How long a delivery waits before it looks again, where its subscription is suspended or its owner is unchecked. */
const SUSPENDED_RECHECK_MS = 30_000;
/** How many high-priority attempts of one owner are started in a row while a normal one of theirs waits. */
const MAX_HIGH_PRIORITY_IN_A_ROW = 4;
/** How many due deliveries a sweep collects to put in order before it starts them, so a long list delays none for long. */
const MAX_DUE_COLLECTED = 200;
/** How long a sweep collects them at most, so a slow store delays none for long either. */
const MAX_COLLECTING_MS = 1_000;

interface StoredDelivery {
  raw: string;
  record: EventDeliveryRecord;
}

/** The attempts of one owner that hold a slot, and what starts each one that waits, in the order they came. */
interface OwnerAttempts {
  active: Record<EventPriority, number>;
  waiting: Record<EventPriority, Array<() => void>>;
  /** How many high-priority ones were started in a row while a normal one waited. */
  highInARow: number;
}

/** What decides when a delivery is attempted: whose slot it takes, and before which others of that owner. */
interface SlotRequest {
  id: string;
  owner: string;
  priority: EventPriority;
}

/** An attempt that threw instead of answering with an outcome. */
interface AttemptError {
  result: 'error';
}

type UnfinishedOutcome = Extract<EventDeliveryOutcome, { result: 'failed' | 'waiting' }> | AttemptError;

/** Why a delivery was not completed, for the log line of an abandoned one. */
function reasonOf(outcome: UnfinishedOutcome): string {
  if (outcome.result === 'failed') return outcome.category;
  return outcome.result === 'waiting'
    ? 'the subscription is suspended, or its owner could not be checked'
    : 'the attempt could not be made';
}

/** The requests in the order given, but in the places of each owner its high-priority ones come first. */
function highPriorityFirst(due: SlotRequest[]): SlotRequest[] {
  const byOwner = new Map<string, Record<EventPriority, SlotRequest[]>>();
  for (const request of due) {
    const own = byOwner.get(request.owner) ?? { high: [], normal: [] };
    own[request.priority].push(request);
    byOwner.set(request.owner, own);
  }
  return due.flatMap(({ owner }) => {
    const own = byOwner.get(owner);
    return own?.high.shift() ?? own?.normal.shift() ?? [];
  });
}

/** An attempt of an outbox, and the attempts it queued where no timer runs; none any more once it ended. */
interface RunningAttempt {
  outbox: EventOutbox;
  queued?: Array<() => Promise<void>>;
}

/** The attempt the running code is part of. No request store, as an attempt enters requests of the owner and of nobody. */
const runningAttempts = new AsyncLocalStorage<RunningAttempt>();

/**
 * The handoff from publishing to delivery, at least once: each pending delivery is a stored record that the process
 * holding its lease attempts until it completes or is abandoned, and that another process takes over when the lease
 * expires.
 */
export class EventOutbox {
  private readonly ownerId: string;
  private readonly logger: FrontMcpLogger;
  private readonly random: () => number;
  private readonly usesTimers: boolean;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Map<string, Promise<void>>();
  /** The owner of each attempt waiting for a slot, in the order they came: whose turn it is when one is free. */
  private readonly turns: string[] = [];
  private activeAttempts = 0;
  /** The owners with an attempt that holds a slot or waits for one. */
  private readonly attemptsByOwner = new Map<string, OwnerAttempts>();
  private sweepTimer?: ReturnType<typeof setInterval>;
  private readonly ofRequests = new WeakMap<object, EventOutbox>();
  private stopped = false;

  /** Takes the storage, the delivery settings and the function that makes one attempt. */
  constructor(
    private readonly options: EventOutboxOptions,
    private readonly sweeps = { lastAt: 0 },
  ) {
    this.ownerId = `${getMachineId()}:${randomUUID()}`;
    this.logger = options.logger.child('EventOutbox');
    this.random = options.random ?? Math.random;
    const { runtime, deployment } = getRuntimeContext();
    this.usesTimers = deployment !== 'serverless' && runtime !== 'edge' && runtime !== 'browser';
  }

  /**
   * The outbox the running request queues to: this one, but on an edge runtime one of the request's own. A request the
   * platform ended there never gives its slots back, so another one must not wait for them. What an attempt does in a
   * request of its own, or of the owner, belongs to the request that makes the attempt.
   */
  forRequest(): EventOutbox {
    const { runningRequest } = this.options;
    if (!runningRequest) return this;
    const running = runningAttempts.getStore();
    if (running?.queued && running.outbox.options === this.options) return running.outbox;
    const request = runningRequest();
    const known = request && this.ofRequests.get(request);
    if (known) return known;
    const own = new EventOutbox(this.options, this.sweeps);
    if (request) this.ofRequests.set(request, own);
    return own;
  }

  /**
   * Store a delivery and attempt it: on a timer in a long-lived process, before returning elsewhere, or after the attempt
   * whose code queued it. Gives its id.
   */
  async enqueue(delivery: NewEventDelivery): Promise<string> {
    const now = Date.now();
    const record: EventDeliveryRecord = {
      ...delivery,
      id: `dlv_${randomUUID()}`,
      attempt: 0,
      nextAttemptAt: now,
      firstAttemptAt: now,
      leaseOwner: this.ownerId,
      leaseUntil: this.leaseEnd(now),
    };
    await this.options.storage.set(RECORD_PREFIX + record.id, await this.encode(record));
    const queued = runningAttempts.getStore()?.queued;
    if (this.usesTimers) {
      this.schedule(record.id, 0);
    } else if (queued) {
      queued.push(() => this.run(record.id));
    } else {
      await this.run(record.id);
    }
    return record.id;
  }

  /** Whether a delivery is still stored: neither acknowledged, dropped nor abandoned yet. */
  async isPending(deliveryId: string): Promise<boolean> {
    return this.options.storage.exists(RECORD_PREFIX + deliveryId);
  }

  /** Look for deliveries on a timer, where the process is long-lived and the storage is shared. */
  start(): void {
    if (!this.usesTimers || !this.options.durable) return;
    this.sweepInBackground();
    this.sweepTimer = setInterval(() => this.sweepInBackground(), OUTBOX_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  /**
   * Sweep when the last sweep is old enough: how retries and left-behind deliveries run without timers. A sweep that
   * fails is logged. None is made inside an attempt, which would wait for it while it holds a slot.
   */
  async sweepIfDue(now = Date.now()): Promise<void> {
    if (now - this.sweeps.lastAt < OUTBOX_SWEEP_INTERVAL_MS || runningAttempts.getStore()?.queued) return;
    await this.sweep(now).catch((error: unknown) => this.logger.warn('The outbox sweep failed', error));
  }

  /** Take the deliveries nobody holds: those whose lease expired, and this process's own that no timer runs. */
  async sweep(now = Date.now()): Promise<void> {
    this.sweeps.lastAt = now;
    if (!this.options.durable && this.usesTimers) return;
    const keys = await this.options.storage.keys(`${RECORD_PREFIX}*`);
    const batches: Promise<void>[] = [];
    const due: SlotRequest[] = [];
    // Two batches at once would overlap in the request that sweeps, where the runtime has no async context
    const startBatch = async (batch: SlotRequest[]) => {
      const attempts = this.startDue(batch);
      if (getAsyncContextMode() === 'native') batches.push(attempts);
      else await attempts;
    };
    let startBy = 0;
    try {
      for (const key of keys) {
        if (due.length >= MAX_DUE_COLLECTED || (due.length > 0 && Date.now() >= startBy)) {
          await startBatch(due.splice(0));
        }
        const id = key.slice(RECORD_PREFIX.length);
        if (this.timers.has(id) || this.inFlight.has(id)) continue;
        const claimed = await this.claim(id, now);
        if (!claimed) continue;
        if (claimed.nextAttemptAt <= now) {
          if (due.length === 0) startBy = Date.now() + MAX_COLLECTING_MS;
          due.push(this.slotRequestOf(claimed));
        } else if (this.usesTimers) {
          this.schedule(id, claimed.nextAttemptAt - now);
        }
      }
    } finally {
      // Also when the store failed on the way: what was taken so far is this process's to attempt
      await startBatch(due);
    }
    await Promise.all(batches);
  }

  /** Start due deliveries, each owner's high-priority ones first; waits for the attempts only where no timer runs. */
  private async startDue(due: SlotRequest[]): Promise<void> {
    if (this.usesTimers && this.stopped) return;
    // Another sweep may have started one of them since this one took it
    const ready = highPriorityFirst(due).filter(({ id }) => !this.timers.has(id) && !this.inFlight.has(id));
    const attempts = runEach(ready, (request) => this.run(request.id, request));
    if (!this.usesTimers) await attempts;
  }

  /** How many deliveries are stored, waiting for an attempt. */
  async depth(): Promise<number> {
    return this.options.storage.count(`${RECORD_PREFIX}*`);
  }

  /** Stop the timers, wait for the attempts in flight, and leave unfinished deliveries for the next process to take. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled([...this.inFlight.values()]);
    await this.releaseLeases().catch((error: unknown) =>
      this.logger.warn('The outbox leases were not released', error),
    );
  }

  /** Give up the leases this process holds, so another process takes its deliveries without waiting for them to expire. */
  private async releaseLeases(): Promise<void> {
    if (!this.options.durable) return;
    const keys = await this.options.storage.keys(`${RECORD_PREFIX}*`);
    for (const key of keys) {
      const stored = await this.read(key.slice(RECORD_PREFIX.length));
      if (stored?.record.leaseOwner !== this.ownerId) continue;
      await this.replace(stored, { ...stored.record, leaseUntil: 0 });
    }
  }

  /** Run a delivery after `delayMs`, on a timer that does not keep the process alive. */
  private schedule(id: string, delayMs: number): void {
    if (this.stopped || this.timers.has(id)) return;
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.run(id);
    }, delayMs);
    timer.unref?.();
    this.timers.set(id, timer);
  }

  /** Make one attempt of a delivery, within the concurrency limit; a failure of the outbox itself is logged. */
  private run(id: string, request?: SlotRequest): Promise<void> {
    const running = this.inFlight.get(id);
    if (running) return running;
    const attempt = this.attemptWithinLimit(id, request)
      .catch((error: unknown) => this.logger.warn(`Delivery ${id} could not be attempted`, error))
      .finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, attempt);
    return attempt;
  }

  /**
   * Take a slot or wait to be handed one, make the attempt, then hand the slot on. One owner's deliveries hold at most
   * `concurrencyPerSubscriber` slots, so a waiter of another owner is started before more of theirs. A request already
   * known is made at once, so several made in a row keep their order. Without timers, what an attempt queues is
   * attempted once its slot is free, so that none waits for a slot while it holds one.
   */
  private async attemptWithinLimit(id: string, known?: SlotRequest): Promise<void> {
    const stored = known ? undefined : await this.read(id);
    const request = known ?? (stored && this.slotRequestOf(stored.record));
    if (!request) return;
    const { owner, priority } = request;
    const attempts = this.attemptsOf(owner);
    if (this.hasSlotFor(attempts, priority)) {
      this.takeSlot(attempts, priority);
    } else {
      this.turns.push(owner);
      await new Promise<void>((start) => attempts.waiting[priority].push(start));
    }
    const running: RunningAttempt = { outbox: this, queued: this.usesTimers ? undefined : [] };
    try {
      await runningAttempts.run(running, () => this.attemptOnce(id));
    } finally {
      this.freeSlot(owner, priority);
      const { queued = [] } = running;
      running.queued = undefined;
      await runEach(queued, (start) => start());
    }
  }

  /** How many attempts wait in this process for a slot of the delivery's owner. */
  waitingCount(delivery: EventDeliveryRecord): number {
    const waiting = this.attemptsByOwner.get(this.slotRequestOf(delivery).owner)?.waiting;
    return waiting ? waiting.high.length + waiting.normal.length : 0;
  }

  /** The slot a delivery asks for. */
  private slotRequestOf({ id, principalKey, subscriptionId, priority }: EventDeliveryRecord): SlotRequest {
    const owner = principalKey ?? `subscription:${subscriptionId}`;
    return { id, owner, priority: priority === 'high' ? 'high' : 'normal' };
  }

  /** The attempts of an owner, none when it has no entry yet. */
  private attemptsOf(owner: string): OwnerAttempts {
    const known = this.attemptsByOwner.get(owner);
    if (known) return known;
    const none: OwnerAttempts = { active: { high: 0, normal: 0 }, waiting: { high: [], normal: [] }, highInARow: 0 };
    this.attemptsByOwner.set(owner, none);
    return none;
  }

  /** Whether an attempt fits: in `concurrency`, in its owner's share, and, a normal one, beside the slots reserved. */
  private hasSlotFor({ active }: OwnerAttempts, priority: EventPriority): boolean {
    const { settings } = this.options;
    const slotsOfOwner = deliverySlotsPerSubscriber(settings);
    if (this.activeAttempts >= settings.concurrency || active.high + active.normal >= slotsOfOwner) return false;
    return priority === 'high' || active.normal < slotsOfOwner - (settings.reservedForHighPriority ?? 0);
  }

  private takeSlot(attempts: OwnerAttempts, priority: EventPriority): void {
    this.activeAttempts += 1;
    attempts.active[priority] += 1;
  }

  /**
   * Free an owner's slot, then give the free slots to the owners with room, first come first served. A priority decides
   * only which of its owner's attempts a turn starts, so it takes no turn from another owner.
   */
  private freeSlot(owner: string, priority: EventPriority): void {
    this.activeAttempts -= 1;
    const { active, waiting } = this.attemptsOf(owner);
    active[priority] -= 1;
    if (active.high + active.normal + waiting.high.length + waiting.normal.length === 0) {
      this.attemptsByOwner.delete(owner);
    }
    for (let index = 0; index < this.turns.length; ) {
      if (this.activeAttempts >= this.options.settings.concurrency) return;
      if (this.startNextOf(this.attemptsOf(this.turns[index]))) this.turns.splice(index, 1);
      else index += 1;
    }
  }

  /** Start one waiting attempt of an owner, high priority first but not for ever; false when none fits. */
  private startNextOf(attempts: OwnerAttempts): boolean {
    const { waiting } = attempts;
    const canStart = (priority: EventPriority) => waiting[priority].length > 0 && this.hasSlotFor(attempts, priority);
    const normalIsDue = attempts.highInARow >= MAX_HIGH_PRIORITY_IN_A_ROW && canStart('normal');
    const next = !normalIsDue && canStart('high') ? 'high' : 'normal';
    if (!canStart(next)) return false;
    attempts.highInARow = next === 'high' && waiting.normal.length > 0 ? attempts.highInARow + 1 : 0;
    this.takeSlot(attempts, next);
    waiting[next].shift()?.();
    return true;
  }

  /** Renew the lease, attempt the delivery and act on its outcome. */
  private async attemptOnce(id: string): Promise<void> {
    // The next process on the store makes an attempt that has not begun
    if (this.usesTimers && this.stopped && this.options.durable) return;
    const stored = await this.read(id);
    if (!stored || stored.record.leaseOwner !== this.ownerId) return;
    const startedAt = Date.now();
    const held = await this.replace(stored, { ...stored.record, leaseUntil: this.leaseEnd(startedAt) });
    if (!held) return;

    const outcome = await this.outcomeOf(held.record);
    if (outcome.result === 'delivered' || outcome.result === 'dropped') {
      await this.options.storage.delete(RECORD_PREFIX + id);
      this.options.metrics.count(outcome.result, held.record.eventName);
      return;
    }
    await this.retryOrAbandon(held, outcome);
  }

  /**
   * The outcome of one attempt; one that throws counts as a failed one, so the delivery is not left behind. So does one
   * that the server's own code, such as a hook or `onUnsubscribe`, holds up beyond its lease. Without an async context
   * there is no such limit: what goes on after it would mix up the requests.
   */
  private async outcomeOf(record: EventDeliveryRecord): Promise<EventDeliveryOutcome | AttemptError> {
    let outcome: EventDeliveryOutcome | AttemptError = { result: 'error' };
    const attempt = async () => {
      outcome = await this.options.attempt(record);
    };
    try {
      if (getAsyncContextMode() !== 'native') await attempt();
      else if (await outlasts(attempt, record.leaseUntil - Date.now())) {
        this.logger.warn(
          `The attempt of delivery ${record.id} did not end within its lease and counts as a failed one`,
        );
      }
    } catch (error) {
      this.logger.warn(`The attempt of delivery ${record.id} threw`, error);
    }
    return outcome;
  }

  /** Keep a delivery for a later attempt, or give it up when its attempts or its retry window are used. */
  private async retryOrAbandon(held: StoredDelivery, outcome: UnfinishedOutcome): Promise<void> {
    const { settings, metrics, storage } = this.options;
    const { record } = held;
    const now = Date.now();
    const isWaiting = outcome.result === 'waiting';
    const attemptsMade = isWaiting ? record.attempt : record.attempt + 1;
    const windowIsOver = now - record.firstAttemptAt >= settings.retryWindowMs;
    if (attemptsMade >= settings.maxAttempts || windowIsOver) {
      await storage.delete(RECORD_PREFIX + record.id);
      metrics.count('abandoned', record.eventName);
      this.logger.warn(
        `Delivery ${record.id} of event "${record.eventName}" to subscription ${record.subscriptionId} is abandoned ` +
          `after ${attemptsMade} attempt(s): ${reasonOf(outcome)}`,
      );
      return;
    }

    const waitMs = isWaiting ? SUSPENDED_RECHECK_MS : this.backoffMs(attemptsMade);
    const nextAttemptAt = now + waitMs;
    // On an edge runtime no request waits for the next attempt, so the first one that finds it due makes it
    const leaseUntil = this.options.runningRequest ? nextAttemptAt : this.leaseEnd(nextAttemptAt);
    const next = { ...record, attempt: attemptsMade, nextAttemptAt, leaseUntil };
    if (!(await this.replace(held, next))) return;
    if (!isWaiting) metrics.count('retried', record.eventName);
    if (this.usesTimers) this.schedule(record.id, waitMs);
  }

  /** The wait before the next attempt: it doubles with each attempt up to the maximum, less a random part of half. */
  private backoffMs(attemptsMade: number): number {
    const { backoffMs, maxBackoffMs } = this.options.settings;
    const exponential = Math.min(maxBackoffMs, backoffMs * 2 ** (attemptsMade - 1));
    return Math.round(exponential * (0.5 + this.random() * 0.5));
  }

  /** When a lease taken for an attempt at `attemptAt` ends: after the attempt can no longer be running. */
  private leaseEnd(attemptAt: number): number {
    return attemptAt + this.options.settings.timeoutMs + LEASE_MARGIN_MS;
  }

  /** Take a delivery whose lease expired, or that this process already holds; undefined when another holds it. */
  private async claim(id: string, now: number): Promise<EventDeliveryRecord | undefined> {
    const stored = await this.read(id);
    if (!stored) return undefined;
    if (stored.record.leaseOwner === this.ownerId) return stored.record;
    if (stored.record.leaseUntil > now) return undefined;
    const claimed = { ...stored.record, leaseOwner: this.ownerId, leaseUntil: this.leaseEnd(now) };
    return (await this.replace(stored, claimed))?.record;
  }

  /** Replace a stored delivery only when it is still the one that was read. */
  private async replace(stored: StoredDelivery, next: EventDeliveryRecord): Promise<StoredDelivery | undefined> {
    const raw = await this.encode(next);
    const replaced = await this.options.storage.setIfEquals(RECORD_PREFIX + next.id, stored.raw, raw);
    return replaced ? { raw, record: next } : undefined;
  }

  /** The stored delivery with the exact value a compare-and-set needs; undefined when it is gone or unreadable. */
  private async read(id: string): Promise<StoredDelivery | undefined> {
    const raw = await this.options.storage.get(RECORD_PREFIX + id);
    if (raw === null) return undefined;
    const record = await this.decode(raw, id);
    return record ? { raw, record } : undefined;
  }

  /** The record as stored: encrypted when the outbox has a secret. */
  private async encode(record: EventDeliveryRecord): Promise<string> {
    const { secret } = this.options;
    if (secret === undefined) return JSON.stringify(record);
    return encryptAndSerialize(record, `events-outbox:${record.id}`, secret);
  }

  /** The record a stored value holds; undefined for one that cannot be read or belongs to another id. */
  private async decode(raw: string, id: string): Promise<EventDeliveryRecord | undefined> {
    const { secret } = this.options;
    try {
      const record =
        secret === undefined
          ? (JSON.parse(raw) as EventDeliveryRecord)
          : await deserializeAndDecrypt<EventDeliveryRecord>(raw, `events-outbox:${id}`, secret);
      return record?.id === id ? record : undefined;
    } catch {
      return undefined;
    }
  }

  /** Run a sweep nobody waits for; its failure is logged. */
  private sweepInBackground(): void {
    this.sweep().catch((error: unknown) => this.logger.warn('The outbox sweep failed', error));
  }
}
