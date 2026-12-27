import { generateWebhookMessageId, sha256Hex } from '@frontmcp/utils';

import {
  type EventCheckItem,
  type EventCheckResult,
  type EventContext,
  type EventEntry,
  type FrontMcpLogger,
} from '../../common';
import { LeaseHolder, type LeaseStorage } from '../../duty/lease-holder';
import { outlasts } from '../../provider/provider.lifecycle';
import { type EventOutbox } from '../delivery/event-outbox';
import { EVENT_DIALECTS } from '../event-dialect';
import { newEventId } from '../event-publisher';
import { type EventReauthorization } from '../event-reauthorization';
import { subscriptionForCheck } from '../event-subscription-info';
import {
  type EventReplayState,
  type EventSubscriptionRecord,
  type EventSubscriptionStore,
} from '../subscription/event-subscription.store';
import { subscriptionRefOf } from '../subscription/event-subscriptions';

export interface EventReplaysOptions {
  store: Pick<EventSubscriptionStore, 'listByEvent' | 'update'>;
  outbox: Pick<EventOutbox, 'enqueue' | 'isPending'>;
  /** Holds the lease of each event's loop: the storage of the subscription store. */
  storage: LeaseStorage;
  /** How often `check()` is called when it names no interval of its own: `events.poll.nextPollMs`. */
  intervalMs: number;
  /** How many events one `check()` is asked for: `events.poll.maxEvents`. */
  maxEvents: number;
  /** The largest body of one delivery, in bytes. */
  maxBodyBytes: number;
  /** How long a check of a subscription's owner holds: `events.subscriptions.reauthorizeEveryMs`. */
  reauthorizeEveryMs: number;
  /** Check a subscription's owner again: the event's `authorities`, then its `authorize()`. */
  reauthorize: (event: EventEntry, record: EventSubscriptionRecord) => Promise<EventReauthorization>;
  /** Check the WAG entry of a subscription's owner before each upstream read; a non-WAG owner is granted. */
  checkOwner: (record: EventSubscriptionRecord) => Promise<EventReauthorization>;
  /** End a subscription whose owner was refused for `reason`, as a publish does. */
  terminate: (record: EventSubscriptionRecord, reason: string) => Promise<void>;
  /** Whether a subscription was stored before owner keys had the tenant (`auth.tenant`): it is ended, not read for. */
  storedWithoutTenant?: (record: EventSubscriptionRecord) => boolean | Promise<boolean>;
  logger: FrontMcpLogger;
}

/** What one `check()` did to a subscription. */
export interface EventReplayStep {
  replay: EventReplayState;
  /** Whether events were skipped: the upstream cut the cursor, or `maxAgeMs` left some out. */
  truncated: boolean;
  hasMore: boolean;
  nextPollMs?: number;
  /** Why queuing stopped part-way; `replay` then keeps what was queued. */
  failure?: unknown;
}

/** How long one process holds the loop of an event before another may take it over. */
export const REPLAY_LEASE_MS = 30_000;
/** How long `stop()` waits for the read in flight of a loop: the default `lifecycle.shutdownHookTimeoutMs`. */
export const REPLAY_STOP_GRACE_MS = 3_000;
/** Batches with unfinished deliveries after which `check()` waits for the callback to catch up. */
export const MAX_PENDING_BATCHES = 50;
/** How many times in a row one subscription is read while `check()` answers `hasMore`. */
const MAX_ROUNDS_PER_TICK = 10;
const encoder = new TextEncoder();

/** Whether a stored replay state is still where a turn began reading: no other holder moved it on meanwhile. */
function isSameReadPosition(current: EventReplayState | undefined, expected: EventReplayState): boolean {
  return current?.cursor === expected.cursor && current.queuedAtCursor === expected.queuedAtCursor;
}

/** Whether two replay states stand at the same position: the same cursor, and the same batches waiting. */
function isSamePosition(current: EventReplayState | undefined, expected: EventReplayState): boolean {
  if (!current || current.cursor !== expected.cursor || current.pending.length !== expected.pending.length)
    return false;
  return current.pending.every((batch, index) => batch.cursor === expected.pending[index].cursor);
}

/**
 * Webhook delivery for events with `check()`: one loop per event, held by one process through a lease, reads the
 * upstream for each webhook subscription and queues what it finds as deliveries. It keeps, per subscription, the
 * position it read to and the watermark a client may persist.
 */
export class EventReplays {
  private readonly holders = new Map<string, LeaseHolder>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly ticks = new Map<string, Promise<void>>();
  private readonly nextCheckAt = new Map<string, number>();
  private readonly logger: FrontMcpLogger;

  /** Keep the options and name the logger. */
  constructor(private readonly options: EventReplaysOptions) {
    this.logger = options.logger.child('EventReplays');
  }

  /** Whether an event reads an upstream that can replay: it defines `check()`. */
  isReplayable(event: EventEntry): boolean {
    return typeof event.create({}).check === 'function';
  }

  /** Contend for the loop of each of these events; the process that holds an event's lease runs its loop. */
  async start(events: readonly EventEntry[]): Promise<void> {
    for (const event of events) {
      const holder = new LeaseHolder({
        label: `Webhook delivery of event "${event.name}"`,
        key: `replay-lease:${sha256Hex(event.name).slice(0, 32)}`,
        leaseMs: REPLAY_LEASE_MS,
        storage: this.options.storage,
        logger: this.logger,
        onAcquired: () => this.schedule(event, 0),
        onLost: () => this.unschedule(event.name),
      });
      this.holders.set(event.name, holder);
      await holder.start();
    }
  }

  /**
   * Stop every loop, wait for the reads in flight, and release the leases for another process to take. The lease of a
   * loop whose read did not end within `REPLAY_STOP_GRACE_MS` is left to expire instead.
   */
  async stop(): Promise<void> {
    const stopping = [...this.holders].map(([eventName, holder]) => {
      this.unschedule(eventName);
      return holder.stop(() => this.turnEnded(eventName));
    });
    await Promise.all(stopping);
    this.holders.clear();
  }

  /** Read a new subscription's upstream from its request's cursor (`null`: now), unless its owner can't be checked. */
  async begin(
    event: EventEntry,
    record: EventSubscriptionRecord,
    cursor: string | null,
    maxAgeMs: number | undefined,
  ): Promise<EventReplayStep & { replaced: boolean }> {
    const start: EventReplayState = { cursor, watermark: cursor, pending: [] };
    const deferred = cursor !== null && maxAgeMs !== undefined ? { ...start, notBefore: Date.now() - maxAgeMs } : start;
    const allowed = await this.ownerAllows(record);
    const step = allowed
      ? await this.advance(event, record, start, maxAgeMs)
      : { replay: deferred, truncated: false, hasMore: false };
    const replay = step.truncated ? { ...step.replay, firstReadTruncated: true } : step.replay;
    // Stored on this subscription only: one that replaced it under the same id meanwhile has a position of its own
    const stored = await this.options.store.update(record.id, { replay }, record);
    if (step.failure) throw step.failure;
    // Nothing stored: another subscribe replaced it, unless a refused owner ended it here
    return { ...step, replay, replaced: stored === undefined && allowed };
  }

  /**
   * The state a refresh answers with: the watermark as deliveries stand now, and a gap not yet told. It is stored only
   * while the loop has not moved the subscription on meanwhile: the loop's newer position wins.
   */
  async refresh(record: EventSubscriptionRecord, replay: EventReplayState): Promise<EventReplayStep> {
    const { truncated, ...settled } = await this.settled(replay);
    await this.options.store.update(
      record.id,
      (current) => (isSamePosition(current.replay, replay) ? { replay: settled } : {}),
      record,
    );
    return { replay: settled, truncated: truncated === true, hasMore: false };
  }

  /** Run the loop of an event after `delayMs`, on a timer that does not keep the process alive; one turn at a time. */
  private schedule(event: EventEntry, delayMs: number): void {
    if (this.timers.has(event.name) || this.ticks.has(event.name)) return;
    const timer = setTimeout(() => {
      this.timers.delete(event.name);
      const tick = this.tick(event)
        .catch((error: unknown) => this.logger.warn(`The webhook loop of event "${event.name}" failed`, error))
        .finally(() => {
          this.ticks.delete(event.name);
          if (this.isRunning(event.name)) this.schedule(event, this.options.intervalMs);
        });
      this.ticks.set(event.name, tick);
    }, delayMs);
    timer.unref?.();
    this.timers.set(event.name, timer);
  }

  /** Whether the turn in flight of an event's loop, if any, ended within `REPLAY_STOP_GRACE_MS`; logged when not. */
  private async turnEnded(eventName: string): Promise<boolean> {
    const turn = this.ticks.get(eventName);
    if (!(await outlasts(() => turn, REPLAY_STOP_GRACE_MS))) return true;
    this.logger.warn(
      `The webhook loop of event "${eventName}" did not end within ${REPLAY_STOP_GRACE_MS} ms; its lease expires by itself`,
    );
    return false;
  }

  /** Whether this process still runs the loop of an event: it holds the lease, and is not stopping. */
  private isRunning(eventName: string): boolean {
    const holder = this.holders.get(eventName);
    return holder !== undefined && holder.holding && !holder.stopping;
  }

  /** Stop the timer of an event's loop. */
  private unschedule(eventName: string): void {
    const timer = this.timers.get(eventName);
    if (timer) clearTimeout(timer);
    this.timers.delete(eventName);
  }

  /**
   * One turn of an event's loop: read the upstream for each of its webhook subscriptions that is due, while this
   * process still runs the loop. A subscription that fails is logged and the turn goes on with the next one.
   */
  private async tick(event: EventEntry): Promise<void> {
    const subscriptions = await this.options.store.listByEvent(event.name);
    for (const record of subscriptions) {
      if (!this.isRunning(event.name)) return;
      if (!record.active || !record.replay) continue;
      // Before anything is asked about the owner: that can wait for the host, and the next subscriptions with it
      if ((this.nextCheckAt.get(record.id) ?? 0) > Date.now()) continue;
      try {
        if (await this.options.storedWithoutTenant?.(record)) {
          await this.options.terminate(record, 'stored without tenant');
          continue;
        }
        if (await this.isStillAuthorized(event, record)) await this.readFor(event, record, record.replay);
      } catch (error) {
        this.logger.warn(`The webhook loop of event "${event.name}" failed for subscription ${record.id}`, error);
      }
    }
  }

  /**
   * Whether the owner of a subscription may still be read for: checked again once `reauthorizeEveryMs` passed. A
   * refusal ends the subscription; a check that could not be made skips it this turn, its cursor where it was.
   */
  private async isStillAuthorized(event: EventEntry, record: EventSubscriptionRecord): Promise<boolean> {
    const now = Date.now();
    if (now - record.lastAuthorizedAt <= this.options.reauthorizeEveryMs) return true;
    const allowed = await this.allows(record, this.options.reauthorize(event, record));
    if (allowed) await this.options.store.update(record.id, { lastAuthorizedAt: now });
    return allowed;
  }

  /** Whether a WAG principal's entry lets the upstream be read for its subscription now: asked before every read. */
  private ownerAllows(record: EventSubscriptionRecord): Promise<boolean> {
    return this.allows(record, this.options.checkOwner(record));
  }

  /** Whether a check granted: a refusal ends the subscription, a check that could not be made is logged. */
  private async allows(record: EventSubscriptionRecord, checking: Promise<EventReauthorization>): Promise<boolean> {
    const check = await checking.catch((error: unknown): EventReauthorization => ({ outcome: 'failed', error }));
    if (check.outcome === 'granted') return true;
    if (check.outcome === 'failed') {
      this.logger.warn(`The access of subscription ${record.id} could not be checked`, check.error);
      return false;
    }
    this.nextCheckAt.delete(record.id);
    await this.options.terminate(record, check.reason);
    return false;
  }

  /**
   * Read the upstream for one subscription until it has no more, its owner's WAG entry checked before each read, report
   * a gap, and store where it stands, also what was queued before a failure, so the next turn does not queue it again.
   */
  private async readFor(event: EventEntry, record: EventSubscriptionRecord, from: EventReplayState): Promise<void> {
    let replay = from;
    try {
      for (let round = 0; round < MAX_ROUNDS_PER_TICK && this.isRunning(event.name); round++) {
        if (!(await this.ownerAllows(record))) break;
        const step = await this.advance(event, record, replay, undefined);
        replay = step.truncated ? { ...step.replay, truncated: true } : step.replay;
        if (step.failure) throw step.failure;
        if (step.truncated) replay = await this.reportGap(event, record, replay);
        this.nextCheckAt.set(record.id, Date.now() + (step.nextPollMs ?? this.options.intervalMs));
        if (!step.hasMore) break;
      }
    } finally {
      if (replay !== from) await this.storeReplay(event.name, record, from, replay);
    }
  }

  /**
   * Store where a subscription stands, only while this process holds the lease of the event's loop (renewed now, so
   * no other process can take it before the write), while no other holder moved the subscription on since this
   * turn read it, and while it is the subscription this turn read for, not one stored anew under its id.
   */
  private async storeReplay(
    eventName: string,
    record: EventSubscriptionRecord,
    from: EventReplayState,
    replay: EventReplayState,
  ): Promise<void> {
    const holder = this.holders.get(eventName);
    if (!holder?.holding || !(await holder.renew())) return;
    await this.options.store.update(record.id, (current) =>
      current.createdAt === record.createdAt && isSameReadPosition(current.replay, from) ? { replay } : {},
    );
  }

  /** Tell a gap found between refreshes: an envelope for a dialect that has one, else at the next refresh. */
  private async reportGap(
    event: EventEntry,
    record: EventSubscriptionRecord,
    replay: EventReplayState,
  ): Promise<EventReplayState> {
    if (!EVENT_DIALECTS[record.dialect].sendsControlEnvelopes) return { ...replay, truncated: true };
    await this.options.outbox.enqueue({
      kind: 'gap',
      subscriptionId: record.id,
      subscriptionCreatedAt: record.createdAt,
      principalKey: record.principalKey,
      eventName: record.eventName,
      body: JSON.stringify({ type: 'gap', cursor: replay.watermark }),
      webhookId: generateWebhookMessageId('gap'),
      priority: event.metadata.priority,
    });
    const { truncated: _told, ...told } = replay;
    return told;
  }

  /** Call `check()` once from the subscription's position and queue what it returned as deliveries. */
  private async advance(
    event: EventEntry,
    record: EventSubscriptionRecord,
    replay: EventReplayState,
    maxAgeMs: number | undefined,
  ): Promise<EventReplayStep> {
    const settled = await this.settled(replay);
    if (settled.pending.length >= MAX_PENDING_BATCHES) return { replay: settled, truncated: false, hasMore: false };

    const now = Date.now();
    const floor = settled.cursor !== null && maxAgeMs !== undefined ? now - maxAgeMs : settled.notBefore;
    const checked = await this.check(event, record, settled.cursor, floor === undefined ? undefined : now - floor);
    if (!checked) return { replay: settled, truncated: false, hasMore: false };

    const alreadyQueued = settled.queuedAtCursor ?? 0;
    const deliveryIds: string[] = [];
    let skippedOldEvents = false;
    for (const [index, item] of checked.events.entries()) {
      if (index < alreadyQueued) continue;
      const timestamp = item.timestamp ?? new Date().toISOString();
      if (floor !== undefined && Date.parse(timestamp) < floor) {
        skippedOldEvents = true;
        continue;
      }
      try {
        const deliveryId = await this.enqueue(event, record, item, timestamp, settled.watermark);
        if (deliveryId) deliveryIds.push(deliveryId);
      } catch (failure) {
        return { replay: this.partlyQueued(settled, index, deliveryIds), truncated: false, hasMore: false, failure };
      }
    }
    const { queuedAtCursor: _queued, notBefore: _floor, ...read } = settled;
    const batches = [...read.pending, { cursor: checked.cursor, deliveryIds }];
    return {
      replay: await this.settled({ ...read, cursor: checked.cursor, pending: batches }),
      truncated: checked.truncated === true || skippedOldEvents,
      hasMore: checked.hasMore === true,
      nextPollMs: checked.nextPollMs,
    };
  }

  /**
   * Where a subscription stands when queuing failed at item `index` of a `check()`: still at its cursor, with what it
   * queued kept as a batch and counted, so reading from the same cursor again skips it.
   */
  private partlyQueued(settled: EventReplayState, index: number, deliveryIds: string[]): EventReplayState {
    const pending =
      deliveryIds.length > 0 ? [...settled.pending, { cursor: settled.cursor, deliveryIds }] : settled.pending;
    return { ...settled, pending, queuedAtCursor: index };
  }

  /** The answer of the event's `check()`; undefined, and logged, when it throws: the loop asks again later. */
  private async check(
    event: EventEntry,
    record: EventSubscriptionRecord,
    cursor: string | null,
    maxAgeMs: number | undefined,
  ): Promise<EventCheckResult<Record<string, unknown>> | undefined> {
    const context = event.create({});
    const check = context.check as NonNullable<EventContext['check']>;
    const limits = { maxEvents: this.options.maxEvents, ...(maxAgeMs !== undefined && { maxAgeMs }) };
    try {
      const subscription = subscriptionForCheck(subscriptionRefOf(record));
      return await check.call(context, record.arguments, cursor, limits, subscription);
    } catch (error) {
      this.logger.warn(`check() of event "${event.name}" failed for subscription ${record.id}`, error);
      return undefined;
    }
  }

  /** Queue one item of a `check()` as a delivery whose body carries the watermark; undefined when it cannot be sent. */
  private async enqueue(
    event: EventEntry,
    record: EventSubscriptionRecord,
    item: EventCheckItem<Record<string, unknown>>,
    timestamp: string,
    watermark: string | null,
  ): Promise<string | undefined> {
    let data: Record<string, unknown>;
    try {
      data = event.parsePayload(item.data);
    } catch (error) {
      this.logger.warn(`check() of event "${event.name}" returned data that is not its payload`, error);
      return undefined;
    }
    const eventId = item.eventId ?? newEventId();
    const body = JSON.stringify({ eventId, name: event.name, timestamp, data, cursor: watermark });
    const bytes = encoder.encode(body).byteLength;
    if (bytes > this.options.maxBodyBytes) {
      this.logger.warn(
        `Event "${event.name}" is ${bytes} bytes for subscription ${record.id}, over the ` +
          `${this.options.maxBodyBytes} byte limit; it is not delivered`,
      );
      return undefined;
    }
    const usesEventId = EVENT_DIALECTS[record.dialect].webhookId === 'eventId';
    return this.options.outbox.enqueue({
      kind: 'event',
      subscriptionId: record.id,
      subscriptionCreatedAt: record.createdAt,
      principalKey: record.principalKey,
      eventName: event.name,
      body,
      webhookId: usesEventId ? eventId : generateWebhookMessageId(),
      priority: event.metadata.priority,
    });
  }

  /**
   * Move the watermark past each leading batch whose deliveries are all acknowledged, dropped or abandoned. One behind
   * an unfinished batch is settled into that: a single delivery that is tried again does not stop the reading.
   */
  private async settled(replay: EventReplayState): Promise<EventReplayState> {
    const pending: EventReplayState['pending'] = [];
    let { watermark } = replay;
    for (const batch of replay.pending) {
      const stillPending = await Promise.all(batch.deliveryIds.map((id) => this.options.outbox.isPending(id)));
      const unfinished = pending.at(-1);
      if (stillPending.some(Boolean)) pending.push(batch);
      else if (unfinished) pending[pending.length - 1] = { ...unfinished, cursor: batch.cursor };
      else watermark = batch.cursor;
    }
    return { ...replay, watermark, pending };
  }
}
