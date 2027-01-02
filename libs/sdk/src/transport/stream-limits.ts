import { isEdgeRuntime } from '@frontmcp/utils';

import { type ServerResponse } from '../common';
import { StreamNotReadError } from '../errors/transport.errors';

/** What may wait for the reader of a server-sent stream, unless `transport.sse.maxUnsentBytes` says otherwise: 4 MiB. */
export const DEFAULT_MAX_UNSENT_BYTES = 4 * 1024 * 1024;
/** How long a stream may wait for its reader, unless `transport.sse.stallTimeoutMs` says otherwise: 5 minutes. */
export const DEFAULT_STALL_TIMEOUT_MS = 5 * 60 * 1000;
/** What a reader takes at least while something waits, unless `transport.sse.minBytesPerSecond` says otherwise: 8 KiB. */
export const DEFAULT_MIN_BYTES_PER_SECOND = 8 * 1024;
/** What may wait for the readers of all streams, unless `transport.sse.maxUnsentBytesTotal` says otherwise: 256 MiB. */
export const DEFAULT_MAX_UNSENT_BYTES_TOTAL = 256 * 1024 * 1024;
/** The same on an edge runtime, where a Worker has 128 MiB for everything: 32 MiB. */
export const DEFAULT_MAX_UNSENT_BYTES_TOTAL_EDGE = 32 * 1024 * 1024;
/** How many messages may wait for the reader of a stream, however small they are. */
export const MAX_UNSENT_MESSAGES = 10_000;
/** How long a client may take nothing while more waits than a stream may keep: 30 seconds, or the stall time if less. */
export const FULL_STREAM_GRACE_MS = 30_000;
/** How many stall times a message may wait to be among `maxUnsentBytes`: an hour by default. */
export const STALL_TIMES_WITHOUT_ROOM = 12;
/** How long a client takes nothing before its stream is among the first to end for the others. */
const RESTING_MS = 10_000;
/** Below this, a client counts as slow when a stream has to end for the others. */
const SLOW_BYTES_PER_SECOND = 2 * DEFAULT_MIN_BYTES_PER_SECOND;
/** How long a client takes nothing, with half of what a stream may keep waiting, before it counts as behind. */
const BEHIND_AFTER_MS = 1_000;
/** How much of a message is handed on at a time, so that the progress of a client inside a large one shows. */
const PIECE_BYTES = 64 * 1024;
/** The longest delay a timer keeps. */
const MAX_TIMER_MS = 2_147_483_647;

/** What a server-sent stream keeps for a client that does not read it, or reads it very slowly. */
export interface StreamLimits {
  /** The bytes that may wait behind the message being sent, unless the client takes them; `Infinity` for no limit. */
  maxUnsentBytes: number;
  /** The milliseconds the client may take nothing while something waits; `0` for no limit. */
  stallTimeoutMs: number;
  /** What the client takes on average, over each stall time in which something waits; `0` or none for no limit. */
  minBytesPerSecond?: number;
  /** The bytes that may wait over all streams of the process; `Infinity` or none for no limit. */
  maxUnsentBytesTotal?: number;
}

/** The limits of `transport.sse` for a stream of the server. */
export function streamLimitsOf(
  transport:
    | {
        sse?: {
          maxUnsentBytes?: number | false;
          stallTimeoutMs?: number | false;
          minBytesPerSecond?: number | false;
          maxUnsentBytesTotal?: number | false;
        };
      }
    | undefined,
): Required<StreamLimits> {
  const {
    maxUnsentBytes = DEFAULT_MAX_UNSENT_BYTES,
    stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
    minBytesPerSecond = DEFAULT_MIN_BYTES_PER_SECOND,
    maxUnsentBytesTotal = isEdgeRuntime() ? DEFAULT_MAX_UNSENT_BYTES_TOTAL_EDGE : DEFAULT_MAX_UNSENT_BYTES_TOTAL,
  } = transport?.sse ?? {};
  return {
    maxUnsentBytes: maxUnsentBytes === false ? Infinity : maxUnsentBytes,
    stallTimeoutMs: stallTimeoutMs === false ? 0 : stallTimeoutMs,
    minBytesPerSecond: minBytesPerSecond === false ? 0 : minBytesPerSecond,
    maxUnsentBytesTotal: maxUnsentBytesTotal === false ? Infinity : maxUnsentBytesTotal,
  };
}

/** The streams of this process that keep something for their client, and the bytes they keep together. */
const keeping = new Set<UnsentShare>();
let keptTogether = 0;

/**
 * What one stream keeps for its client, counted together with every other stream of the process. Once all of them keep
 * more than `maxTotal`, streams let go of what they keep until they do not, in this order:
 *
 * 1. those whose client took nothing for {@link RESTING_MS}, the longest rest and the most kept first;
 * 2. those whose client is slow, the most kept first;
 * 3. those whose client took nothing for a second, by that rest and by what they keep for what it took;
 * 4. the others, the most kept for what their client took first.
 *
 * A client that waits for what the server holds back is among the others, for as long as `isHeldBack` tells so.
 *
 * A stream that keeps more than `maxTotal` alone is the one that lets go.
 */
export class UnsentShare {
  private kept = 0;
  /** Since when it keeps something, what the client took since then, and when it last did. */
  private keptSince = 0;
  private taken = 0;
  private lastTakenAt = 0;

  constructor(
    private readonly maxTotal: number,
    /** Called when the stream lets go of what it keeps, for the others. Nothing of it is counted any more then. */
    private readonly letGo: () => void,
    /** Whether the client waits for what the server holds back, for no longer than it may rest itself. */
    private readonly isHeldBack: () => boolean = () => false,
  ) {}

  /** Keeps `bytes` more; false when this stream is the one that lets go, which is not told then. */
  add(bytes: number): boolean {
    if (this.kept === 0) {
      this.keptSince = this.lastTakenAt = Date.now();
      this.taken = 0;
    }
    this.count(bytes);
    if (keptTogether <= this.maxTotal) return true;
    if (this.kept > this.maxTotal) {
      this.clear();
      return false;
    }
    let isKept = true;
    while (keptTogether > this.maxTotal) {
      const first = firstToLetGo();
      if (!first) break;
      first.clear();
      if (first === this) isKept = false;
      else first.letGo();
    }
    return isKept;
  }

  /** `bytes` are kept no longer. */
  release(bytes: number): void {
    this.count(-Math.min(bytes, this.kept));
  }

  /** The client took `bytes`. */
  noteTaken(bytes: number): void {
    this.lastTakenAt = Date.now();
    this.taken += bytes;
  }

  clear(): void {
    this.count(-this.kept);
  }

  /** When the client last took something, or something began to wait for it. */
  get takenAt(): number {
    return this.lastTakenAt;
  }

  /** Whether all streams together keep half of what they may, and the client of this one took nothing for a second. */
  get isInTheWay(): boolean {
    return this.kept > 0 && keptTogether * 2 >= this.maxTotal && Date.now() - this.lastTakenAt >= BEHIND_AFTER_MS;
  }

  /** Where the stream is in the order above: its group, then its place in it. Higher lets go first. */
  placeAt(now: number): [group: number, place: number] {
    if (this.isHeldBack()) return [0, this.kept / (this.taken + PIECE_BYTES)];
    const restedMs = now - this.lastTakenAt;
    if (restedMs >= RESTING_MS) return [3, restedMs * this.kept];
    const keptMs = now - this.keptSince;
    // (What was handed on last may be on its way)
    const takenOrSent = this.taken + PIECE_BYTES;
    const isSlow = keptMs >= RESTING_MS && (takenOrSent * 1_000) / keptMs < SLOW_BYTES_PER_SECOND;
    if (isSlow) return [2, this.kept];
    const isResting = restedMs >= BEHIND_AFTER_MS;
    return isResting ? [1, (restedMs * this.kept) / takenOrSent] : [0, this.kept / takenOrSent];
  }

  private count(bytes: number): void {
    this.kept += bytes;
    // Without a limit, a stream is neither counted with the others nor ended for them
    if (this.maxTotal === Infinity) return;
    keptTogether += bytes;
    if (this.kept > 0) keeping.add(this);
    else keeping.delete(this);
  }
}

function firstToLetGo(): UnsentShare | undefined {
  const now = Date.now();
  let first: { share: UnsentShare; place: [number, number] } | undefined;
  for (const share of keeping) {
    const place = share.placeAt(now);
    const isBefore = !first || place[0] > first.place[0] || (place[0] === first.place[0] && place[1] > first.place[1]);
    if (isBefore) first = { share, place };
  }
  return first?.share;
}

/**
 * Counts what a stream keeps for its client, and tells when the client does not read. Several large answers can be ready
 * in one moment, so what waits may pass `maxUnsentBytes`; what counts is what the client takes of it over time. It does
 * not read when:
 *
 * - it takes nothing for `stallTimeoutMs` while something waits, or for {@link FULL_STREAM_GRACE_MS} while more waits
 *   than `maxUnsentBytes`;
 * - something waits for all of `stallTimeoutMs` and it took less than `minBytesPerSecond` on average;
 * - a message waits for {@link STALL_TIMES_WITHOUT_ROOM} times `stallTimeoutMs` to be among the `maxUnsentBytes`.
 *
 * The oldest message is the one being sent. It does not count towards `maxUnsentBytes`, so one of any size gets through.
 * All of them count towards what the streams of the process keep together ({@link UnsentShare}).
 */
export class UnsentMessages {
  /** The size of each message, what is left of it, and since when it waits. */
  private readonly waiting: Array<{ size: number; bytes: number; since: number }> = [];
  /** The bytes of every message but the oldest. */
  private bytesBehind = 0;
  /** How many messages behind the oldest are within `maxUnsentBytes`, and their bytes. */
  private roomFor = { count: 0, bytes: 0 };
  private readonly share: UnsentShare;
  /** What the client took in the stall time that began `since`. */
  private taken = { since: 0, bytes: 0 };
  private timer?: ReturnType<typeof setTimeout>;
  private timerEndsAt = Infinity;

  constructor(
    private readonly limits: StreamLimits,
    /** Called once the client does not read, or its stream ends for the others. Nothing is counted any more then. */
    private readonly onUnread: () => void,
  ) {
    this.share = new UnsentShare(limits.maxUnsentBytesTotal ?? Infinity, () => this.giveUp());
  }

  /**
   * Adds a message; false past {@link MAX_UNSENT_MESSAGES}, or when this stream is the one to end for the others. The
   * message is not added then, and `onUnread` not called.
   */
  add(bytes: number): boolean {
    if (this.waiting.length >= MAX_UNSENT_MESSAGES) return false;
    const now = Date.now();
    if (this.waiting.length === 0) this.taken = { since: now, bytes: 0 };
    if (!this.share.add(bytes)) {
      this.clear();
      return false;
    }
    if (this.waiting.length > 0) this.bytesBehind += bytes;
    this.waiting.push({ size: bytes, bytes, since: now });
    this.makeRoom();
    this.watch();
    return true;
  }

  /** The client took `bytes` of the oldest message, or all that is left of it. */
  take(bytes = Infinity): void {
    const oldest = this.waiting.at(0);
    if (!oldest) return;
    this.noteProgress(Math.min(bytes, oldest.bytes));
    this.release(bytes);
  }

  /** `bytes` of the oldest message, or all that is left of it, are handed on: what the client takes is told apart. */
  release(bytes = Infinity): void {
    const oldest = this.waiting.at(0);
    if (!oldest) return;
    oldest.bytes -= bytes;
    if (oldest.bytes <= 0) {
      // (A message is kept whole until the last of it is handed on)
      this.share.release(oldest.size);
      this.waiting.shift();
      const next = this.waiting.at(0)?.bytes ?? 0;
      this.bytesBehind -= next;
      if (this.roomFor.count > 0) this.roomFor = { count: this.roomFor.count - 1, bytes: this.roomFor.bytes - next };
      this.makeRoom();
    }
    this.watch();
  }

  /** The client took `bytes`, of this message or an earlier one. */
  noteProgress(bytes: number): void {
    this.share.noteTaken(bytes);
    this.taken.bytes += bytes;
    // Enough for this stall time: the next one begins
    if (this.taken.bytes >= this.leastPerStallTime) this.taken = { since: Date.now(), bytes: 0 };
  }

  /**
   * Whether a further answer should not be added: more waits than the stream may keep, or half of it does (or all
   * streams keep half of what they may together) and the client took nothing for a second.
   */
  get isBehind(): boolean {
    if (this.firstWithoutRoom) return true;
    const isHalfFull =
      this.bytesBehind * 2 >= this.limits.maxUnsentBytes || this.waiting.length * 2 >= MAX_UNSENT_MESSAGES;
    return (isHalfFull && Date.now() - this.share.takenAt >= BEHIND_AFTER_MS) || this.share.isInTheWay;
  }

  clear(): void {
    this.waiting.length = 0;
    this.bytesBehind = 0;
    this.roomFor = { count: 0, bytes: 0 };
    this.share.clear();
    this.watch();
  }

  private giveUp(): void {
    this.clear();
    this.onUnread();
  }

  /** The stall time, or its default when there is none: what the client takes is counted over it. */
  private get countedMs(): number {
    return this.limits.stallTimeoutMs > 0 ? this.limits.stallTimeoutMs : DEFAULT_STALL_TIMEOUT_MS;
  }

  private get leastPerStallTime(): number {
    return ((this.limits.minBytesPerSecond ?? 0) * this.countedMs) / 1_000;
  }

  private get firstWithoutRoom(): { since: number } | undefined {
    return this.waiting.at(1 + this.roomFor.count);
  }

  private makeRoom(): void {
    for (let next = this.waiting.at(1 + this.roomFor.count); next; next = this.waiting.at(1 + this.roomFor.count)) {
      const bytes = this.roomFor.bytes + next.bytes;
      if (bytes > this.limits.maxUnsentBytes) return;
      this.roomFor = { count: this.roomFor.count + 1, bytes };
    }
  }

  /** When the client counts as one that does not read, unless it takes enough first. */
  private get endsAt(): number {
    if (this.waiting.length === 0) return Infinity;
    const stallMs = this.limits.stallTimeoutMs > 0 ? this.limits.stallTimeoutMs : Infinity;
    const held = this.firstWithoutRoom;
    return Math.min(
      this.share.takenAt + (held ? Math.min(stallMs, FULL_STREAM_GRACE_MS) : stallMs),
      this.leastPerStallTime > 0 ? this.taken.since + this.countedMs : Infinity,
      held ? held.since + stallMs * STALL_TIMES_WITHOUT_ROOM : Infinity,
    );
  }

  /** One timer, which looks again when something was taken in the meantime. */
  private watch(): void {
    const { endsAt } = this;
    if (endsAt === Infinity) {
      clearTimeout(this.timer);
      this.timerEndsAt = Infinity;
      return;
    }
    if (endsAt >= this.timerEndsAt) return;
    clearTimeout(this.timer);
    const left = endsAt - Date.now();
    this.timerEndsAt = endsAt;
    this.timer = setTimeout(
      () => {
        this.timerEndsAt = Infinity;
        if (Date.now() < this.endsAt) return this.watch();
        this.giveUp();
      },
      Math.min(Math.max(left, 0), MAX_TIMER_MS),
    );
    this.timer.unref?.();
  }
}

/** `message` in the pieces it is handed on in. */
export function* piecesOf(message: Uint8Array): Generator<Uint8Array, void, undefined> {
  for (let at = 0; at === 0 || at < message.byteLength; at += PIECE_BYTES) {
    yield message.byteLength > PIECE_BYTES ? message.subarray(at, at + PIECE_BYTES) : message;
  }
}

/** The response of a Node host, as a stream writes to it. */
interface WritableResponse {
  write(chunk: Uint8Array | string): unknown;
  end(): unknown;
  once?(event: 'drain', listener: () => void): unknown;
}

/**
 * Writes messages to a Node host's response in order, and a large one in pieces: each once the connection took the one
 * before. What waits is counted here, so a client that reads is told from one that does not.
 */
export class PacedWriter {
  private readonly messages: Array<Uint8Array | string> = [];
  private readonly unsent: UnsentMessages;
  /** What is left to write of the oldest message, while it is written in pieces. */
  private pieces?: Iterator<Uint8Array, void>;
  /** The connection has not taken the last piece yet, which counts as waiting until then. */
  private isFull = false;
  private isEnding = false;

  constructor(
    private readonly response: WritableResponse,
    limits: StreamLimits,
    /** Called once the client does not read. What waits is let go then. */
    onUnread: () => void,
  ) {
    this.unsent = new UnsentMessages(limits, () => {
      this.clear();
      onUnread();
    });
  }

  /** Writes a message once those before it are; false as {@link UnsentMessages.add} tells, and it is not written. */
  write(message: Uint8Array | string): boolean {
    const bytes = typeof message === 'string' ? Buffer.byteLength(message) : message.byteLength;
    if (!this.unsent.add(bytes)) {
      this.clear();
      return false;
    }
    this.messages.push(message);
    this.writeOn();
    return true;
  }

  /** Whether messages wait for the connection to take the one before. */
  get isWaiting(): boolean {
    return this.messages.length > 0;
  }

  /** See {@link UnsentMessages.isBehind}. */
  get isBehind(): boolean {
    return this.unsent.isBehind;
  }

  /** Ends the response after what waits, which its client still has to take in time. Nothing is written from then on. */
  end(): void {
    this.isEnding = true;
    this.writeOn();
  }

  /** Lets go of what waits. */
  clear(): void {
    this.messages.length = 0;
    this.pieces = undefined;
    this.unsent.clear();
  }

  private writeOn(): void {
    while (!this.isFull && this.messages.length > 0) {
      if (!this.pieces) {
        const [message] = this.messages;
        // A short text stays one: most messages are
        if (typeof message === 'string' && message.length * 3 <= PIECE_BYTES) {
          this.messages.shift();
          this.writeNow(message, Buffer.byteLength(message));
          continue;
        }
        const whole = typeof message === 'string' ? Buffer.from(message) : message;
        this.messages[0] = whole;
        this.pieces = piecesOf(whole);
      }
      const { done, value } = this.pieces.next();
      if (done || !value) {
        this.pieces = undefined;
        this.messages.shift();
      } else {
        this.writeNow(value, value.byteLength);
      }
    }
    if (this.isEnding && !this.isFull && this.messages.length === 0) {
      this.isEnding = false;
      this.response.end();
    }
  }

  private writeNow(chunk: Uint8Array | string, bytes: number): void {
    if (this.response.write(chunk) !== false || !this.response.once) return this.unsent.take(bytes);
    this.isFull = true;
    this.response.once('drain', () => {
      this.isFull = false;
      this.unsent.take(bytes);
      this.writeOn();
    });
  }
}

/** The bytes the connection of `response` took so far; undefined where the host does not tell. */
function bytesTakenBy(response: ServerResponse): number | undefined {
  const { socket } = response;
  if (typeof socket?.bytesWritten !== 'number' || typeof socket.writableLength !== 'number') return undefined;
  return socket.bytesWritten - socket.writableLength;
}

/**
 * Ends the response of a stream whose client took nothing for `stallTimeoutMs` while bytes wait for it. Only a Node
 * host's response tells what waits; on a web runtime the source of the stream keeps the time ({@link UnsentMessages}).
 */
export function endWhenStalled(response: unknown, { stallTimeoutMs }: StreamLimits): void {
  const host = (response ?? {}) as ServerResponse;
  if (stallTimeoutMs <= 0 || typeof host.writableLength !== 'number' || typeof host.once !== 'function') return;
  let taken = bytesTakenBy(host);
  let left = 0;
  let lastProgressAt = Date.now();
  const look = setInterval(
    () => {
      const takenNow = bytesTakenBy(host);
      const leftNow = host.writableLength;
      const isStalled = leftNow > 0 && (takenNow === undefined ? leftNow >= left && left > 0 : takenNow === taken);
      taken = takenNow;
      left = leftNow;
      if (!isStalled) lastProgressAt = Date.now();
      else if (Date.now() - lastProgressAt >= stallTimeoutMs) host.destroy();
    },
    Math.ceil(stallTimeoutMs / 4),
  );
  look.unref?.();
  host.once('close', () => clearInterval(look));
}

/**
 * `frames` in pieces, ended once the reader does not read, as {@link UnsentMessages} tells of the frame it is given: a
 * piece waits until the reader asks for the next one, on any host. `on.progress` is called with the bytes it took, and
 * `on.unread` once it does not read. Once `on.hasExpired` tells so, no further piece of a frame is handed on.
 */
export function endedWhenUnread(
  frames: AsyncIterable<Uint8Array>,
  limits: StreamLimits,
  on: { progress?: (bytes: number) => void; unread?: () => void; hasExpired?: () => boolean } = {},
): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      const source = frames[Symbol.asyncIterator]();
      let pieces: Iterator<Uint8Array, void> | undefined;
      let given = 0;
      let hasEnded = false;
      const end = async (): Promise<IteratorResult<Uint8Array>> => {
        hasEnded = true;
        pieces = undefined;
        unsent.clear();
        await source.return?.();
        return { value: undefined, done: true };
      };
      const giveUp = (): Promise<IteratorResult<Uint8Array>> => {
        const ended = end();
        on.unread?.();
        return ended;
      };
      const unsent = new UnsentMessages(limits, () => void giveUp().catch(() => undefined));
      const nextPiece = async (): Promise<IteratorResult<Uint8Array>> => {
        const piece = pieces?.next();
        if (piece && !piece.done) return on.hasExpired?.() ? end() : piece;
        const step = await source.next();
        if (step.done || hasEnded) return { value: undefined, done: true };
        if (!unsent.add(step.value.byteLength)) return giveUp();
        pieces = piecesOf(step.value);
        return pieces.next();
      };
      return {
        next: async () => {
          if (hasEnded) return { value: undefined, done: true };
          if (given > 0) {
            unsent.take(given);
            on.progress?.(given);
            given = 0;
          }
          const step = await nextPiece();
          if (!step.done) given = step.value.byteLength;
          return step;
        },
        return: end,
      };
    },
  };
}

/**
 * `body` read at once, kept for its reader and handed on in pieces. Once the reader does not read, as
 * {@link UnsentMessages} tells, `body` is cancelled, what waits is let go, the reader gets an error and `onUnread` is
 * called.
 */
export function withinStreamLimits(
  body: ReadableStream<Uint8Array>,
  limits: StreamLimits,
  onUnread?: () => void,
): ReadableStream<Uint8Array> {
  const source = body.getReader();
  const waiting: Uint8Array[] = [];
  let pieces: Iterator<Uint8Array, void> | undefined;
  let output: ReadableStreamDefaultController<Uint8Array>;
  let handOn: (() => void) | undefined;
  let hasEnded = false;
  let isOver = false;

  const end = (): void => {
    isOver = true;
    waiting.length = 0;
    pieces = undefined;
    unsent.clear();
  };
  const fail = (error: unknown): void => {
    if (isOver) return;
    end();
    output.error(error);
    handOn?.();
  };
  const giveUp = (): void => {
    if (isOver) return;
    fail(new StreamNotReadError());
    void source.cancel().catch(() => undefined);
    onUnread?.();
  };
  const unsent = new UnsentMessages(limits, giveUp);
  const readAll = async (): Promise<void> => {
    for (let step = await source.read(); !step.done; step = await source.read()) {
      if (isOver) return;
      if (step.value.byteLength === 0) continue;
      if (!unsent.add(step.value.byteLength)) return giveUp();
      waiting.push(step.value);
      handOn?.();
    }
    hasEnded = true;
    handOn?.();
  };
  /** The piece handed on last, which waits until the reader asks for the next one. */
  let given = 0;
  const nextPiece = (): Uint8Array | undefined => {
    const piece = pieces?.next();
    if (piece && !piece.done) return piece.value;
    const chunk = waiting.shift();
    pieces = chunk && piecesOf(chunk);
    return pieces?.next().value ?? undefined;
  };

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        output = controller;
        readAll().catch(fail);
      },
      async pull(controller) {
        if (given > 0) unsent.take(given);
        given = 0;
        let piece = nextPiece();
        while (!piece && !hasEnded && !isOver) {
          await new Promise<void>((resolve) => (handOn = resolve));
          handOn = undefined;
          piece = nextPiece();
        }
        if (isOver) return;
        if (piece) {
          given = piece.byteLength;
          controller.enqueue(piece);
        } else {
          end();
          controller.close();
        }
      },
      cancel(reason) {
        end();
        handOn?.();
        return source.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}
