import { EventOccurrenceSchema, type EventOccurrence } from '@frontmcp/protocol';
import { randomUUID, runEach, startOutsideRequest, type NamespacedStorage } from '@frontmcp/utils';

import { type EventAudience, type FrontMcpLogger } from '../../common';
import { type ChangeHub } from '../../notification/change-hub';
import { outlasts } from '../../provider/provider.lifecycle';
import { heldSubscriptionInfoOf, type EventStreamSubscriptionInfo } from '../event-subscription-info';
import { EventBuffer, type BufferedEvent } from '../poll/event-buffer';
import { type EventStream } from './event-stream';

export interface EventStreamsOptions {
  buffer: EventBuffer;
  /** `events.subscriptions.maxPerPrincipal`: how many streams one caller may hold open. */
  maxPerPrincipal: number;
  /** A storage with pub/sub carries published occurrences to the streams other processes hold. */
  storage?: NamespacedStorage;
  /** Where each stream is open in a place of its own: carries published occurrences to every one of them. */
  changes?: ChangeHub;
  logger: FrontMcpLogger;
}

/** What one process tells the others about an occurrence it published. */
interface RelayedOccurrence {
  origin: string;
  occurrence: EventOccurrence;
  audience?: EventAudience;
  subscriptionId?: string;
  publisher?: string;
}

/** The pub/sub channel published occurrences are relayed on. */
export const EVENT_RELAY_CHANNEL = 'occurrences';
/** How many streams one process holds open, for all callers together. */
export const MAX_OPEN_STREAMS = 10_000;
/** How long a publish waits for the hub to take its event; the platform keeps the rest of the way alive. */
const HUB_TAKES_WITHIN_MS = 2_000;

/** The open `events/stream` requests of a server: what is published reaches each stream of its event. */
export class EventStreams {
  /** The streams that receive what is published, by event name. */
  private readonly streams = new Map<string, Set<EventStream>>();
  /** Every stream counted against the limits, including one still opening. */
  private readonly held = new Set<EventStream>();
  private readonly nodeId: string;
  private readonly logger: FrontMcpLogger;
  private stopRelay?: () => Promise<void> | void;

  /** Takes the buffer, the per-caller limit and the relay storage; draws the id this process relays as. */
  constructor(private readonly options: EventStreamsOptions) {
    this.nodeId = randomUUID();
    this.logger = options.logger.child('EventStreams');
  }

  /** Whether occurrences reach the streams of other processes. */
  get isRelayed(): boolean {
    return this.options.changes !== undefined || this.options.storage?.supportsPubSub() === true;
  }

  /** How many streams are open or opening. */
  get size(): number {
    return this.held.size;
  }

  /** The streams this process holds open or is opening, of every event or of one. */
  list(eventName?: string): EventStreamSubscriptionInfo[] {
    const listed: EventStreamSubscriptionInfo[] = [];
    for (const stream of this.held) {
      if (stream.isClosed || (eventName !== undefined && stream.eventName !== eventName)) continue;
      listed.push({
        ...heldSubscriptionInfoOf(stream.subscription, stream.principalKey, stream.arguments),
        mode: 'push',
      });
    }
    return listed;
  }

  /** Listen for the occurrences other processes publish, when the storage can carry them. */
  async start(): Promise<void> {
    const { storage, changes } = this.options;
    if (!storage || changes || !this.isRelayed) return;
    this.stopRelay = await storage.subscribe(EVENT_RELAY_CHANNEL, (message) => this.receive(message));
  }

  /** Stop listening and end every open stream. */
  async stop(): Promise<void> {
    await this.stopRelay?.();
    this.stopRelay = undefined;
    for (const stream of [...this.held]) stream.close();
  }

  /**
   * Whether one more stream exceeds what one reader may hold (an owner, or an anonymous session: see
   * `EventReader.quotaKey`), or the process.
   */
  isFull(quotaKey: string | undefined): boolean {
    if (this.held.size >= MAX_OPEN_STREAMS) return true;
    let heldByReader = 0;
    for (const stream of this.held) {
      if (stream.quotaKey === quotaKey) heldByReader += 1;
    }
    return heldByReader >= this.options.maxPerPrincipal;
  }

  /** Count a stream against the limits before it opens; false, and nothing counted, when it would exceed one. */
  reserve(stream: EventStream): boolean {
    if (this.held.has(stream)) return true;
    if (this.isFull(stream.quotaKey)) return false;
    this.hold(stream);
    return true;
  }

  /**
   * What a new stream of published events replays from. With a hub it is empty and of that stream alone, so every cursor
   * reads as a gap: no place keeps what is published while the reader has no stream there.
   */
  replayBuffer(): EventBuffer {
    return this.options.changes ? new EventBuffer({ maxAgeMs: 0, maxEvents: 0 }) : this.options.buffer;
  }

  /**
   * Deliver what is published to a stream, for as long as it is open. Resolves once nothing passes it by: to false when
   * its reader holds as many streams as it may in all places together. There, `caller` names an anonymous reader.
   */
  async add(stream: EventStream, caller = 'anonymous'): Promise<boolean> {
    this.hold(stream);
    if (stream.isClosed) return true;
    const { changes } = this.options;
    if (changes) return this.follow(stream, changes, stream.quotaKey ?? caller);
    const streams = this.streams.get(stream.eventName) ?? new Set<EventStream>();
    this.streams.set(stream.eventName, streams);
    streams.add(stream);
    return true;
  }

  /** Have the hub tell the stream itself, so that no publisher writes on the stream of another request. */
  private follow(stream: EventStream, changes: ChangeHub, holder: string): Promise<boolean> {
    const share = { holder: `events:${holder}`, max: this.options.maxPerPrincipal };
    const start = (work: () => Promise<void>) =>
      startOutsideRequest(work).catch((error: unknown) =>
        this.logger.warn('What the hub said was not told on a stream', error),
      );
    // Counted as they arrive: events of two places overtake each other on their way, and an `eventId` may come twice
    let arrived = 0;
    const listener = changes.listen(
      share,
      (change) => {
        if (change.kind !== 'event' || change.event.occurrence.name !== stream.eventName) return;
        arrived += 1;
        const buffered: BufferedEvent = { ...change.event, sequence: arrived, publishedAt: Date.now() };
        void start(() => stream.offerFromElsewhere(buffered));
      },
      () => void start(() => stream.reportGap()),
    );
    stream.onClose(listener.stop);
    return listener.connected;
  }

  /** Count a stream until it closes. */
  private hold(stream: EventStream): void {
    if (this.held.has(stream) || stream.isClosed) return;
    this.held.add(stream);
    stream.onClose(() => {
      this.held.delete(stream);
      this.streams.get(stream.eventName)?.delete(stream);
    });
  }

  /** Deliver an occurrence this process published to its streams, and relay it to the other processes. */
  async publish(buffered: BufferedEvent): Promise<void> {
    const { storage, changes } = this.options;
    const { occurrence, audience, subscriptionId, publisher } = buffered;
    if (changes) {
      const event = { occurrence, audience, subscriptionId };
      await outlasts(() => changes.publish({ kind: 'event', event }), HUB_TAKES_WITHIN_MS);
      return;
    }
    await this.deliver(buffered, (stream) => stream.offer(buffered));
    if (!storage || !this.isRelayed) return;
    const relayed: RelayedOccurrence = { origin: this.nodeId, occurrence, audience, subscriptionId, publisher };
    try {
      await storage.publish(EVENT_RELAY_CHANNEL, JSON.stringify(relayed));
    } catch (error) {
      this.logger.warn(`Event "${occurrence.name}" was not relayed to the other processes`, error);
    }
  }

  /** Offer an occurrence to every open stream of its event. */
  private async deliver({ occurrence }: BufferedEvent, offerTo: (stream: EventStream) => Promise<void>): Promise<void> {
    const streams = this.streams.get(occurrence.name);
    if (!streams) return;
    await runEach(streams, offerTo);
  }

  /** Take an occurrence another process published: keep it in this process's buffer and deliver it here. */
  private receive(message: string): void {
    const relayed = parseRelayed(message);
    if (!relayed || relayed.origin === this.nodeId) return;
    // Kept once it has its turn: a stream takes events in the order of the buffer only
    startOutsideRequest(() => {
      const { occurrence, audience, subscriptionId, publisher } = relayed;
      const buffered = this.options.buffer.append(occurrence, audience, subscriptionId, publisher);
      return this.deliver(buffered, (stream) => stream.offerFromElsewhere(buffered));
    }).catch((error: unknown) => this.logger.warn('A relayed event was not delivered', error));
  }
}

/** A relayed message as an occurrence to deliver; undefined for anything that is not one. */
function parseRelayed(message: string): RelayedOccurrence | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const { origin, occurrence, audience, subscriptionId, publisher } = parsed as Record<string, unknown>;
  const checked = EventOccurrenceSchema.safeParse(occurrence);
  if (typeof origin !== 'string' || !checked.success) return undefined;
  if (subscriptionId !== undefined && typeof subscriptionId !== 'string') return undefined;
  if (audience !== undefined && (typeof audience !== 'object' || audience === null)) return undefined;
  return {
    origin,
    occurrence: checked.data,
    audience: audience as EventAudience | undefined,
    subscriptionId,
    publisher: typeof publisher === 'string' ? publisher : undefined,
  };
}
