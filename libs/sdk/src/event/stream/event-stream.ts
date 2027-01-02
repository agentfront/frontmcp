import {
  EventOccurrenceSchema,
  EVENTS_NOTIFICATIONS,
  MCP_20260728_META,
  type EventError,
  type EventOccurrence,
} from '@frontmcp/protocol';
import { runOutsideRequest, type RequestEntry } from '@frontmcp/utils';

import {
  type EventCheckResult,
  type EventContext,
  type EventEntry,
  type EventSubscriptionRef,
  type FrontMcpLogger,
} from '../../common';
import {
  DEFAULT_MAX_UNSENT_BYTES,
  DEFAULT_STALL_TIMEOUT_MS,
  UnsentShare,
  type StreamLimits,
} from '../../transport/stream-limits';
import { type EventReader } from '../event-gates';
import { newEventId } from '../event-publisher';
import { type EventReauthorization } from '../event-reauthorization';
import { subscriptionForCheck } from '../event-subscription-info';
import { isInAudience } from '../flows/event-publish.flow';
import { type BufferedEvent, type EventBuffer } from '../poll/event-buffer';
import { jsonBytesOf } from '../subscription/event-subscription-size';

/** A notification of one stream, as it is sent to the client. */
export interface EventStreamNotification {
  method: string;
  params: Record<string, unknown>;
}

export interface EventStreamOptions {
  /** The JSON-RPC id of the `events/stream` request: every notification carries it. */
  requestId: string | number;
  event: EventEntry;
  context: EventContext;
  reader: EventReader;
  subscription: EventSubscriptionRef;
  arguments: Record<string, unknown>;
  /** The cursor of the request; `null` or none starts from now. */
  cursor: string | null | undefined;
  maxAgeMs: number | undefined;
  /** The published occurrences a cursor replays from; none for an event with `check()`. */
  buffer: EventBuffer | undefined;
  /** The heartbeat interval granted to the client. */
  heartbeatMs: number;
  /** What the stream keeps for a client that does not read it (`transport.sse`). */
  limits?: Partial<StreamLimits>;
  /** How often `check()` is called when it names no interval of its own. */
  checkIntervalMs: number;
  /** How many events one `check()` is asked for. */
  checkMaxEvents: number;
  /** How often the reader's access is checked again. */
  reauthorizeEveryMs: number;
  /** Check the reader again: its event's `authorities`, then its `authorize()`. */
  reauthorize: () => Promise<EventReauthorization>;
  /** Check the assertion grant entry of the reader's token before each delivery; unset for a token of another grant. */
  checkOwner?: () => Promise<EventReauthorization>;
  /** When the reader's credentials expire, in epoch milliseconds: the stream ends then, for the client to open again. */
  expiresAt?: number;
  /** The error a stream whose reader was refused ends with, for the refusal's reason. */
  refusalError: (reason: string) => EventError;
  /** Ends the stream when the client cancels the request or disconnects. */
  signal: AbortSignal | undefined;
  /** The reader's request, for the work after the stream opened. @default where a publish or a timer starts the work */
  inRequest?: RequestEntry;
  logger: FrontMcpLogger;
}

/** What one `check()` gave a stream. */
interface CheckedEvents extends Omit<EventCheckResult<Record<string, unknown>>, 'events'> {
  /** The events to deliver, each with the cursor after it where `check()` gave one. */
  occurrences: Array<{ occurrence: EventOccurrence; cursor?: string }>;
  /** `check()` threw. */
  failed?: boolean;
}

/** The longest delay a timer keeps. */
const MAX_TIMER_MS = 2_147_483_647;

/** Notifications waiting for a slow client, and events of other places for their turn; past it the stream reports a gap. */
export const MAX_QUEUED_NOTIFICATIONS = 1000;
/** `check()` is not called while this many wait, or half of `maxUnsentBytes`: its upstream keeps the rest until then. */
const CHECK_BELOW_QUEUED = MAX_QUEUED_NOTIFICATIONS / 2;

/**
 * One open `events/stream` request: `active` first, then an `event` for each occurrence its reader may receive, a
 * `heartbeat` while it is quiet, and `terminated` when the server ends it. It is consumed as an async iterable.
 */
export class EventStream implements AsyncIterable<EventStreamNotification> {
  private readonly queue: EventStreamNotification[] = [];
  /** The size of each queued notification, counted only for one that waits behind another. */
  private readonly queuedBytes = new WeakMap<EventStreamNotification, number>();
  /** The events of answers of `check()`: one is asked for only once it has room, so they have no limit of their own. */
  private readonly answered = new WeakSet<EventStreamNotification>();
  /** The bytes that wait, counted with what every other stream keeps: this one goes on behind a gap when it has to let go. */
  private readonly share: UnsentShare;
  private readonly closeListeners: Array<() => void> = [];
  private wake?: () => void;
  private closed = false;
  /** The position after the last event queued or left out: what is queued next must not be behind it. */
  private cursor: string | null;
  /** The cursor of the last notification that left the queue. */
  private sentCursor: string | null;
  /** `maxAgeMs`, until the replay from the request's cursor is read. */
  private replayMaxAgeMs: number | undefined;
  /** The moment that replay goes back to, the same for each of its pages. */
  private replayOldest: number | undefined;
  private lastAuthorizedAt = Date.now();
  /** The last check of the reader's access could not be made: nothing is delivered or dequeued until one is. */
  private accessUnchecked = false;
  /** Published events were held back while the access or the reader's entry was unchecked. */
  private withheld = false;
  /** The last check of the reader's WAG entry could not be made: the queue is held until one grants. */
  private ownerUnknown = false;
  /** That check may take seconds again: the heartbeat makes the next one, not a delivery a publish waits for. */
  private ownerCheckIsSlow = false;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private checkTimer?: ReturnType<typeof setTimeout>;
  private expiryTimer?: ReturnType<typeof setTimeout>;
  /** A `check()` was due while the queue was too long: it runs once the client has read. */
  private isCheckHeld = false;
  /** The bytes of the largest answer of `check()` so far: the next one is asked for once as much has room. */
  private largestAnswerBytes = 0;
  /** Since when the reader waits for an event that is held back. */
  private heldSince?: number;
  /** Offers are delivered one after the other, in the order they came; behind the replay while the stream opens. */
  private delivering: Promise<void>;
  private releaseDelivery: () => void = () => undefined;
  /** How many events of other places wait for their turn. */
  private waitingFromElsewhere = 0;
  /** Too many of them waited: more pass by until the client is told of the gap, or another event waits behind it. */
  private isPassedBy = false;
  /** The buffer sequence of the last occurrence taken: one replayed and offered live too is delivered once. */
  private lastSequence = 0;

  /** Takes the request's options, holds delivery behind a buffer replay, and closes when `signal` aborts. */
  constructor(private readonly options: EventStreamOptions) {
    this.share = new UnsentShare(
      options.limits?.maxUnsentBytesTotal ?? Infinity,
      () => this.leaveGap(),
      () => this.isHeldFromReader,
    );
    this.cursor = options.cursor ?? null;
    this.sentCursor = this.cursor;
    this.replayMaxAgeMs = this.cursor === null ? undefined : options.maxAgeMs;
    this.delivering = options.buffer
      ? new Promise<void>((resolve) => (this.releaseDelivery = resolve))
      : Promise.resolve();
    if (options.signal?.aborted) this.close();
    else options.signal?.addEventListener('abort', () => this.close(), { once: true });
    if (options.expiresAt !== undefined && !this.closed) this.endAt(options.expiresAt);
  }

  /** The subscription this stream stands for. */
  get subscription(): EventSubscriptionRef {
    return this.options.subscription;
  }

  /** The name of the event the stream carries. */
  get eventName(): string {
    return this.options.event.name;
  }

  /** The stream's arguments, as the event's input schema parsed them. */
  get arguments(): Record<string, unknown> {
    return this.options.arguments;
  }

  /** The owner's key; undefined for an anonymous reader. */
  get principalKey(): string | undefined {
    return this.options.reader.principalKey;
  }

  /** Whose share of streams this one uses (see `EventReader.quotaKey`). */
  get quotaKey(): string | undefined {
    return this.options.reader.quotaKey ?? this.options.reader.principalKey;
  }

  /** Whether the stream has ended. */
  get isClosed(): boolean {
    return this.closed;
  }

  /** Whether the reader's credentials have expired. */
  get hasExpired(): boolean {
    const { expiresAt } = this.options;
    return expiresAt !== undefined && Date.now() >= expiresAt;
  }

  /** Confirm the stream, replay what the cursor asks for, and start the heartbeat and, with `check()`, its loop. */
  async open(): Promise<void> {
    const { context, heartbeatMs } = this.options;
    if (context.check) {
      await this.openOnCheck();
    } else {
      await this.openOnBuffer();
    }
    this.releaseDelivery();
    if (this.closed) return;
    this.heartbeatTimer = setInterval(() => this.start(() => this.beat()), heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  /**
   * Deliver a published occurrence, when it is for this stream's reader and arguments, after those offered before.
   * `match()` and `transform()` run in the reader's request, whoever publishes.
   */
  offer(buffered: BufferedEvent): Promise<void> {
    this.isPassedBy = false;
    this.delivering = this.delivering
      .then(() => this.deliverOffered(buffered))
      .catch((error: unknown) =>
        this.options.logger.warn(`An event was not delivered on stream ${this.subscription.id}`, error),
      );
    return this.delivering;
  }

  /** `offer()` for what another place published. Nobody there waits until the stream took it, so only so many may wait. */
  offerFromElsewhere(buffered: BufferedEvent): Promise<void> {
    if (this.isPassedBy) return this.delivering;
    if (this.waitingFromElsewhere >= MAX_QUEUED_NOTIFICATIONS) {
      this.isPassedBy = true;
      this.delivering = this.delivering.then(() => {
        this.isPassedBy = false;
        this.pushActive(true);
      });
      return this.delivering;
    }
    this.waitingFromElsewhere += 1;
    return this.offer(buffered).then(() => void (this.waitingFromElsewhere -= 1));
  }

  /** Tell the client that published events may have passed the stream by, after those offered before. */
  reportGap(): Promise<void> {
    this.delivering = this.delivering.then(() => {
      if (!this.closed && this.options.buffer) this.pushActive(true);
    });
    return this.delivering;
  }

  /** Deliver in the reader's request, or in none for an event that has nothing to run for its reader. */
  private deliverOffered(buffered: BufferedEvent): Promise<void> {
    const { context, inRequest } = this.options;
    const deliver = () => this.deliver(buffered);
    if (!inRequest) return deliver();
    return context.match || context.transform ? inRequest.run(deliver) : runOutsideRequest(deliver);
  }

  /** Start work nobody awaits, in the reader's request. */
  private start(work: () => Promise<void>): void {
    const { inRequest, logger } = this.options;
    const started = inRequest ? inRequest.start(work) : work();
    started.catch((error: unknown) => logger.warn(`Work of stream ${this.subscription.id} failed`, error));
  }

  /**
   * End a refused reader's stream: queued events are dropped, with the cursors behind them, then `terminated` with the
   * reason and the final frame.
   */
  terminate(error: EventError): void {
    if (this.closed) return;
    const firstEvent = this.queue.findIndex((notification) => notification.method === EVENTS_NOTIFICATIONS.event);
    if (firstEvent !== -1) this.queue.length = firstEvent;
    this.queue.push({ method: EVENTS_NOTIFICATIONS.terminated, params: { error, _meta: this.meta } });
    this.close();
  }

  /** End the stream: stop its timers and let the consumer drain what is queued. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.share.clear();
    this.releaseDelivery();
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.checkTimer) clearTimeout(this.checkTimer);
    clearTimeout(this.expiryTimer);
    for (const listener of this.closeListeners.splice(0)) listener();
    this.wake?.();
  }

  /** Call `listener` once, when the stream ends. */
  onClose(listener: () => void): void {
    if (this.closed) listener();
    else this.closeListeners.push(listener);
  }

  /** The notifications of the stream, in order, until it ends. A reader that stops reading ends the stream. */
  [Symbol.asyncIterator](): AsyncIterator<EventStreamNotification> {
    return {
      next: () => this.nextNotification(),
      return: async () => {
        this.close();
        return { value: undefined, done: true };
      },
    };
  }

  /** The next queued notification, waiting while the stream is open; an event waits while the reader is unchecked. */
  private async nextNotification(): Promise<IteratorResult<EventStreamNotification>> {
    for (;;) {
      const head = this.queue[0];
      const isEvent = head?.method === EVENTS_NOTIFICATIONS.event;
      const isHeld = (this.accessUnchecked || this.ownerUnknown) && isEvent;
      if (head && !isHeld) {
        // A queued event leaves only while the reader's WAG entry is still live; a refusal replaces the queue
        if (isEvent && !this.closed && !(await this.ownerAllows())) continue;
        if (this.queue[0] !== head) continue;
        this.queue.shift();
        this.heldSince = undefined;
        const bytes = this.queuedBytes.get(head) ?? 0;
        this.share.noteTaken(bytes);
        this.share.release(bytes);
        if (this.isCheckHeld && !this.isBacklogged) {
          this.isCheckHeld = false;
          this.scheduleCheck(undefined, 0);
        }
        const { cursor } = head.params;
        if (typeof cursor === 'string' || cursor === null) this.sentCursor = cursor;
        return { value: head, done: false };
      }
      if (this.closed) {
        // A stream that ends while its reader is unchecked sends none of the events it held, and no cursor behind them
        this.queue.length = 0;
        return { value: undefined, done: true };
      }
      if (isHeld) this.heldSince ??= Date.now();
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = undefined;
    }
  }

  /** Start a stream of published events: from now, or replaying the buffer after the request's cursor. */
  private async openOnBuffer(): Promise<void> {
    const { buffer, cursor, maxAgeMs } = this.options;
    if (!buffer) {
      this.pushActive(false);
      return;
    }
    if (cursor === undefined || cursor === null) {
      this.cursor = buffer.currentCursor();
      this.lastSequence = buffer.currentSequence();
      this.pushActive(false);
      return;
    }
    const read = buffer.read(this.eventName, cursor, this.options.reader.subscriber);
    const endCursor = buffer.currentCursor();
    const endSequence = buffer.currentSequence();
    const floor = maxAgeMs === undefined ? undefined : Date.now() - maxAgeMs;
    const replayed = read.events.filter((buffered) => floor === undefined || buffered.publishedAt >= floor);
    this.cursor = read.events.length === 0 ? endCursor : cursor;
    this.pushActive(read.truncated || replayed.length < read.events.length);
    for (const buffered of replayed) await this.deliver(buffered);
    // Events held back while the reader's entry was unchecked stay after the cursor, so a reconnect replays them
    if (!this.withheld) this.cursor = endCursor;
    this.lastSequence = endSequence;
  }

  /** Deliver one occurrence not taken yet; the cursor moves only on a stream of published events. */
  private async deliver(buffered: BufferedEvent): Promise<void> {
    if (this.closed || buffered.sequence <= this.lastSequence) return;
    const leavesCheckToHeartbeat = this.accessUnchecked || (this.ownerUnknown && this.ownerCheckIsSlow);
    if (leavesCheckToHeartbeat || !(await this.ownerAllows())) {
      this.withheld = true;
      return;
    }
    if (this.withheld) {
      this.withheld = false;
      this.pushActive(true);
    }
    this.lastSequence = buffered.sequence;
    const occurrence = await this.occurrenceFor(buffered);
    const cursor = this.options.buffer?.cursorAt(buffered.sequence) ?? this.cursor;
    if (occurrence) this.pushEvent(occurrence, cursor);
    this.cursor = cursor;
  }

  /** Start a `check()` stream; while the reader's entry can't be checked, it confirms at the request's cursor. */
  private async openOnCheck(): Promise<void> {
    const checked = (await this.ownerAllows()) ? await this.check() : undefined;
    if (checked) this.pushChecked(checked, true);
    else this.pushActive(false);
    this.scheduleCheck(checked);
  }

  /** Call the event's `check()` from the stream's cursor; a failure is an answer without events that carries it. */
  private async check(): Promise<CheckedEvents> {
    const { context, checkMaxEvents } = this.options;
    const check = context.check as NonNullable<EventContext['check']>;
    const maxAgeMs = this.replayMaxAgeMs;
    const now = Date.now();
    // One replay may take several pages: all of them begin at the same moment, however long the pages take
    const oldest = maxAgeMs === undefined ? undefined : (this.replayOldest ??= now - maxAgeMs);
    const maxEvents = Math.min(checkMaxEvents, CHECK_BELOW_QUEUED);
    const limits = { maxEvents, ...(oldest !== undefined && { maxAgeMs: now - oldest }) };
    try {
      const subscription = subscriptionForCheck(this.subscription);
      const checked = await check.call(context, this.options.arguments, this.cursor, limits, subscription);
      if (!checked.hasMore) this.replayMaxAgeMs = undefined;
      const answer = this.checkedEvents(checked, oldest);
      this.largestAnswerBytes = Math.max(this.largestAnswerBytes, this.bytesOfAnswer(answer));
      return answer;
    } catch (error) {
      this.options.logger.warn(`check() of event "${this.eventName}" failed for stream ${this.subscription.id}`, error);
      return { occurrences: [], cursor: this.cursor, truncated: false, failed: true };
    }
  }

  /** Call `check()` again after its interval, or at once when it has more, for as long as the stream is open. */
  private scheduleCheck(
    checked: CheckedEvents | undefined,
    waitMs = checked?.hasMore ? 0 : (checked?.nextPollMs ?? this.options.checkIntervalMs),
  ): void {
    if (this.closed) return;
    this.checkTimer = setTimeout(() => this.start(() => this.runCheck()), waitMs);
    this.checkTimer.unref?.();
  }

  /** One turn of the `check()` loop: deliver what it found, report a gap, and schedule the next turn. */
  private async runCheck(): Promise<void> {
    if (this.closed) return;
    if (this.isBacklogged) {
      this.isCheckHeld = true;
      return;
    }
    if (this.accessUnchecked || !(await this.ownerAllows())) {
      this.scheduleCheck(undefined);
      return;
    }
    const { replayMaxAgeMs } = this;
    const checked = await this.check();
    if (!this.hasRoomForAnswer) {
      // Larger than those before: asked for again, from the same cursor, once it has room
      this.replayMaxAgeMs = replayMaxAgeMs;
      this.isCheckHeld = true;
      return;
    }
    this.pushChecked(checked, false);
    this.scheduleCheck(checked);
  }

  /** The items of a `check()` as occurrences, without those `maxAgeMs` skips and those that are not the payload. */
  private checkedEvents(checked: EventCheckResult<Record<string, unknown>>, oldest: number | undefined): CheckedEvents {
    const { event } = this.options;
    const occurrences: CheckedEvents['occurrences'] = [];
    let truncated = checked.truncated === true;
    for (const { data, eventId = newEventId(), timestamp = new Date().toISOString(), cursor } of checked.events) {
      if (oldest !== undefined && Date.parse(timestamp) < oldest) {
        truncated = true;
        continue;
      }
      try {
        const occurrence = { eventId, name: event.name, timestamp, data: event.parsePayload(data) };
        occurrences.push({ occurrence, cursor });
      } catch (error) {
        this.options.logger.warn(`check() of event "${event.name}" returned data that is not its payload`, error);
      }
    }
    return { ...checked, occurrences, truncated };
  }

  /**
   * Deliver what a `check()` gave. Only its last event has the cursor after all of them, and `active` has the one before
   * them, so a stream that is cut in between loses none.
   */
  private pushChecked(answer: CheckedEvents, isFirst: boolean): void {
    const { occurrences, cursor, truncated, failed } = answer;
    const events = this.eventsOf(answer);
    if (occurrences.length === 0) this.cursor = cursor;
    if (isFirst || truncated) this.pushActive(truncated === true);
    if (failed) {
      this.push(EVENTS_NOTIFICATIONS.error, {
        error: { code: -32603, message: 'UpstreamError', data: { reason: 'check() failed' } },
      });
    }
    for (const event of events) this.push(EVENTS_NOTIFICATIONS.event, event, true);
    this.cursor = cursor;
  }

  /** The events of an answer, each with the cursor to go on from after it. */
  private eventsOf({ occurrences, cursor }: CheckedEvents): Array<EventOccurrence & { cursor: string | null }> {
    let reached = this.cursor;
    return occurrences.map((checked, index) => {
      const isLast = index === occurrences.length - 1;
      reached = isLast ? cursor : (checked.cursor ?? reached);
      return { ...checked.occurrence, cursor: reached };
    });
  }

  private bytesOfAnswer(answer: CheckedEvents): number {
    return this.eventsOf(answer).reduce((sum, event) => sum + jsonBytesOf({ ...event, _meta: this.meta }), 0);
  }

  /** A published occurrence as this stream's reader receives it; undefined when it is not for it. */
  private async occurrenceFor(buffered: BufferedEvent): Promise<EventOccurrence | undefined> {
    const { context, reader, subscription } = this.options;
    const { occurrence } = buffered;
    if (buffered.subscriptionId !== undefined && buffered.subscriptionId !== subscription.id) return undefined;
    if (!isInAudience(buffered.audience, reader.subscriber)) return undefined;
    try {
      const matches = (await context.match?.(occurrence, this.options.arguments, reader.subscriber)) ?? true;
      if (!matches) return undefined;
      if (!context.transform) return occurrence;
      const transformed = await context.transform(occurrence, this.options.arguments, reader.subscriber);
      return EventOccurrenceSchema.parse(transformed);
    } catch (error) {
      this.options.logger.warn(`Event "${occurrence.name}" failed for stream ${subscription.id}`, error);
      return undefined;
    }
  }

  /** The heartbeat: the cursor to persist while nothing happens, and the moment access is checked again. */
  private async beat(): Promise<void> {
    if (this.closed) return;
    if (this.ownerUnknown) await this.ownerAllows();
    if (this.closed) return;
    const now = Date.now();
    if (now - this.lastAuthorizedAt > this.options.reauthorizeEveryMs) {
      const check = await this.options
        .reauthorize()
        .catch((error: unknown): EventReauthorization => ({ outcome: 'failed', error }));
      if (check.outcome === 'refused') {
        this.terminate(this.options.refusalError(check.reason));
        return;
      }
      if (check.outcome === 'failed') {
        this.accessUnchecked = true;
        this.options.logger.warn(`The access of stream ${this.subscription.id} could not be checked`, check.error);
      } else {
        this.lastAuthorizedAt = now;
        this.resumeAfterCheck();
      }
    }
    // For a client that does not read, the latest heartbeat takes the place of the one before
    if (this.queue.at(-1)?.method === EVENTS_NOTIFICATIONS.heartbeat) this.dropLast();
    this.push(EVENTS_NOTIFICATIONS.heartbeat, { cursor: this.cursor });
  }

  /** End the stream when the reader's credentials expire, however far away that is. */
  private endAt(expiresAt: number): void {
    const left = Math.max(expiresAt - Date.now(), 0);
    this.expiryTimer = setTimeout(
      () => {
        if (!this.endedByExpiry()) this.endAt(expiresAt);
      },
      Math.min(left, MAX_TIMER_MS),
    );
    this.expiryTimer.unref?.();
  }

  /** Whether the reader's credentials have expired, which ends the stream; the next one replays what was queued. */
  private endedByExpiry(): boolean {
    if (!this.hasExpired) return false;
    this.queue.length = 0;
    this.close();
    return true;
  }

  /**
   * Whether the reader's credentials and WAG entry let the stream deliver now. Expired credentials and an entry no
   * longer live end the stream; an entry that could not be checked delivers nothing, holds the queue until a check
   * grants, and ends nothing.
   */
  private async ownerAllows(): Promise<boolean> {
    if (this.endedByExpiry()) return false;
    const { checkOwner } = this.options;
    if (!checkOwner) return true;
    const check = await checkOwner().catch((error: unknown): EventReauthorization => ({ outcome: 'failed', error }));
    if (check.outcome === 'granted') {
      const wasUnknown = this.ownerUnknown;
      this.ownerUnknown = false;
      if (wasUnknown) this.reportWithheld();
      this.wake?.();
      return !this.closed;
    }
    if (check.outcome === 'refused') {
      this.terminate(this.options.refusalError(check.reason));
    } else {
      this.ownerUnknown = true;
      this.ownerCheckIsSlow = check.isSlow === true;
      this.options.logger.warn(`The owner of stream ${this.subscription.id} could not be checked`, check.error);
    }
    return false;
  }

  /** Deliver again after a check that could not be made; held-back events are reported as a gap from the cursor. */
  private resumeAfterCheck(): void {
    if (!this.accessUnchecked) return;
    this.accessUnchecked = false;
    this.reportWithheld();
  }

  /** Report the events held back as a gap from the cursor, once both the access and the owner are checked. */
  private reportWithheld(): void {
    if (this.accessUnchecked || this.ownerUnknown) return;
    if (this.withheld) this.pushActive(true);
    this.withheld = false;
    this.wake?.();
  }

  /** Queue the confirmation of the stream, or of a gap in it, with the cursor delivery continues from. */
  private pushActive(truncated: boolean): void {
    if (this.queue.length === 0) this.sentCursor = this.cursor;
    const { heartbeatMs } = this.options;
    this.push(EVENTS_NOTIFICATIONS.active, { cursor: this.cursor, truncated, heartbeatMs });
  }

  /** Queue one occurrence, with the cursor after it. */
  private pushEvent(occurrence: EventOccurrence, cursor: string | null): void {
    this.push(EVENTS_NOTIFICATIONS.event, { ...occurrence, cursor });
  }

  /**
   * Queue a notification tagged with the stream's id. A queue a slow client let fill up is replaced by a gap, with the
   * last cursor that was sent: a client that opens the stream again from it gets what was dropped. The notification
   * waits behind the gap, or is part of it when all streams together have no room for it.
   */
  private push(method: string, params: Record<string, unknown>, isOfAnswer = false): void {
    if (this.closed) return;
    const notification = { method, params: { ...params, _meta: this.meta } };
    if (isOfAnswer) this.answered.add(notification);
    if (this.queue.length > 0) {
      const bytes = jsonBytesOf(notification.params);
      this.queuedBytes.set(notification, bytes);
      const isCounted = this.hasRoomFor(notification, bytes) && this.share.add(bytes);
      if (!isCounted) {
        this.leaveGap();
        if (!this.share.add(bytes)) return this.wake?.();
      }
    }
    this.queue.push(notification);
    this.wake?.();
  }

  private get meta(): Record<string, unknown> {
    return { [MCP_20260728_META.subscriptionId]: this.options.requestId };
  }

  /** Let go of what is queued, and tell of the gap in its place. */
  private leaveGap(): void {
    this.share.clear();
    this.queue.length = 0;
    this.queue.push({
      method: EVENTS_NOTIFICATIONS.active,
      params: {
        cursor: this.sentCursor,
        truncated: true,
        heartbeatMs: this.options.heartbeatMs,
        _meta: this.meta,
      },
    });
  }

  private dropLast(): void {
    const last = this.queue.pop();
    if (last) this.share.release(this.queuedBytes.get(last) ?? 0);
  }

  /** Whether `notification` may wait too. What is not of an answer has `maxUnsentBytes` beside one, which it never drops. */
  private hasRoomFor(notification: EventStreamNotification, bytes: number): boolean {
    if (this.queue.length >= MAX_QUEUED_NOTIFICATIONS) return false;
    if (this.answered.has(notification)) return true;
    const others = this.queue.slice(1).filter((queued) => !this.answered.has(queued));
    return this.bytesOf(others) + bytes <= this.maxUnsentBytes;
  }

  /** Whether so much waits that `check()` is not to be called. */
  private get isBacklogged(): boolean {
    const { waitingBytes } = this;
    const isHalfFull = waitingBytes > 0 && waitingBytes * 2 >= this.maxUnsentBytes;
    return this.queue.length >= CHECK_BELOW_QUEUED || isHalfFull || !this.hasRoomForAnswer;
  }

  /** Whether the largest answer so far has room behind the answers that wait. Once none waits, one of any size has. */
  private get hasRoomForAnswer(): boolean {
    const answeredBytes = this.bytesOf(this.queue.slice(1).filter((queued) => this.answered.has(queued)));
    return answeredBytes === 0 || answeredBytes + this.largestAnswerBytes <= this.maxUnsentBytes;
  }

  /** Whether the reader waits for what is held back, and for no longer than a client may rest. */
  private get isHeldFromReader(): boolean {
    const mostHeldMs = this.options.limits?.stallTimeoutMs || DEFAULT_STALL_TIMEOUT_MS;
    return this.heldSince !== undefined && Date.now() - this.heldSince < mostHeldMs;
  }

  /** The bytes that wait behind the next notification to send. */
  private get waitingBytes(): number {
    return this.bytesOf(this.queue.slice(1));
  }

  private bytesOf(queued: EventStreamNotification[]): number {
    return queued.reduce((sum, notification) => sum + (this.queuedBytes.get(notification) ?? 0), 0);
  }

  private get maxUnsentBytes(): number {
    return this.options.limits?.maxUnsentBytes ?? DEFAULT_MAX_UNSENT_BYTES;
  }
}
