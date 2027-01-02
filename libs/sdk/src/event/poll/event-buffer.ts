import type { EventOccurrence } from '@frontmcp/protocol';
import { randomUUID } from '@frontmcp/utils';

import { type EventAudience, type EventSubscriber } from '../../common';
import { isInAudience } from '../../common/utils/audience.utils';
import { bootIdOf, bufferCursorOf, CURSOR_SEPARATOR } from '../../common/utils/event-buffer-cursor.utils';

/** A published occurrence as the buffer keeps it, with what decides who may read it. */
export interface BufferedEvent {
  /** Its position: every occurrence the server publishes gets the next one. */
  sequence: number;
  /** When it was published, in Unix milliseconds. */
  publishedAt: number;
  occurrence: EventOccurrence;
  audience?: EventAudience;
  /** Set by a targeted publish: only that subscription reads it. */
  subscriptionId?: string;
  /** Who published it, as `append()` was told. */
  publisher?: string;
}

export interface EventBufferOptions {
  /** `events.buffer.maxAgeMs`. */
  maxAgeMs: number;
  /** `events.buffer.maxEvents`, per event: all tenants and publishers together. */
  maxEvents: number;
}

/** What a read from a cursor gives: the occurrences after it that are still kept, in order. */
export interface EventBufferRead {
  events: BufferedEvent[];
  /** True when occurrences after the cursor are gone, or the cursor is not one of this process. */
  truncated: boolean;
}

/** The occurrences of one publisher for one tenant, oldest first. */
interface EventShare {
  publisher?: string;
  tenantId: EventAudience['tenantId'];
  events: BufferedEvent[];
  /** The position of the newest occurrence this share dropped. */
  droppedThrough: number;
}

/** The occurrences of one event, by who published them and for which tenant. */
interface EventRing {
  shares: Map<string, EventShare>;
  /** How many occurrences the shares hold together. */
  size: number;
  /** The position of the newest occurrence dropped by a share that is no longer remembered. */
  droppedThrough: number;
}

/** How many empty shares an event remembers, to tell their readers apart from those who missed nothing. */
const MAX_EMPTY_SHARES = 1000;

/**
 * The recent occurrences of each event, kept in memory for `events/poll`. A cursor is `<bootId>.<sequence>`: it names
 * a position in this process only, so after a restart every cursor reads as a gap.
 *
 * An event that is published more than `maxEvents` times drops the oldest occurrence of whoever holds the most of its
 * buffer: the publisher with the most, counted once for all the tenants it publishes for, and of its occurrences those
 * of the tenant with the most. So who publishes a lot drops its own occurrences before those of the others.
 */
export class EventBuffer {
  private readonly bootId: string;
  private readonly rings = new Map<string, EventRing>();
  private sequence = 0;

  /** Takes the age and count limits, and draws the boot id that this process's cursors carry. */
  constructor(private readonly options: EventBufferOptions) {
    this.bootId = bootIdOf(randomUUID());
  }

  /**
   * Keep a published occurrence, and drop what its event's ring no longer holds. `publisher` names who published it: its
   * tenant, or itself when it has none.
   */
  append(
    occurrence: EventOccurrence,
    audience?: EventAudience,
    subscriptionId?: string,
    publisher?: string,
  ): BufferedEvent {
    const now = Date.now();
    this.sequence += 1;
    const buffered: BufferedEvent = {
      sequence: this.sequence,
      publishedAt: now,
      occurrence,
      audience,
      subscriptionId,
      publisher,
    };
    const ring = this.ringOf(occurrence.name);
    this.shareOf(ring, buffered).events.push(buffered);
    ring.size += 1;
    this.prune(ring, now);
    return buffered;
  }

  /** The cursor of the current position: a later read from it gives what is published from now on. */
  currentCursor(): string {
    return this.cursorAt(this.sequence);
  }

  /** The sequence of the last occurrence appended, of any event; 0 before the first. */
  currentSequence(): number {
    return this.sequence;
  }

  /** The cursor of a position: a read from it gives the occurrences after that position. */
  cursorAt(sequence: number): string {
    return bufferCursorOf(this.bootId, sequence);
  }

  /**
   * The occurrences of an event after a cursor. A cursor this process cannot place reads as a gap, from now. With
   * `reader`, only dropped occurrences that could be for its tenant count as a gap.
   */
  read(eventName: string, cursor: string, reader?: EventSubscriber): EventBufferRead {
    const ring = this.ringOf(eventName);
    this.prune(ring, Date.now());
    const position = this.positionOf(cursor);
    if (position === undefined) return { events: [], truncated: true };
    let truncated = position < ring.droppedThrough;
    const events: BufferedEvent[] = [];
    for (const { events: kept, tenantId, droppedThrough } of ring.shares.values()) {
      for (const buffered of kept) if (buffered.sequence > position) events.push(buffered);
      if (position < droppedThrough && (!reader || isInAudience({ tenantId }, reader))) truncated = true;
    }
    return { events: events.sort((a, b) => a.sequence - b.sequence), truncated };
  }

  /** The position a cursor names, when this process issued a cursor of that shape and has reached it. */
  private positionOf(cursor: string): number | undefined {
    const [bootId, position, ...rest] = cursor.split(CURSOR_SEPARATOR);
    const sequence = Number(position);
    const isPosition = Number.isSafeInteger(sequence) && sequence >= 0 && String(sequence) === position;
    if (bootId !== this.bootId || !isPosition || rest.length > 0 || sequence > this.sequence) return undefined;
    return sequence;
  }

  /** The ring of an event, made on first use. */
  private ringOf(eventName: string): EventRing {
    let ring = this.rings.get(eventName);
    if (!ring) {
      ring = { shares: new Map(), size: 0, droppedThrough: 0 };
      this.rings.set(eventName, ring);
    }
    return ring;
  }

  /** The share of a ring an occurrence counts in, made on first use. */
  private shareOf(ring: EventRing, { audience, publisher }: BufferedEvent): EventShare {
    const key = JSON.stringify([publisher, [audience?.tenantId].flat().sort()]);
    let share = ring.shares.get(key);
    if (!share) {
      share = { publisher, tenantId: audience?.tenantId, events: [], droppedThrough: 0 };
      ring.shares.set(key, share);
    }
    return share;
  }

  /** Drop the occurrences that are too old or too many, remembering how far each share was cut. */
  private prune(ring: EventRing, now: number): void {
    const oldestKept = now - this.options.maxAgeMs;
    for (const share of ring.shares.values()) {
      const kept = share.events.findIndex((buffered) => buffered.publishedAt >= oldestKept);
      this.drop(ring, share, kept === -1 ? share.events.length : kept);
    }
    while (ring.size > this.options.maxEvents) this.drop(ring, largestShare(ring), 1);
    this.forgetEmptyShares(ring);
  }

  /** Drop the oldest occurrences of a share. */
  private drop(ring: EventRing, share: EventShare, count: number): void {
    if (count === 0) return;
    share.droppedThrough = share.events[count - 1].sequence;
    share.events.splice(0, count);
    ring.size -= count;
  }

  /** Forget the longest empty shares past the limit: what they dropped is a gap for every reader from then on. */
  private forgetEmptyShares(ring: EventRing): void {
    if (ring.shares.size <= MAX_EMPTY_SHARES) return;
    const empty = [...ring.shares].filter(([, share]) => share.events.length === 0);
    empty.sort(([, a], [, b]) => a.droppedThrough - b.droppedThrough);
    for (const [key, share] of empty.slice(0, Math.max(0, empty.length - MAX_EMPTY_SHARES))) {
      ring.droppedThrough = Math.max(ring.droppedThrough, share.droppedThrough);
      ring.shares.delete(key);
    }
  }
}

/** What a publisher, or one of its shares, holds of a buffer: how many occurrences, and the position of the oldest. */
interface Held {
  size: number;
  oldest: number;
}

/** The share to drop from: of the publisher that holds the most occurrences, the one with the most. Reads each once. */
function largestShare({ shares }: EventRing): EventShare {
  const publishers = new Map<string | undefined, Held & { largest: EventShare }>();
  for (const share of shares.values()) {
    if (share.events.length === 0) continue;
    const held = heldBy(share);
    const publisher = publishers.get(share.publisher);
    if (!publisher) {
      publishers.set(share.publisher, { ...held, largest: share });
      continue;
    }
    publisher.size += held.size;
    publisher.oldest = Math.min(publisher.oldest, held.oldest);
    if (holdsMore(held, heldBy(publisher.largest))) publisher.largest = share;
  }
  return [...publishers.values()].reduce((most, other) => (holdsMore(other, most) ? other : most)).largest;
}

function heldBy({ events }: EventShare): Held {
  return { size: events.length, oldest: events[0].sequence };
}

/** Whether `a` holds more occurrences than `b`, or as many with an older one. */
function holdsMore(a: Held, b: Held): boolean {
  return a.size > b.size || (a.size === b.size && a.oldest < b.oldest);
}
