import {
  EventErrorSchema,
  EventOccurrenceSchema,
  EVENTS_ERROR_CODES,
  EVENTS_METHODS,
  EVENTS_NOTIFICATIONS,
  EVENTS_SKETCH_ERROR_CODES,
  ListEventsResultSchema,
  PollEventsResultSchema,
  SubscribeEventResultSchema,
  type EventDefinition,
  type EventDeliveryMode,
  type EventDeliveryStatus,
  type EventError,
  type EventOccurrence,
} from '@frontmcp/protocol';
import { canonicalJson, generateStandardWebhookSecret } from '@frontmcp/utils';

import { listAllPages } from '../common/utils/list-all-pages.utils';
import { EVENT_SUBSCRIBE_CONFLICT } from '../errors/event.errors';
import {
  DuplicateEventSubscriptionError,
  EventRequestError,
  EventSubscriptionTerminatedError,
  NoCompatibleDeliveryModeError,
} from './event-client.errors';
import type { EventWebhookRegistration } from './event-webhook-receiver';
import type {
  EventCursorStore,
  EventsClientOptions,
  EventsClientTransport,
  EventsStreamNotification,
  EventSubscribeOptions,
  EventSubscription,
  EventsWebhookConfig,
} from './events-client.types';

export const DEFAULT_POLL_FLOOR_MS = 1000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 60000;
/** How often a subscription granted no expiry is refreshed anyway, to read its cursor and delivery status. */
export const NO_EXPIRY_REFRESH_MS = 3_600_000;
/** A webhook subscription is refreshed once this share of its remaining lifetime has passed. */
const REFRESH_AT_SHARE = 0.8;
/** The event ids one subscription remembers to drop duplicates. */
const DEDUPE_WINDOW = 1000;

/** The longest delay a timer accepts; a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;
/** The longest wait between two retries of a failed request. */
export const MAX_RETRY_DELAY_MS = 60_000;

/**
 * Codes that end a subscription: invalid arguments, NotFound, Forbidden and Unsupported, in both dialects.
 * ResourceExhausted and CallbackEndpointError can clear (a limit frees up, a callback comes back), so they are retried.
 */
const TERMINAL_CODES = new Set<number>([
  -32602,
  ...[EVENTS_ERROR_CODES, EVENTS_SKETCH_ERROR_CODES].flatMap(({ notFound, forbidden, unsupported }) => [
    notFound,
    forbidden,
    unsupported,
  ]),
]);

/** Whether an error means the server will not serve the subscription, so retrying cannot help. */
function isTerminal(error: unknown): error is EventRequestError {
  return error instanceof EventRequestError && TERMINAL_CODES.has(error.rpcCode);
}

/** Whether a concurrent `events/subscribe` for the same subscription won, so sending it again refreshes that one. */
function isSubscribeConflict(error: unknown): boolean {
  return (
    error instanceof EventRequestError &&
    (error.data as { code?: unknown } | undefined)?.code === EVENT_SUBSCRIBE_CONFLICT
  );
}

/** The error a terminated subscription reports for a refusal. */
function eventErrorOf(error: EventRequestError): EventError {
  const data = typeof error.data === 'object' && error.data !== null ? (error.data as Record<string, unknown>) : {};
  return { code: error.rpcCode, message: error.message, data };
}

/** Whether two subscriptions name the same event with the same arguments, as JSON. */
function sameArguments(
  first: Pick<EventSubscription, 'name' | 'arguments'>,
  second: Pick<EventSubscription, 'name' | 'arguments'>,
): boolean {
  const keyOf = ({ name, arguments: args }: Pick<EventSubscription, 'name' | 'arguments'>) =>
    canonicalJson({ name, arguments: args });
  return keyOf(first) === keyOf(second);
}

/** Wait `ms`, or less when `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Cursors kept in memory, for one client's lifetime. */
class MemoryCursorStore implements EventCursorStore {
  private readonly cursors = new Map<string, string | null>();

  /** The cursor kept under `key`. */
  get(key: string): string | null | undefined {
    return this.cursors.get(key);
  }

  /** Keep `cursor` under `key`. */
  set(key: string, cursor: string | null): void {
    this.cursors.set(key, cursor);
  }
}

/** An occurrence for the application, with the position after it where the server gave one. */
interface QueuedOccurrence {
  occurrence: EventOccurrence;
  cursor?: string | null;
}

/** The occurrences of one subscription, deduplicated by `eventId`, consumed by one async iteration. */
class OccurrenceQueue implements AsyncIterable<EventOccurrence> {
  private readonly items: QueuedOccurrence[] = [];
  /** The occurrence the application works on, until it asks for the next one. */
  private inHand?: QueuedOccurrence;
  private readonly seen = new Set<string>();
  private waiter?: { resolve: (result: IteratorResult<EventOccurrence>) => void; reject: (error: Error) => void };
  private ended = false;
  private failure?: Error;

  /** Calls `onReturn` when the consumer leaves the iteration early, and `onHandled` with each position it is done with. */
  constructor(
    private readonly onReturn: () => Promise<void>,
    private readonly onHandled: (cursor: string | null) => void,
  ) {}

  /** Queue an occurrence, unless it was seen or the queue ended. */
  push(occurrence: EventOccurrence): void {
    if (this.ended || this.seen.has(occurrence.eventId)) return;
    this.seen.add(occurrence.eventId);
    if (this.seen.size > DEDUPE_WINDOW) this.seen.delete(this.seen.values().next().value as string);
    const waiter = this.waiter;
    this.waiter = undefined;
    const queued: QueuedOccurrence = { occurrence };
    if (!waiter) {
      this.items.push(queued);
      return;
    }
    this.inHand = queued;
    waiter.resolve({ value: occurrence, done: false });
  }

  /** The server's position is `cursor` now: the application's is, once it is done with what is queued. */
  reach(cursor: string | null): void {
    if (this.ended) return;
    const last = this.items.at(-1) ?? this.inHand;
    if (last) last.cursor = cursor;
    else this.onHandled(cursor);
  }

  /** End the iteration: at once when cancelled, or with `failure` once the queued occurrences are read. */
  end(failure?: Error): void {
    if (this.ended) return;
    this.ended = true;
    this.failure = failure;
    if (!failure) this.items.length = 0;
    const waiter = this.waiter;
    this.waiter = undefined;
    if (!waiter) return;
    if (failure) waiter.reject(failure);
    else waiter.resolve({ value: undefined, done: true });
  }

  /** The iterator of the queue. */
  [Symbol.asyncIterator](): AsyncIterator<EventOccurrence> {
    return {
      next: () => this.next(),
      return: async () => {
        await this.onReturn();
        return { value: undefined, done: true };
      },
    };
  }

  /** The next occurrence, once there is one; the application is done with the one before. */
  private next(): Promise<IteratorResult<EventOccurrence>> {
    const handled = this.inHand;
    this.inHand = this.items.shift();
    if (handled?.cursor !== undefined) this.onHandled(handled.cursor);
    if (this.inHand) return Promise.resolve({ value: this.inHand.occurrence, done: false });
    if (this.failure) return Promise.reject(this.failure);
    if (this.ended) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }
}

interface SubscriptionSettings {
  transport: EventsClientTransport;
  cursorStore: EventCursorStore;
  pollFloorMs: number;
  heartbeatTimeoutMs: number;
  webhook: EventsWebhookConfig | undefined;
  name: string;
  arguments: Record<string, unknown>;
  mode: EventDeliveryMode;
  cursor: string | null;
  options: EventSubscribeOptions;
  /** Told once when the subscription stops, cancelled or terminated. */
  onStopped: (subscription: ClientEventSubscription) => void;
}

/** One subscription of the client, run in the mode it was given. */
class ClientEventSubscription implements EventSubscription {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly mode: EventDeliveryMode;
  cursor: string | null;
  /** The latest cursor the server sent: the next request goes on from it. */
  private receivedCursor: string | null;
  id: string | undefined;
  deliveryStatus: EventDeliveryStatus | undefined;
  private readonly queue: OccurrenceQueue;
  private readonly stopController = new AbortController();
  private streamController?: AbortController;
  private registration?: EventWebhookRegistration;
  private secret?: string;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private pendingRefresh?: Promise<void>;
  /** Whether `refreshNow()` asked for a refresh no timer has started yet, which a later schedule must not delay. */
  private immediateRefreshOwed = false;
  private firstRequest = true;
  private failedAttempts = 0;

  /** A subscription that does nothing until `start()`. */
  constructor(private readonly settings: SubscriptionSettings) {
    this.name = settings.name;
    this.arguments = settings.arguments;
    this.mode = settings.mode;
    this.cursor = settings.cursor;
    this.receivedCursor = settings.cursor;
    this.queue = new OccurrenceQueue(
      () => this.cancel(),
      (cursor) => this.keepCursor(cursor),
    );
  }

  /** The iterator of its occurrences. */
  [Symbol.asyncIterator](): AsyncIterator<EventOccurrence> {
    return this.queue[Symbol.asyncIterator]();
  }

  /** Whether it was cancelled or terminated. */
  private get stopped(): boolean {
    return this.stopController.signal.aborted;
  }

  /** Make the first request of the mode; rejects when the server refuses the subscription. */
  async start(): Promise<void> {
    if (this.mode === 'poll') {
      const waitMs = await this.pollOnce();
      void this.pollLoop(waitMs);
    } else if (this.mode === 'push') {
      await this.openStream();
    } else {
      await this.startWebhook();
    }
  }

  /** End the subscription and tell the server where the mode allows it. */
  async cancel(): Promise<void> {
    if (this.stopped) return;
    this.stop();
    this.queue.end();
    if (this.mode !== 'webhook') return;
    // An events/subscribe still in flight would otherwise reach the server after the unsubscribe and revive it
    await this.pendingRefresh?.catch(() => undefined);
    const delivery = { mode: 'webhook', url: this.settings.webhook?.url };
    await this.settings.transport
      .request(EVENTS_METHODS.unsubscribe, { name: this.name, arguments: this.arguments, delivery })
      .catch(() => undefined);
  }

  /** Stop every loop, stream and timer, and release the webhook secret. */
  private stop(): void {
    this.settings.onStopped(this);
    this.stopController.abort();
    this.streamController?.abort();
    clearTimeout(this.refreshTimer);
    this.registration?.release();
  }

  /** End the subscription on this side only: the server's subscription belongs to another one of this client. */
  discard(): void {
    if (this.stopped) return;
    this.stop();
    this.queue.end();
  }

  /** Refresh at once, as when another subscription of this client sent its own secret for the same server id. */
  refreshNow(): void {
    if (this.stopped) return;
    this.immediateRefreshOwed = true;
    this.scheduleRefresh(0);
  }

  /** End the subscription because the server ended it. */
  private terminate(error: EventError): void {
    if (this.stopped) return;
    this.stop();
    this.queue.end(new EventSubscriptionTerminatedError(this.name, error));
  }

  /** Go on from a cursor the server sent, after the occurrences before it are queued, and report a skip. */
  private advance(cursor: string | null | undefined, truncated?: boolean): void {
    this.receivedCursor = cursor ?? null;
    this.queue.reach(this.receivedCursor);
    if (truncated) this.settings.options.onTruncated?.(this.receivedCursor);
  }

  /** Keep the position of what the application is done with: another run starts from it. */
  private keepCursor(cursor: string | null): void {
    this.cursor = cursor;
    const key = canonicalJson({ name: this.name, arguments: this.arguments });
    try {
      Promise.resolve(this.settings.cursorStore.set(key, cursor)).catch(() => undefined);
    } catch {
      // A store that throws must not end the subscription
    }
  }

  /** The wait before the next retry: the poll floor, doubled after each failure in a row, at most a minute. */
  private retryDelayMs(): number {
    const delayMs = Math.min(this.settings.pollFloorMs * 2 ** this.failedAttempts, MAX_RETRY_DELAY_MS);
    this.failedAttempts += 1;
    return delayMs;
  }

  /** The parameters every request of the subscription carries, with the replay bound on the first one only. */
  private subscriptionParams(): Record<string, unknown> {
    const { maxAgeMs } = this.settings.options;
    const params: Record<string, unknown> = {
      name: this.name,
      arguments: this.arguments,
      cursor: this.receivedCursor,
    };
    if (this.firstRequest && maxAgeMs !== undefined) params['maxAgeMs'] = maxAgeMs;
    this.firstRequest = false;
    return params;
  }

  /** One `events/poll`; answers how long to wait before the next one. */
  private async pollOnce(): Promise<number> {
    const { maxEvents } = this.settings.options;
    const params = { ...this.subscriptionParams(), ...(maxEvents !== undefined && { maxEvents }) };
    const result = PollEventsResultSchema.parse(await this.settings.transport.request(EVENTS_METHODS.poll, params));
    for (const occurrence of result.events) this.queue.push(occurrence);
    this.advance(result.cursor, result.truncated);
    this.failedAttempts = 0;
    if (result.hasMore) return 0;
    return Math.max(result.nextPollMs ?? this.settings.pollFloorMs, this.settings.pollFloorMs);
  }

  /** Poll until stopped: at once while the server has more, else after the interval it recommends. */
  private async pollLoop(firstWaitMs: number): Promise<void> {
    let waitMs = firstWaitMs;
    while (!this.stopped) {
      await sleep(waitMs, this.stopController.signal);
      if (this.stopped) return;
      try {
        waitMs = await this.pollOnce();
      } catch (error) {
        if (isTerminal(error)) return this.terminate(eventErrorOf(error));
        waitMs = this.retryDelayMs();
      }
    }
  }

  /** Open an `events/stream`; resolves once the server confirms it, rejects when it refuses it. */
  private openStream(): Promise<void> {
    const { transport } = this.settings;
    const openStream = (transport.openStream as NonNullable<EventsClientTransport['openStream']>).bind(transport);
    const controller = new AbortController();
    this.streamController = controller;
    let confirmed = false;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const resetWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => controller.abort(), this.settings.heartbeatTimeoutMs);
    };

    return new Promise<void>((confirm, refuse) => {
      const onNotification = (notification: EventsStreamNotification) => {
        resetWatchdog();
        if (notification.method === EVENTS_NOTIFICATIONS.active) {
          confirmed = true;
          confirm();
        }
        this.onStreamNotification(notification);
      };
      resetWatchdog();
      openStream({ ...this.subscriptionParams() }, onNotification, controller.signal).then(
        () => this.streamEnded(confirmed, watchdog, refuse, undefined),
        (error: unknown) => this.streamEnded(confirmed, watchdog, refuse, error),
      );
    });
  }

  /** After a stream ended: refuse a stream never confirmed, else reconnect unless the subscription is over. */
  private streamEnded(
    confirmed: boolean,
    watchdog: ReturnType<typeof setTimeout> | undefined,
    refuse: (error: unknown) => void,
    error: unknown,
  ): void {
    clearTimeout(watchdog);
    if (!confirmed) return refuse(error ?? new Error('The events/stream ended before the server confirmed it'));
    if (!this.stopped) void this.reconnect();
  }

  /** Reopen the stream from the latest cursor, until it is confirmed or the subscription is over. */
  private async reconnect(): Promise<void> {
    while (!this.stopped) {
      await sleep(this.retryDelayMs(), this.stopController.signal);
      if (this.stopped) return;
      try {
        await this.openStream();
        this.failedAttempts = 0;
        return;
      } catch (error) {
        if (isTerminal(error)) return this.terminate(eventErrorOf(error));
      }
    }
  }

  /** Act on one notification of the stream. */
  private onStreamNotification({ method, params = {} }: EventsStreamNotification): void {
    if (method === EVENTS_NOTIFICATIONS.active) {
      this.advance(params['cursor'] as string | null | undefined, params['truncated'] === true);
    } else if (method === EVENTS_NOTIFICATIONS.heartbeat) {
      this.advance(params['cursor'] as string | null | undefined);
    } else if (method === EVENTS_NOTIFICATIONS.event) {
      const { _meta: _subscriptionMeta, ...fields } = params;
      const occurrence = EventOccurrenceSchema.safeParse(fields);
      if (!occurrence.success) return;
      this.queue.push(occurrence.data);
      this.advance(occurrence.data.cursor);
    } else if (method === EVENTS_NOTIFICATIONS.error || method === EVENTS_NOTIFICATIONS.terminated) {
      const error = EventErrorSchema.safeParse(params['error']);
      if (!error.success) return;
      if (method === EVENTS_NOTIFICATIONS.error) this.settings.options.onError?.(error.data);
      else this.terminate(error.data);
    }
  }

  /** Register a fresh secret with the receiver, then subscribe. */
  private async startWebhook(): Promise<void> {
    const webhook = this.settings.webhook as EventsWebhookConfig;
    const secret = generateStandardWebhookSecret();
    this.secret = secret;
    this.registration = webhook.receiver.register({
      secret,
      listener: {
        onEvent: (occurrence) => {
          this.queue.push(occurrence);
          this.advance(occurrence.cursor);
        },
        onGap: (cursor) => this.advance(cursor, true),
        onTerminated: (error) => this.terminate(error),
      },
    });
    try {
      this.pendingRefresh = this.refresh();
      await this.pendingRefresh;
    } catch (error) {
      this.registration.release();
      throw error;
    }
  }

  /** `events/subscribe`: create the subscription or keep it alive, then schedule the next refresh. */
  private async refresh(): Promise<void> {
    const webhook = this.settings.webhook as EventsWebhookConfig;
    const params = {
      ...this.subscriptionParams(),
      delivery: { mode: 'webhook', url: webhook.url, secret: this.secret },
      ...(webhook.ttlMs !== undefined && { ttlMs: webhook.ttlMs }),
    };
    const result = SubscribeEventResultSchema.parse(await this.requestSubscribe(params));
    this.id = result.id;
    (this.registration as EventWebhookRegistration).bind(result.id);
    this.deliveryStatus = result.deliveryStatus;
    this.advance(result.cursor, result.truncated);
    if (this.stopped) return;
    this.failedAttempts = 0;
    const remainingMs = result.refreshBefore === null ? Number.NaN : Date.parse(result.refreshBefore) - Date.now();
    const delayMs = Number.isNaN(remainingMs) ? NO_EXPIRY_REFRESH_MS : remainingMs * REFRESH_AT_SHARE;
    this.scheduleRefresh(Math.min(Math.max(delayMs, this.settings.pollFloorMs), MAX_TIMER_MS));
  }

  /** Send `events/subscribe`, and once more when a concurrent one for the same subscription won. */
  private async requestSubscribe(params: Record<string, unknown>): Promise<unknown> {
    const { transport } = this.settings;
    try {
      return await transport.request(EVENTS_METHODS.subscribe, params);
    } catch (error) {
      if (!isSubscribeConflict(error)) throw error;
      return transport.request(EVENTS_METHODS.subscribe, params);
    }
  }

  /** Refresh after `delayMs`, or at once while `refreshNow()` is owed; one timer at a time. */
  private scheduleRefresh(delayMs: number): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => this.refreshAfterInFlight(), this.immediateRefreshOwed ? 0 : delayMs);
  }

  /** Start a refresh once the one in flight is answered; a failed one is retried, a refused one ends the subscription. */
  private refreshAfterInFlight(): void {
    this.immediateRefreshOwed = false;
    const inFlight = this.pendingRefresh?.catch(() => undefined) ?? Promise.resolve();
    this.pendingRefresh = inFlight.then(() => (this.stopped ? undefined : this.refresh()));
    this.pendingRefresh.catch((error: unknown) => {
      if (isTerminal(error)) this.terminate(eventErrorOf(error));
      else if (!this.stopped) this.scheduleRefresh(this.retryDelayMs());
    });
  }
}

/**
 * The events API of an MCP client (MCP Events, SEP-3415): list the event types, and subscribe to one. A subscription
 * picks its delivery mode (webhook when a receiver is configured, else push when the transport streams, else poll)
 * and yields the occurrences it receives, deduplicated by `eventId`.
 */
export class EventsClient {
  private readonly cursorStore: EventCursorStore;
  private definitions?: Map<string, EventDefinition>;
  private readonly subscriptions = new Set<ClientEventSubscription>();

  /** A client sending its requests through `transport`. */
  constructor(
    private readonly transport: EventsClientTransport,
    private readonly options: EventsClientOptions = {},
  ) {
    this.cursorStore = options.cursorStore ?? new MemoryCursorStore();
  }

  /** Every event type the server lists to this caller, all pages. */
  async list(): Promise<EventDefinition[]> {
    const events = await listAllPages(EVENTS_METHODS.list, async (cursor) => {
      const result = ListEventsResultSchema.parse(
        await this.transport.request(EVENTS_METHODS.list, cursor ? { cursor } : {}),
      );
      return { items: result.events, nextCursor: result.nextCursor };
    });
    this.definitions = new Map(events.map((definition) => [definition.name, definition]));
    return events;
  }

  /** Subscribe to an event; resolves once the server accepted the subscription, rejects when it refuses it. */
  async subscribe(
    name: string,
    args: Record<string, unknown> = {},
    options: EventSubscribeOptions = {},
  ): Promise<EventSubscription> {
    const mode = await this.modeFor(name, options.delivery);
    const storedCursor = await this.cursorStore.get(canonicalJson({ name, arguments: args }));
    const subscription = new ClientEventSubscription({
      transport: this.transport,
      cursorStore: this.cursorStore,
      pollFloorMs: this.options.pollFloorMs ?? DEFAULT_POLL_FLOOR_MS,
      heartbeatTimeoutMs: this.options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS,
      webhook: this.options.webhook,
      name,
      arguments: args,
      mode,
      cursor: options.cursor !== undefined ? options.cursor : (storedCursor ?? null),
      options,
      onStopped: (stopped) => this.subscriptions.delete(stopped),
    });
    // Checked and reserved with no await in between, so two concurrent calls cannot both pass
    if (mode === 'webhook' && this.webhookHolderOf((held) => sameArguments(held, subscription))) {
      throw new DuplicateEventSubscriptionError(name, this.options.webhook?.url ?? '');
    }
    this.subscriptions.add(subscription);
    try {
      await subscription.start();
    } catch (error) {
      this.subscriptions.delete(subscription);
      throw error;
    }
    const holder =
      mode === 'webhook' && this.webhookHolderOf((held) => held !== subscription && held.id === subscription.id);
    if (holder) {
      subscription.discard();
      holder.refreshNow();
      throw new DuplicateEventSubscriptionError(name, this.options.webhook?.url ?? '');
    }
    return subscription;
  }

  /** The live webhook subscription of this client that `matches`, if any. */
  private webhookHolderOf(matches: (held: ClientEventSubscription) => boolean): ClientEventSubscription | undefined {
    return [...this.subscriptions].find((held) => held.mode === 'webhook' && matches(held));
  }

  /** Cancel every subscription the client holds, as before its connection closes. */
  async close(): Promise<void> {
    await Promise.all([...this.subscriptions].map((subscription) => subscription.cancel()));
  }

  /** The delivery mode of a new subscription: the forced one, or the first the event offers and this client can use. */
  private async modeFor(name: string, forced: EventDeliveryMode | undefined): Promise<EventDeliveryMode> {
    const usable: EventDeliveryMode[] = [];
    if (this.options.webhook) usable.push('webhook');
    if (this.transport.openStream) usable.push('push');
    usable.push('poll');
    if (!this.definitions) await this.list();
    const offered = this.definitions?.get(name)?.delivery ?? usable;
    const mode = forced ?? usable.find((candidate) => offered.includes(candidate));
    if (!mode || !usable.includes(mode) || !offered.includes(mode)) {
      throw new NoCompatibleDeliveryModeError(name, offered, usable);
    }
    return mode;
  }
}
