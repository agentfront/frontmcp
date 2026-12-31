import {
  EventActiveNotificationSchema,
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
import { canonicalJson, escapeControlCharacters, generateStandardWebhookSecret } from '@frontmcp/utils';

import { listAllPages } from '../common/utils/list-all-pages.utils';
import { EVENT_SUBSCRIBE_CONFLICT } from '../errors/event.errors';
import { PublicMcpError } from '../errors/mcp.error';
import { validateHeaderParams } from '../transport/mcp-20260728/client/header-params';
import {
  DuplicateEventSubscriptionError,
  EventRequestError,
  EventsNotSupportedError,
  EventSubscriptionTerminatedError,
  NoCompatibleDeliveryModeError,
} from './event-client.errors';
import type { EventWebhookRegistration } from './event-webhook-receiver';
import type {
  EventCursorStore,
  EventsClientOptions,
  EventsClientTransport,
  EventsServerSettings,
  EventsStreamNotification,
  EventSubscribeOptions,
  EventSubscription,
  EventsWebhookConfig,
} from './events-client.types';

export const DEFAULT_POLL_FLOOR_MS = 1000;
/** How long a push stream may be silent until the server has granted a heartbeat interval. */
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 60000;
/** The JSON-RPC code of a server that does not know a method. */
const METHOD_NOT_FOUND = -32601;
/** A stream is dead once this many of its heartbeats are missing. */
const MISSED_HEARTBEATS = 3;
/** How often a subscription granted no expiry is refreshed anyway, to read its cursor and delivery status. */
export const NO_EXPIRY_REFRESH_MS = 3_600_000;
/** A webhook subscription is refreshed once this share of its remaining lifetime has passed. */
const REFRESH_AT_SHARE = 0.8;
/** A grant shorter than the poll floor is refreshed in time, but no sooner than this. */
const MIN_REFRESH_DELAY_MS = 100;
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

/** The wait before a retry: `floorMs` doubled with each failure, and up to as much again, so clients do not come at once. */
function retryDelayOf(floorMs: number, failures: number): number {
  const shortestMs = Math.max(Math.min(floorMs * 2 ** failures, MAX_RETRY_DELAY_MS / 2), floorMs);
  return Math.min(shortestMs * (1 + Math.random()), MAX_TIMER_MS);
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

  /** Queue an occurrence, with the position after it if that is known, unless it was seen or the queue ended. */
  push(occurrence: EventOccurrence, cursor?: string): void {
    if (this.ended || this.seen.has(occurrence.eventId)) return;
    this.seen.add(occurrence.eventId);
    if (this.seen.size > DEDUPE_WINDOW) this.seen.delete(this.seen.values().next().value as string);
    const waiter = this.waiter;
    this.waiter = undefined;
    const queued: QueuedOccurrence = { occurrence, cursor };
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
  heartbeatMs: number | undefined;
  heartbeatTimeoutMs: number | undefined;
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
    // Without a cursor the server says nothing of the position; `null` says "from now"
    if (cursor !== undefined) {
      this.receivedCursor = cursor;
      this.queue.reach(cursor);
    }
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

  /** The wait before the next retry, longer after each failure in a row. */
  private retryDelayMs(): number {
    return retryDelayOf(this.settings.pollFloorMs, this.failedAttempts++);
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
    // `null` on one event says nothing of those after it in the answer
    for (const occurrence of result.events) this.queue.push(occurrence, occurrence.cursor ?? undefined);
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
    const { heartbeatMs, heartbeatTimeoutMs, pollFloorMs } = this.settings;
    let silenceMs = heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const resetWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => controller.abort(), silenceMs);
    };
    const takeGrant = (notification: EventsStreamNotification) => {
      if (heartbeatTimeoutMs !== undefined || notification.method !== EVENTS_NOTIFICATIONS.active) return;
      const active = EventActiveNotificationSchema.safeParse(notification);
      const grantedMs = active.success ? active.data.params.heartbeatMs : undefined;
      if (grantedMs === undefined) return;
      silenceMs = Math.min(Math.max(grantedMs * MISSED_HEARTBEATS, pollFloorMs), MAX_TIMER_MS);
    };

    return new Promise<void>((confirm, refuse) => {
      const onNotification = (notification: EventsStreamNotification) => {
        if (controller.signal.aborted) return;
        takeGrant(notification);
        resetWatchdog();
        if (notification.method === EVENTS_NOTIFICATIONS.active) {
          confirmed = true;
          confirm();
        }
        this.onStreamNotification(notification);
      };
      resetWatchdog();
      const params = { ...this.subscriptionParams(), ...(heartbeatMs !== undefined && { heartbeatMs }) };
      openStream(params, onNotification, controller.signal).then(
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
    const { pollFloorMs } = this.settings;
    const shortestMs = delayMs > 0 ? Math.min(pollFloorMs, MIN_REFRESH_DELAY_MS) : pollFloorMs;
    this.scheduleRefresh(Math.min(Math.max(delayMs, shortestMs), MAX_TIMER_MS));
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
  private settings?: Promise<EventsServerSettings | undefined>;
  /** Why an event the server lists cannot be used, by its name. */
  private rejected = new Map<string, string>();
  /** The event types as the application knows them. */
  private toldTypes?: string;
  private isWatching = false;
  private readonly closing = new AbortController();

  /** A client sending its requests through `transport`. */
  constructor(
    private readonly transport: EventsClientTransport,
    private readonly options: EventsClientOptions = {},
  ) {
    this.cursorStore = options.cursorStore ?? new MemoryCursorStore();
  }

  /**
   * Every event type the server lists to this caller, all pages. One whose `x-mcp-header` marks break the rules of the
   * protocol is left out with a warning.
   * @throws EventsNotSupportedError when the server does not announce MCP Events
   */
  async list(): Promise<EventDefinition[]> {
    const settings = await this.serverSettings();
    const listed = await listAllPages(EVENTS_METHODS.list, async (cursor) => {
      const result = ListEventsResultSchema.parse(
        await this.transport.request(EVENTS_METHODS.list, cursor ? { cursor } : {}),
      );
      return { items: result.events, nextCursor: result.nextCursor };
    });
    const rejected = new Map<string, string>();
    const events = listed.filter(({ name, inputSchema }) => {
      const { valid, reason = 'invalid x-mcp-header' } = validateHeaderParams(inputSchema);
      if (valid) return true;
      console.warn(escapeControlCharacters(`[EventsClient] Rejecting event "${name}": ${reason}`));
      rejected.set(name, reason);
      return false;
    });
    this.rejected = rejected;
    this.definitions = new Map(events.map((definition) => [definition.name, definition]));
    this.toldTypes ??= canonicalJson(events);
    if (settings?.listChanged) void this.watchList();
    return events;
  }

  /** What the server announces for events, asked until it has said so once; undefined when the transport cannot tell. */
  private async serverSettings(): Promise<EventsServerSettings | undefined> {
    if (!this.transport.serverSettings) return undefined;
    this.settings ??= this.transport.serverSettings();
    let settings: EventsServerSettings | undefined;
    try {
      settings = await this.settings;
    } finally {
      if (!settings) this.settings = undefined;
    }
    if (!settings) throw new EventsNotSupportedError();
    return settings;
  }

  /** Listen for changes of the event types until `close()`, or until the server says that it does not tell them. */
  private async watchList(): Promise<void> {
    const { signal } = this.closing;
    const { transport, options } = this;
    if (!transport.watchList || !options.onListChanged || this.isWatching || signal.aborted) return;
    this.isWatching = true;
    const { pollFloorMs = DEFAULT_POLL_FLOOR_MS } = options;
    let reading = Promise.resolve();
    let readIsDue = false;
    /** The list as it is now, asked for until the server gives it; undefined after `close()`, and from a server without events. */
    const listNow = async () => {
      for (let failures = 0; !signal.aborted; failures++) {
        try {
          return await this.list();
        } catch (error) {
          const isUnknown = error instanceof EventRequestError && error.rpcCode === METHOD_NOT_FOUND;
          if (isUnknown || error instanceof EventsNotSupportedError) return undefined;
          await sleep(retryDelayOf(pollFloorMs, failures), signal);
        }
      }
      return undefined;
    };
    const readList = async () => {
      readIsDue = false;
      const events = await listNow();
      if (!events) return;
      const types = canonicalJson(events);
      if (types !== this.toldTypes && !signal.aborted) {
        this.toldTypes = types;
        options.onListChanged?.(events);
      }
      await sleep(pollFloorMs, signal);
    };
    /** Changes that come while a read waits for its turn are in what it reads. */
    const readAgain = () => {
      this.definitions = undefined;
      if (readIsDue) return;
      readIsDue = true;
      reading = reading.then(readList).catch(() => undefined);
    };
    let failures = 0;
    while (!signal.aborted) {
      const startedAt = Date.now();
      try {
        await transport.watchList(readAgain, signal);
      } catch (error) {
        if (error instanceof EventRequestError && error.rpcCode === METHOD_NOT_FOUND) return;
      }
      if (Date.now() - startedAt > MAX_RETRY_DELAY_MS) failures = 0;
      await sleep(retryDelayOf(pollFloorMs, failures++), signal);
    }
  }

  /** Subscribe to an event; resolves once the server accepted the subscription, rejects when it refuses it. */
  async subscribe(
    name: string,
    args: Record<string, unknown> = {},
    options: EventSubscribeOptions = {},
  ): Promise<EventSubscription> {
    const mode = await this.modeFor(name, options.delivery);
    const storedCursor = await this.cursorStore.get(canonicalJson({ name, arguments: args }));
    if (this.closing.signal.aborted) {
      throw new PublicMcpError('This events client is closed. Make a new one', 'EVENTS_CLIENT_CLOSED', 400);
    }
    const subscription = new ClientEventSubscription({
      transport: this.transport,
      cursorStore: this.cursorStore,
      pollFloorMs: this.options.pollFloorMs ?? DEFAULT_POLL_FLOOR_MS,
      heartbeatMs: this.options.heartbeatMs,
      heartbeatTimeoutMs: this.options.heartbeatTimeoutMs,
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

  /** End the client: cancel every subscription it holds, stop listening, and take no new one. */
  async close(): Promise<void> {
    this.closing.abort();
    await Promise.all([...this.subscriptions].map((subscription) => subscription.cancel()));
  }

  /** The delivery mode of a new subscription: the forced one, or the first the event offers and this client can use. */
  private async modeFor(name: string, forced: EventDeliveryMode | undefined): Promise<EventDeliveryMode> {
    const usable: EventDeliveryMode[] = [];
    if (this.options.webhook) usable.push('webhook');
    if (this.transport.openStream) usable.push('push');
    usable.push('poll');
    // A name the last list did not have may be new
    if (!this.definitions?.has(name)) await this.list();
    const reason = this.rejected.get(name);
    if (reason) {
      throw new PublicMcpError(`Event "${name}" cannot be used: ${reason}`, 'EVENT_DEFINITION_INVALID', 400);
    }
    const offered = this.definitions?.get(name)?.delivery ?? usable;
    const mode = forced ?? usable.find((candidate) => offered.includes(candidate));
    if (!mode || !usable.includes(mode) || !offered.includes(mode)) {
      throw new NoCompatibleDeliveryModeError(name, offered, usable);
    }
    return mode;
  }
}
