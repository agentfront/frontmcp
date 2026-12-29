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
import { deliverySlotsOfFailing, deliverySlotsPerSubscriber } from '../../common/utils/event-delivery-slots.utils';
import { deliveryWaitMs } from '../../common/utils/event-delivery-waits.utils';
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
  /** The `createdAt` of the subscription it was queued for: one stored anew under the same id since does not get it. */
  subscriptionCreatedAt?: number;
  eventName: string;
  /** The body, serialized once: these exact bytes are signed and sent on every attempt. */
  body: string;
  /** The `webhook-id`, the same on every attempt. */
  webhookId: string;
  /** How many attempts were made. */
  attempt: number;
  nextAttemptAt: number;
  /** Where the retry window starts; moved on by a wait for its owner to be checked, and by a suspension. */
  firstAttemptAt: number;
  /** When the delivery began waiting for its owner to be checked; set only while it waits. */
  ownerWaitSince?: number;
  /** When its subscription was suspended; set only while the delivery is parked, held by no process until a refresh. */
  suspendedSince?: number;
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
  | 'kind'
  | 'subscriptionId'
  | 'subscriptionCreatedAt'
  | 'eventName'
  | 'body'
  | 'webhookId'
  | 'target'
  | 'principalKey'
  | 'priority'
>;

/** The subscription a delivery was queued for. By its id alone, one stored anew under the same id would be meant too. */
export type DeliverySubscription = Pick<EventDeliveryRecord, 'subscriptionId' | 'subscriptionCreatedAt'>;

export type EventDeliveryOutcome =
  | { result: 'delivered' }
  /** `replaced`: a newer subscription holds the id. */
  | { result: 'dropped'; reason: 'gone' | 'replaced' | 'refused' }
  /** `failures`: how many attempts of the subscription failed in a row, this one included; unset when not known. */
  | { result: 'failed'; category: EventDeliveryErrorCategory; failures?: number }
  /**
   * No answer to count: the subscription is suspended (since `suspendedSince`), its owner's WAG entry could not be
   * checked (`owner-unchecked`), or the stop of the process ended the attempt.
   */
  | { result: 'waiting'; reason?: 'owner-unchecked'; suspendedSince?: number };

export interface EventOutboxOptions {
  /** The storage of the subscription store: the outbox keeps its records under `outbox:`. */
  storage: NamespacedStorage;
  /** Encrypts each record, as the subscription store does. */
  secret?: string;
  /** Whether the storage outlives the process: only then can another process finish a delivery. */
  durable: boolean;
  settings: EventsConfig['webhook']['delivery'];
  /** Makes one attempt of a delivery; `signal` ends one to a failing callback when the process stops. */
  attempt: (delivery: EventDeliveryRecord, signal?: AbortSignal) => Promise<EventDeliveryOutcome>;
  /** Whether a subscription is still suspended: its deliveries wait until it is not. @default each sweep tries them */
  isSuspended?: (subscription: DeliverySubscription) => Promise<boolean>;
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
/** How often deliveries another process left behind, and parked ones that may go on, are looked for. */
export const OUTBOX_SWEEP_INTERVAL_MS = 30_000;
/** How long after an attempt could have ended its lease is still held. */
const LEASE_MARGIN_MS = 30_000;
/** How long a delivery whose owner could not be checked waits before it looks again. */
const OWNER_RECHECK_MS = 30_000;
/** How many high-priority attempts of one owner are started in a row while a normal one of theirs waits. */
const MAX_HIGH_PRIORITY_IN_A_ROW = 4;
/** How many due deliveries a sweep collects to put in order before it starts them, so a long list delays none for long. */
const MAX_DUE_COLLECTED = 200;
/** How long a sweep collects them at most, so a slow store delays none for long either. */
const MAX_COLLECTING_MS = 1_000;
/** How many records a sweep without timers reads at once: each may be a few hundred kilobytes. */
const READ_TOGETHER = 25;
/** How many records such a sweep reads in all: a request carries it, however long the backlog is. */
const MAX_READ = 200;
/** How long a sweep without timers starts retries, so that a request has little more to wait for than one attempt. */
const MAX_STARTING_MS = 1_000;
/** The same for the sweep of a clock's tick, which no request waits for, and how many retries it makes. */
const MAX_READ_IN_TICK = 5_000;
const MAX_STARTING_IN_TICK_MS = 45_000;
export const MAX_RETRIES_IN_TICK = 300;
/** How long a stop waits for the attempts to failing subscriptions that no other process can make again. */
const FAILING_STOP_GRACE_MS = 1_000;
/** How many failing subscriptions, and owners with retries, are remembered: one that ends is not taken out. */
const MAX_FAILING_KNOWN = 10_000;

/** How much one sweep without timers does. */
interface SweepShare {
  read: number;
  retries: number;
  retriesTogether: number;
  startingMs: number;
}

/** What the last sweep of the process left for the next one. */
interface SweepState {
  /** When it began; 0 when it left due deliveries, so the next request goes on with them. */
  lastAt: number;
  /** The parked deliveries it found, by id, so the next one does not read them again. */
  parked: Map<string, ParkedDelivery>;
  /** When a sweep without timers last made a retry of an owner, the longest ago first. */
  lastTurnOf: Map<string, number>;
}

interface StoredDelivery {
  raw: string;
  record: EventDeliveryRecord;
}

/** Who holds slots: an owner, or the failing subscriptions together. */
interface SlotHolder {
  active: Record<EventPriority, number>;
  /** How many high-priority attempts were started in a row while a normal one waited. */
  highInARow: number;
}

/** What decides when a delivery is attempted: whose slot it takes, and before which others of that owner. */
interface SlotRequest {
  id: string;
  /** Its subscription, as `subscriptionKeyOf` names it. */
  subscription: string;
  owner: string;
  priority: EventPriority;
}

/** A delivery that waits until its suspended subscription is refreshed. */
interface ParkedDelivery extends SlotRequest, DeliverySubscription {
  /** Its `firstAttemptAt`: they start again in the order they were queued. */
  queuedAt: number;
}

/** A delivery whose next attempt nobody waits for. */
interface DueDelivery extends SlotRequest {
  dueSince: number;
}

/** An attempt that waits for a slot. */
interface WaitingAttempt extends SlotRequest {
  /** Starts it, in a slot of this holder. */
  start: (holder: SlotHolder) => void;
}

/** What waits of a subscription, in the order it came. */
interface SubscriptionQueue {
  /** When an attempt first failed while some waited. Not since when they wait: others of their owner may hold the slots. */
  firstFailureAt?: number;
  attempts: WaitingAttempt[];
}

/** An owner, and all of its attempts that wait, also those of its failing subscriptions, in the order they came. */
interface SlotOwner extends SlotHolder {
  waiting: Record<EventPriority, WaitingAttempt[]>;
}

/** Names a subscription apart from an ended one that had its id. */
const subscriptionKeyOf = ({ subscriptionId, subscriptionCreatedAt = 0 }: DeliverySubscription): string =>
  `${subscriptionCreatedAt}:${subscriptionId}`;

const newHolder = (): SlotHolder => ({ active: { high: 0, normal: 0 }, highInARow: 0 });

/** An attempt that threw instead of answering with an outcome. */
interface AttemptError {
  result: 'error';
}

type UnfinishedOutcome = Extract<EventDeliveryOutcome, { result: 'failed' | 'waiting' }> | AttemptError;

/** Why a delivery was not completed, for the log line of an abandoned one. */
function reasonOf(outcome: UnfinishedOutcome): string {
  if (outcome.result === 'failed') return outcome.category;
  return outcome.result === 'waiting' ? 'the subscription is suspended' : 'the attempt could not be made';
}

/** The requests in the order given, but in the places of each owner its high-priority ones come first. */
function highPriorityFirst<Request extends SlotRequest>(due: Request[]): Request[] {
  const byOwner = new Map<string, Record<EventPriority, Request[]>>();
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

function shuffled<Item>(items: Item[], random: () => number): Item[] {
  const placed = items.map((item) => ({ item, place: random() }));
  return placed.sort((one, other) => one.place - other.place).map(({ item }) => item);
}

/** Up to `limit` of the requests: the first of each owner, then the second of each, and so on. */
function inTurnsOfOwners<Request extends SlotRequest>(requests: Request[], limit: number): Request[] {
  const turns: Request[][] = [];
  const turnOf = new Map<string, number>();
  for (const request of requests) {
    const turn = turnOf.get(request.owner) ?? 0;
    turnOf.set(request.owner, turn + 1);
    (turns[turn] ??= []).push(request);
  }
  return turns.flat().slice(0, limit);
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
  /** The attempts waiting for a slot, by turn: one that starts on the turn of another leaves its own to that one. */
  private readonly turns: WaitingAttempt[] = [];
  /** The same attempts by subscription, in the order they came. */
  private readonly waitingOf = new Map<string, SubscriptionQueue>();
  private activeAttempts = 0;
  /** The owners with an attempt that holds a slot or waits for one. */
  private readonly owners = new Map<string, SlotOwner>();
  /** The subscriptions whose callbacks keep failing, the one whose last attempt started longest ago first. */
  private readonly failing = new Set<string>();
  private readonly failingHolder = newHolder();
  /** Ends the attempts in the slots of the failing subscriptions when the process stops. */
  private readonly failingEnded = new AbortController();
  private readonly ofRequests = new WeakMap<object, EventOutbox>();
  private sweepTimer?: ReturnType<typeof setInterval>;
  private stopped = false;

  /** Takes the storage, the delivery settings and the function that makes one attempt. */
  constructor(
    private readonly options: EventOutboxOptions,
    private readonly sweeps: SweepState = { lastAt: 0, parked: new Map(), lastTurnOf: new Map() },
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
    const record = await this.store(delivery, this.leaseEnd(Date.now()));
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

  /** Store a delivery for the next sweep, whoever makes it. Gives its id. */
  async leaveToSweep(delivery: NewEventDelivery): Promise<string> {
    return (await this.store(delivery, 0)).id;
  }

  private async store(delivery: NewEventDelivery, leaseUntil: number): Promise<EventDeliveryRecord> {
    const now = Date.now();
    const record: EventDeliveryRecord = {
      ...delivery,
      id: `dlv_${randomUUID()}`,
      attempt: 0,
      nextAttemptAt: now,
      firstAttemptAt: now,
      leaseOwner: this.ownerId,
      leaseUntil,
    };
    await this.options.storage.set(RECORD_PREFIX + record.id, await this.encode(record));
    return record;
  }

  /** Whether a delivery is still stored: neither acknowledged, dropped nor abandoned yet. */
  async isPending(deliveryId: string): Promise<boolean> {
    return this.options.storage.exists(RECORD_PREFIX + deliveryId);
  }

  /** The sweep of a clock's tick. It leaves half of the slots to the server's other work in the same tick. */
  async sweepInTick(): Promise<void> {
    await this.sweep(Date.now(), {
      read: MAX_READ_IN_TICK,
      retries: MAX_RETRIES_IN_TICK,
      retriesTogether: Math.ceil(this.options.settings.concurrency / 2),
      startingMs: MAX_STARTING_IN_TICK_MS,
    });
  }

  /** Look for deliveries on a timer, where the process is long-lived. */
  start(): void {
    if (!this.usesTimers) return;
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

  /**
   * Take the deliveries nobody holds: those whose lease expired, this process's own that no timer runs, and last the
   * parked ones whose subscription is suspended no more. For the others only their subscription is read, once. Where no
   * timer runs, it does `share` of that: by default what a request can carry.
   */
  async sweep(now = Date.now(), share = this.shareOfRequest()): Promise<void> {
    this.sweeps.lastAt = now;
    const keys = await this.options.storage.keys(`${RECORD_PREFIX}*`);
    if (!this.usesTimers) return this.sweepSome(keys, now, share);
    const due: SlotRequest[] = [];
    let startBy = 0;
    const collect = (request: SlotRequest) => {
      if (due.length === 0) startBy = Date.now() + MAX_COLLECTING_MS;
      due.push(request);
    };
    const startWhenFull = async () => {
      if (due.length >= MAX_DUE_COLLECTED || (due.length > 0 && Date.now() >= startBy)) {
        await this.startDue(due.splice(0));
      }
    };
    const parked = new Map<string, ParkedDelivery>();
    try {
      for (const key of keys) {
        await startWhenFull();
        const id = key.slice(RECORD_PREFIX.length);
        if (this.timers.has(id) || this.inFlight.has(id)) continue;
        const known = this.sweeps.parked.get(id);
        if (known) {
          parked.set(id, known);
          continue;
        }
        const stored = await this.read(id);
        if (!stored) continue;
        if (stored.record.suspendedSince !== undefined) {
          parked.set(id, this.parkedDeliveryOf(stored.record));
          continue;
        }
        const claimed = await this.claim(stored, now);
        if (!claimed) continue;
        if (claimed.nextAttemptAt <= now) collect(this.slotRequestOf(claimed));
        else this.schedule(id, claimed.nextAttemptAt - now);
      }
      this.sweeps.parked = parked;
      for (const request of await this.suspendedNoMore([...parked.values()])) {
        await startWhenFull();
        parked.delete(request.id);
        const stored = await this.read(request.id);
        if (stored && (await this.takeParked(stored, now))) collect(request);
      }
    } finally {
      // Also when the store failed on the way: what was taken so far is this process's to attempt
      await this.startDue(due);
    }
  }

  /** A request makes no more retries than there are slots, a quarter of them at a time: the others are for what it publishes. */
  private shareOfRequest(): SweepShare {
    const { settings } = this.options;
    return {
      read: MAX_READ,
      retries: settings.concurrency,
      retriesTogether: deliverySlotsOfFailing(settings),
      startingMs: MAX_STARTING_MS,
    };
  }

  /**
   * A sweep where no timer runs. The owners take turns, each with the delivery due the longest: first those this isolate
   * knows no turn of, in a random order, as every request may reach a new one, then the one whose last turn was longest
   * ago. What is left goes with the next sweep.
   */
  private async sweepSome(keys: string[], now: number, share: SweepShare): Promise<void> {
    const { lastTurnOf } = this.sweeps;
    const due = [...(await this.readDue(keys, now, share.read)), ...(await this.askAboutParked(share.retries))];
    const turns = new Map(due.map(({ owner }) => [owner, lastTurnOf.get(owner) ?? this.random()]));
    const turnOf = ({ owner }: SlotRequest) => turns.get(owner) ?? 0;
    due.sort((one, other) => turnOf(one) - turnOf(other) || one.dueSince - other.dueSince);
    const chosen = inTurnsOfOwners(highPriorityFirst(due), share.retries);
    const startBy = Date.now() + share.startingMs;
    let started = 0;
    while (started < chosen.length && Date.now() < startBy) {
      const next = chosen.slice(started, started + share.retriesTogether);
      started += next.length;
      for (const { owner } of next) this.noteTurn(owner, now);
      const taken: SlotRequest[] = [];
      try {
        for (const stored of await this.readAll(next.map(({ id }) => id))) {
          const isParked = stored.record.suspendedSince !== undefined;
          const record = await (isParked ? this.takeParked(stored, now) : this.claim(stored, now));
          this.sweeps.parked.delete(stored.record.id);
          if (record) taken.push(this.slotRequestOf(record));
        }
      } finally {
        await this.startDue(taken);
      }
    }
    if (started < due.length) this.sweeps.lastAt = 0;
  }

  private noteTurn(owner: string, now: number): void {
    const { lastTurnOf } = this.sweeps;
    lastTurnOf.delete(owner);
    const [first] = lastTurnOf.keys();
    if (lastTurnOf.size >= MAX_FAILING_KNOWN) lastTurnOf.delete(first);
    lastTurnOf.set(owner, now);
  }

  /** The stored deliveries that are due and held by nobody else; the parked ones among the others are remembered. */
  private async readDue(keys: string[], now: number, atMost: number): Promise<DueDelivery[]> {
    const { parked } = this.sweeps;
    const stored = new Set(keys.map((key) => key.slice(RECORD_PREFIX.length)));
    for (const id of parked.keys()) if (!stored.has(id)) parked.delete(id);
    // In a random order, so that each sweep reads others of a long backlog, also one on a new isolate
    const unknown = shuffled(
      [...stored].filter((id) => !parked.has(id) && !this.inFlight.has(id)),
      this.random,
    );
    const unread = unknown.slice(0, atMost);
    if (unread.length < unknown.length) this.sweeps.lastAt = 0;
    const due: DueDelivery[] = [];
    for (let start = 0; start < unread.length; start += READ_TOGETHER) {
      for (const { record } of await this.readAll(unread.slice(start, start + READ_TOGETHER))) {
        const isFree = record.leaseOwner === this.ownerId || record.leaseUntil <= now;
        if (record.suspendedSince !== undefined) parked.set(record.id, this.parkedDeliveryOf(record));
        else if (isFree && record.nextAttemptAt <= now) {
          due.push({ ...this.slotRequestOf(record), dueSince: record.nextAttemptAt });
        }
      }
    }
    return due;
  }

  /**
   * The parked deliveries whose subscription is suspended no more, asked for `atMost` subscriptions: in turns of their
   * owners, those asked about longest ago first.
   */
  private async askAboutParked(atMost: number): Promise<DueDelivery[]> {
    const { parked } = this.sweeps;
    const oneOfEach = new Map([...parked.values()].map((delivery) => [delivery.subscription, delivery]));
    const chosen = inTurnsOfOwners([...oneOfEach.values()], atMost);
    const asked = new Set(chosen.map(({ subscription }) => subscription));
    const deliveries = [...parked.values()].filter(({ subscription }) => asked.has(subscription));
    const refreshed = new Set(await this.suspendedNoMore(deliveries));
    for (const delivery of deliveries) {
      if (refreshed.has(delivery)) continue;
      parked.delete(delivery.id);
      parked.set(delivery.id, delivery);
    }
    return [...refreshed].map((delivery) => ({ ...delivery, dueSince: delivery.queuedAt }));
  }

  /**
   * Those whose subscription is suspended no more, or gone, in the order they were queued. Those of one that cannot be
   * read wait for the next sweep, without holding up the others.
   */
  private async suspendedNoMore(parked: ParkedDelivery[]): Promise<ParkedDelivery[]> {
    const suspended = new Set<string>();
    for (const [subscription, one] of new Map(parked.map((delivery) => [delivery.subscription, delivery]))) {
      const isSuspended = await Promise.resolve(this.options.isSuspended?.(one)).catch((error: unknown) => {
        this.logger.warn(`Suspended subscription ${one.subscriptionId} could not be read; its deliveries wait`, error);
        return true;
      });
      if (isSuspended) suspended.add(subscription);
    }
    return parked
      .filter(({ subscription }) => !suspended.has(subscription))
      .sort((one, other) => one.queuedAt - other.queuedAt);
  }

  /** Start due deliveries, each owner's high-priority ones first; waits for the attempts only where no timer runs. */
  private async startDue(due: SlotRequest[]): Promise<void> {
    if (this.usesTimers && this.stopped) return;
    // Another sweep may have started one of them since this one took it
    const ready = highPriorityFirst(due).filter(({ id }) => !this.timers.has(id) && !this.inFlight.has(id));
    const attempts = runEach(ready, (request) => this.run(request.id, request));
    if (!this.usesTimers) await attempts;
  }

  /** How many deliveries of a subscription wait for a slot in this process. */
  waitingCount(subscription: DeliverySubscription): number {
    return this.waitingOf.get(subscriptionKeyOf(subscription))?.attempts.length ?? 0;
  }

  /** How long ago an attempt of a subscription first failed while others of it waited here; 0 when none did. */
  failingForMs(subscription: DeliverySubscription): number {
    const now = Date.now();
    return now - (this.waitingOf.get(subscriptionKeyOf(subscription))?.firstFailureAt ?? now);
  }

  /** A refresh ended the failures of a subscription: what waits of it takes its owner's slots again, not its turn. */
  noteRefresh(subscription: DeliverySubscription): void {
    if (!this.failing.delete(subscriptionKeyOf(subscription))) return;
    while (this.startNext()) continue;
  }

  /** How many deliveries are stored, waiting for an attempt. */
  async depth(): Promise<number> {
    return this.options.storage.count(`${RECORD_PREFIX}*`);
  }

  /**
   * Stop the timers, wait for the attempts in flight, and leave unfinished deliveries for the next process to take. The
   * attempts to failing subscriptions are ended, as a callback that hangs would hold the stop up for a timeout: at once
   * where the next process makes them again, else after `FAILING_STOP_GRACE_MS`. What waits for these is not attempted.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    const endFailing = () => this.failingEnded.abort();
    const grace = this.options.durable ? undefined : setTimeout(endFailing, FAILING_STOP_GRACE_MS);
    if (!grace) endFailing();
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled([...this.inFlight.values()]);
    clearTimeout(grace);
    await this.releaseLeases().catch((error: unknown) =>
      this.logger.warn('The outbox leases were not released', error),
    );
  }

  /** Give up the leases this process holds, so another process takes its deliveries without waiting for them to expire. */
  private async releaseLeases(): Promise<void> {
    if (!this.options.durable) return;
    const keys = await this.options.storage.keys(`${RECORD_PREFIX}*`);
    for (const key of keys) {
      const id = key.slice(RECORD_PREFIX.length);
      // The next process takes a parked one whoever has its lease, and there may be thousands
      if (this.sweeps.parked.has(id)) continue;
      const stored = await this.read(id);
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
   * `concurrencyPerSubscriber` slots, so a waiter of another owner is started before more of theirs; the deliveries of
   * all failing subscriptions hold no more than that together, nor more than a quarter of the slots. A request already
   * known is made at once, so several made in a row keep their order. Without timers, what an attempt queues is
   * attempted once its slot is free, so that none waits for a slot while it holds one.
   */
  private async attemptWithinLimit(id: string, known?: SlotRequest): Promise<void> {
    const request = known ?? (await this.readSlotRequest(id));
    if (!request) return;
    let holder = this.holderOf(request);
    if (this.hasSlotFor(holder, request.priority)) {
      this.takeSlot(holder, request);
    } else {
      holder = await new Promise<SlotHolder>((start) => this.wait({ ...request, start }));
    }
    const isFailing = holder === this.failingHolder;
    const running: RunningAttempt = { outbox: this, queued: this.usesTimers ? undefined : [] };
    const attempt = () => this.attemptInSlot(id, isFailing ? this.failingEnded.signal : undefined);
    try {
      // The queue of the failing is left to the next process, if there is one, as a stop cannot wait for it
      if (!this.stopped || !isFailing) await runningAttempts.run(running, attempt);
    } finally {
      this.freeSlot(holder, request);
      const { queued = [] } = running;
      running.queued = undefined;
      await runEach(queued, (start) => start());
    }
  }

  /** Make an attempt; on an edge runtime it holds its slot no longer than its lease, as another request may make it then. */
  private async attemptInSlot(id: string, signal?: AbortSignal): Promise<void> {
    if (!this.options.runningRequest) return this.attemptOnce(id, signal);
    if (await outlasts(() => this.attemptOnce(id, signal), this.options.settings.timeoutMs + LEASE_MARGIN_MS)) {
      this.logger.warn(`The attempt of delivery ${id} did not end within its lease; a later publish makes it again`);
    }
  }

  /** The slot a stored delivery asks for: read apart, so that its body is not held while it waits. */
  private async readSlotRequest(id: string): Promise<SlotRequest | undefined> {
    const stored = await this.read(id);
    return stored && this.slotRequestOf(stored.record);
  }

  /** The slot a delivery asks for. */
  private slotRequestOf(record: EventDeliveryRecord): SlotRequest {
    const { id, principalKey, subscriptionId } = record;
    const priority = record.priority === 'high' ? 'high' : 'normal';
    const owner = principalKey ?? `subscription:${subscriptionId}`;
    return { id, subscription: subscriptionKeyOf(record), owner, priority };
  }

  /**
   * Whose slot an attempt takes now: its owner's, or one of those the failing subscriptions share. They share none where
   * no process is long-lived: there a publish waits for its deliveries, so it would take longer the more of them fail.
   */
  private holderOf(request: SlotRequest): SlotHolder {
    return this.usesTimers && this.failing.has(request.subscription) ? this.failingHolder : this.ownerOf(request);
  }

  private ownerOf({ owner }: SlotRequest): SlotOwner {
    const known = this.owners.get(owner);
    if (known) return known;
    const added = { ...newHolder(), waiting: { high: [], normal: [] } };
    this.owners.set(owner, added);
    return added;
  }

  /** Whether an attempt fits: in `concurrency`, in its holder's share, and, a normal one, beside the slots reserved. */
  private hasSlotFor(holder: SlotHolder, priority: EventPriority): boolean {
    const { settings } = this.options;
    const { active } = holder;
    const isFailing = holder === this.failingHolder;
    const share = isFailing ? deliverySlotsOfFailing(settings) : deliverySlotsPerSubscriber(settings);
    if (this.activeAttempts >= settings.concurrency || active.high + active.normal >= share) return false;
    if (priority === 'high' || isFailing) return true;
    return active.normal < share - (settings.reservedForHighPriority ?? 0);
  }

  private takeSlot(holder: SlotHolder, { subscription, priority }: SlotRequest): void {
    this.activeAttempts += 1;
    holder.active[priority] += 1;
    // To the end of the turns
    if (this.failing.delete(subscription)) this.failing.add(subscription);
  }

  /** Free a slot, then start waiting attempts until none fits. */
  private freeSlot(holder: SlotHolder, request: SlotRequest): void {
    this.activeAttempts -= 1;
    holder.active[request.priority] -= 1;
    while (this.startNext()) continue;
    const { active, waiting } = this.ownerOf(request);
    if (active.high + active.normal + waiting.high.length + waiting.normal.length === 0) {
      this.owners.delete(request.owner);
    }
  }

  private wait(attempt: WaitingAttempt): void {
    this.turns.push(attempt);
    this.ownerOf(attempt).waiting[attempt.priority].push(attempt);
    const ofSubscription = this.waitingOf.get(attempt.subscription);
    if (ofSubscription) ofSubscription.attempts.push(attempt);
    else this.waitingOf.set(attempt.subscription, { attempts: [attempt] });
  }

  private waitNoMore(attempt: WaitingAttempt): void {
    const ofOwner = this.ownerOf(attempt).waiting[attempt.priority];
    ofOwner.splice(ofOwner.indexOf(attempt), 1);
    const ofSubscription = this.waitingOf.get(attempt.subscription)?.attempts ?? [];
    ofSubscription.splice(ofSubscription.indexOf(attempt), 1);
    if (ofSubscription.length === 0) this.waitingOf.delete(attempt.subscription);
  }

  /**
   * Start a waiting attempt: first come first served among the holders with room; false when none fits. A priority
   * decides only which of its owner's attempts a turn starts, so it takes no turn from another owner.
   */
  private startNext(): boolean {
    const withoutRoom = new Set<SlotHolder>();
    for (const [index, turn] of this.turns.entries()) {
      if (this.activeAttempts >= this.options.settings.concurrency) return false;
      const holder = this.holderOf(turn);
      if (withoutRoom.has(holder)) continue;
      const next = holder === this.failingHolder ? this.nextFailing() : this.nextOfOwner(this.ownerOf(turn));
      if (next) {
        this.turns[this.turns.indexOf(next)] = turn;
        this.turns.splice(index, 1);
        this.waitNoMore(next);
        this.takeSlot(holder, next);
        next.start(holder);
        return true;
      }
      withoutRoom.add(holder);
    }
    return false;
  }

  /** The next of an owner's waiting attempts, high priority first but not for ever; undefined when none fits. */
  private nextOfOwner(owner: SlotOwner): WaitingAttempt | undefined {
    const first = (priority: EventPriority) =>
      owner.waiting[priority].find((attempt) => this.holderOf(attempt) === owner);
    const high = this.hasSlotFor(owner, 'high') ? first('high') : undefined;
    const normal = this.hasSlotFor(owner, 'normal') ? first('normal') : undefined;
    const isHigh = high !== undefined && (owner.highInARow < MAX_HIGH_PRIORITY_IN_A_ROW || !normal);
    if (isHigh || normal) owner.highInARow = isHigh && first('normal') ? owner.highInARow + 1 : 0;
    return isHigh ? high : normal;
  }

  /** The next attempt of the failing subscription whose turn it is, high priority first; undefined when none fits. */
  private nextFailing(): WaitingAttempt | undefined {
    if (!this.hasSlotFor(this.failingHolder, 'normal')) return undefined;
    for (const subscription of this.failing) {
      const waiting = this.waitingOf.get(subscription)?.attempts;
      if (waiting) return waiting.find(({ priority }) => priority === 'high') ?? waiting[0];
    }
    return undefined;
  }

  /**
   * Keep which subscriptions fail: those with more failures in a row than an owner has slots, so that one bad moment for
   * all of its attempts in flight is not enough. A delivery that arrives ends it, and so does a refresh. One the
   * callback refuses for good ends it too, although the stored count goes on: a callback that answers holds no slot.
   * That count is the one every process adds to: one that has just started learns it with the first that fails there.
   */
  private noteOutcome(subscription: string, outcome: EventDeliveryOutcome | AttemptError): void {
    if (outcome.result === 'error' || (outcome.result === 'waiting' && outcome.reason)) return;
    if (outcome.result === 'failed' && outcome.failures === undefined) return;
    const failures = outcome.result === 'failed' ? (outcome.failures ?? 0) : 0;
    const queue = this.waitingOf.get(subscription);
    if (queue && failures > 0) queue.firstFailureAt ??= Date.now();
    if (failures <= deliverySlotsPerSubscriber(this.options.settings)) {
      // After a stop its queue stays unattempted, whichever of the attempts in flight ends first
      if (!this.stopped) this.failing.delete(subscription);
    } else if (!this.failing.has(subscription)) {
      const [first] = this.failing;
      if (this.failing.size >= MAX_FAILING_KNOWN) this.failing.delete(first);
      this.failing.add(subscription);
    }
  }

  /** Renew the lease, attempt the delivery and act on its outcome. */
  private async attemptOnce(id: string, signal?: AbortSignal): Promise<void> {
    const stored = await this.read(id);
    if (!stored || stored.record.leaseOwner !== this.ownerId) return;
    const startedAt = Date.now();
    const held = await this.replace(stored, { ...stored.record, leaseUntil: this.leaseEnd(startedAt) });
    if (!held) return;

    const outcome = await this.outcomeOf(held.record, signal);
    // Kept as it is, so the next process makes the attempt at once. Not when the owner could not be checked: that is
    // stored also on a stop, as the check the next process makes depends on it
    if (signal?.aborted && outcome.result === 'waiting' && !outcome.reason) return;
    this.noteOutcome(subscriptionKeyOf(held.record), outcome);
    if (outcome.result === 'delivered' || outcome.result === 'dropped') {
      await this.options.storage.delete(RECORD_PREFIX + id);
      this.options.metrics.count(outcome.result, held.record.eventName);
      return;
    }
    await this.retryOrAbandon(held, outcome, startedAt);
  }

  /**
   * The outcome of one attempt; one that throws counts as a failed one, so the delivery is not left behind. So does one
   * that the server's own code, such as a hook or `onUnsubscribe`, holds up beyond its lease. Without an async context
   * there is no such limit: what goes on after it would mix up the requests.
   */
  private async outcomeOf(
    record: EventDeliveryRecord,
    signal?: AbortSignal,
  ): Promise<EventDeliveryOutcome | AttemptError> {
    let outcome: EventDeliveryOutcome | AttemptError = { result: 'error' };
    const attempt = async () => {
      outcome = await this.options.attempt(record, signal);
    };
    try {
      if (this.options.runningRequest || getAsyncContextMode() !== 'native') await attempt();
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

  /**
   * Keep a delivery for a later attempt, or give it up when its attempts or its retry window are used. One whose owner
   * could not be checked is kept until the check is made, and one of a suspended subscription is parked until a
   * refresh; the time it waits does not count against its window.
   */
  private async retryOrAbandon(held: StoredDelivery, outcome: UnfinishedOutcome, startedAt: number): Promise<void> {
    const { settings, metrics, storage } = this.options;
    const { record } = held;
    const now = Date.now();
    const isWaiting = outcome.result === 'waiting';
    const waitsForOwner = isWaiting && outcome.reason === 'owner-unchecked';
    const attemptsMade = isWaiting ? record.attempt : record.attempt + 1;
    // An owner wait ends when this attempt's check was made: all of it, between sweeps too, is left off the window
    const ownerWaitMs = !waitsForOwner && record.ownerWaitSince !== undefined ? startedAt - record.ownerWaitSince : 0;
    const firstAttemptAt = record.firstAttemptAt + Math.max(0, ownerWaitMs);
    // The window stands still while the subscription is suspended, from the start of it
    const isSuspended = isWaiting && !waitsForOwner;
    const usedUntil = isSuspended ? Math.max(firstAttemptAt, outcome.suspendedSince ?? now) : now;
    const windowIsOver = !waitsForOwner && usedUntil - firstAttemptAt >= settings.retryWindowMs;
    if (attemptsMade >= settings.maxAttempts || windowIsOver) {
      await storage.delete(RECORD_PREFIX + record.id);
      metrics.count('abandoned', record.eventName);
      this.logger.warn(
        `Delivery ${record.id} of event "${record.eventName}" to subscription ${record.subscriptionId} is abandoned ` +
          `after ${attemptsMade} attempt(s): ${reasonOf(outcome)}`,
      );
      return;
    }

    if (isSuspended) {
      await this.replace(held, { ...record, firstAttemptAt, ownerWaitSince: undefined, suspendedSince: usedUntil });
      return;
    }

    // The last attempt is made when the window ends, not after it
    const windowLeftMs = firstAttemptAt + settings.retryWindowMs - now;
    const waitMs = isWaiting ? OWNER_RECHECK_MS : Math.min(this.backoffMs(attemptsMade), windowLeftMs);
    const nextAttemptAt = now + waitMs;
    const next = {
      ...record,
      attempt: attemptsMade,
      nextAttemptAt,
      firstAttemptAt,
      ownerWaitSince: waitsForOwner ? (record.ownerWaitSince ?? now) : undefined,
      // On an edge runtime no request waits for the next attempt, so the first one that finds it due makes it
      leaseUntil: this.options.runningRequest ? nextAttemptAt : this.leaseEnd(nextAttemptAt),
    };
    if (!(await this.replace(held, next))) return;
    if (!isWaiting) metrics.count('retried', record.eventName);
    if (this.usesTimers) this.schedule(record.id, waitMs);
  }

  /** The wait before the next attempt, less a random part of up to half. */
  private backoffMs(attemptsMade: number): number {
    return Math.round(deliveryWaitMs(this.options.settings, attemptsMade) * (0.5 + this.random() * 0.5));
  }

  /** When a lease taken for an attempt at `attemptAt` ends: after the attempt can no longer be running. */
  private leaseEnd(attemptAt: number): number {
    return attemptAt + this.options.settings.timeoutMs + LEASE_MARGIN_MS;
  }

  /** Take a delivery whose lease expired, or that this process already holds; undefined when another holds it. */
  private async claim(stored: StoredDelivery, now: number): Promise<EventDeliveryRecord | undefined> {
    if (stored.record.leaseOwner === this.ownerId) return stored.record;
    if (stored.record.leaseUntil > now) return undefined;
    const claimed = { ...stored.record, leaseOwner: this.ownerId, leaseUntil: this.leaseEnd(now) };
    return (await this.replace(stored, claimed))?.record;
  }

  /** What is remembered of a parked delivery. */
  private parkedDeliveryOf(record: EventDeliveryRecord): ParkedDelivery {
    const { subscriptionId, subscriptionCreatedAt, firstAttemptAt: queuedAt } = record;
    return { ...this.slotRequestOf(record), subscriptionId, subscriptionCreatedAt, queuedAt };
  }

  /** Take a parked delivery, the time it was parked left off its window; undefined when another took it. */
  private async takeParked(stored: StoredDelivery, now: number): Promise<EventDeliveryRecord | undefined> {
    const { suspendedSince, ...record } = stored.record;
    if (suspendedSince === undefined) return undefined;
    const firstAttemptAt = record.firstAttemptAt + Math.max(0, now - suspendedSince);
    const taken = { ...record, firstAttemptAt, leaseOwner: this.ownerId, leaseUntil: this.leaseEnd(now) };
    return (await this.replace(stored, taken))?.record;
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

  /** The stored deliveries of several ids, without those that are gone or unreadable. */
  private async readAll(ids: string[]): Promise<StoredDelivery[]> {
    const raws = await this.options.storage.mget(ids.map((id) => RECORD_PREFIX + id));
    const found: StoredDelivery[] = [];
    for (const [index, id] of ids.entries()) {
      const raw = raws[index];
      const record = raw === null ? undefined : await this.decode(raw, id);
      if (raw !== null && record) found.push({ raw, record });
    }
    return found;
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
