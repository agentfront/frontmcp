import { EventEmitter } from 'node:events';

import {
  DEFAULT_MAX_UNSENT_BYTES,
  DEFAULT_MAX_UNSENT_BYTES_TOTAL,
  DEFAULT_MIN_BYTES_PER_SECOND,
  DEFAULT_STALL_TIMEOUT_MS,
  endedWhenUnread,
  endWhenStalled,
  FULL_STREAM_GRACE_MS,
  MAX_UNSENT_MESSAGES,
  PacedWriter,
  piecesOf,
  streamLimitsOf,
  UnsentMessages,
  UnsentShare,
  withinStreamLimits,
} from '../stream-limits';

const NO_LIMITS = {
  maxUnsentBytes: Infinity,
  stallTimeoutMs: 0,
  minBytesPerSecond: 0,
  maxUnsentBytesTotal: Infinity,
};
/** Lets so much time of Jest's clock pass, which a busy machine does not add to. */
const pause = (ms: number) => jest.advanceTimersByTimeAsync(ms);

beforeEach(() => void jest.useFakeTimers());
afterEach(() => void jest.useRealTimers());

describe('streamLimitsOf', () => {
  it('reads `transport.sse`, with its defaults', () => {
    const defaults = {
      maxUnsentBytes: DEFAULT_MAX_UNSENT_BYTES,
      stallTimeoutMs: DEFAULT_STALL_TIMEOUT_MS,
      minBytesPerSecond: DEFAULT_MIN_BYTES_PER_SECOND,
      maxUnsentBytesTotal: DEFAULT_MAX_UNSENT_BYTES_TOTAL,
    };
    expect(streamLimitsOf(undefined)).toEqual(defaults);
    expect(streamLimitsOf({ sse: { maxUnsentBytes: 10 } })).toEqual({ ...defaults, maxUnsentBytes: 10 });
    const none = { maxUnsentBytes: false, stallTimeoutMs: false, minBytesPerSecond: false, maxUnsentBytesTotal: false };
    expect(streamLimitsOf({ sse: none } as never)).toEqual(NO_LIMITS);
  });
});

describe('UnsentMessages', () => {
  const limits = { maxUnsentBytes: 100, stallTimeoutMs: 60_000 };
  let onUnread: jest.Mock;

  beforeEach(() => {
    onUnread = jest.fn();
  });

  it('keeps messages that are ready together, and tells once the client takes none of them', () => {
    const unsent = new UnsentMessages(limits, onUnread);
    for (const bytes of [5_000, 60, 40, 5_000]) expect(unsent.add(bytes)).toBe(true);
    jest.advanceTimersByTime(FULL_STREAM_GRACE_MS - 1);
    expect(onUnread).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(onUnread).toHaveBeenCalledTimes(1);
  });

  it('gives a client with less waiting than the limit the stall time', () => {
    const unsent = new UnsentMessages(limits, onUnread);
    for (const bytes of [5_000, 60, 40]) unsent.add(bytes);
    jest.advanceTimersByTime(limits.stallTimeoutMs - 1);
    expect(onUnread).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(onUnread).toHaveBeenCalledTimes(1);
  });

  it('counts what the client takes of a message, so one that reads gets all of them', () => {
    const unsent = new UnsentMessages(limits, onUnread);
    for (let index = 0; index < 4; index++) unsent.add(1_000);
    for (let taken = 0; taken < 4_000; taken += 100) {
      jest.advanceTimersByTime(1_000);
      unsent.take(100);
    }
    jest.advanceTimersByTime(10 * limits.stallTimeoutMs);
    expect(onUnread).not.toHaveBeenCalled();
  });

  it('tells once a message waits for twelve stall times without room, though the client takes a little', () => {
    const unsent = new UnsentMessages(limits, onUnread);
    for (let index = 0; index < 4; index++) unsent.add(1_000);
    for (let seconds = 10; seconds < 12 * 60; seconds += 10) {
      jest.advanceTimersByTime(10_000);
      unsent.take(1);
    }
    expect(onUnread).not.toHaveBeenCalled();
    jest.advanceTimersByTime(10_000);
    expect(onUnread).toHaveBeenCalledTimes(1);
  });

  it('tells of a client that takes less than minBytesPerSecond over a stall time, while something waits', () => {
    const slow = new UnsentMessages({ ...limits, minBytesPerSecond: 10 }, onUnread);
    slow.add(10_000);
    for (let seconds = 10; seconds < 60; seconds += 10) {
      jest.advanceTimersByTime(10_000);
      slow.take(100);
    }
    expect(onUnread).not.toHaveBeenCalled();
    jest.advanceTimersByTime(10_000);
    expect(onUnread).toHaveBeenCalledTimes(1);

    const steady = new UnsentMessages({ ...limits, minBytesPerSecond: 10 }, onUnread);
    steady.add(10_000);
    for (let taken = 0; taken < 10_000; taken += 125) {
      jest.advanceTimersByTime(10_000);
      steady.take(125);
    }
    // Nothing waits: the time does not count
    jest.advanceTimersByTime(10 * limits.stallTimeoutMs);
    steady.add(10);
    jest.advanceTimersByTime(limits.stallTimeoutMs - 1);
    expect(onUnread).toHaveBeenCalledTimes(1);
    steady.clear();
  });

  it('with no stall time, still tells of a client that takes nothing past the limit', () => {
    const unsent = new UnsentMessages({ ...limits, stallTimeoutMs: 0 }, onUnread);
    for (const bytes of [10, 100]) unsent.add(bytes);
    jest.advanceTimersByTime(10 * FULL_STREAM_GRACE_MS);
    expect(onUnread).not.toHaveBeenCalled();
    unsent.add(1);
    jest.advanceTimersByTime(1);
    expect(onUnread).toHaveBeenCalledTimes(1);
  });

  it('has a client behind past the limit, or past half of it once it took nothing for a second', () => {
    const unsent = new UnsentMessages(limits, onUnread);
    for (const bytes of [10, 50]) unsent.add(bytes);
    expect(unsent.isBehind).toBe(false);
    jest.advanceTimersByTime(1_000);
    expect(unsent.isBehind).toBe(true);
    unsent.take(5);
    expect(unsent.isBehind).toBe(false);
    unsent.add(51);
    expect(unsent.isBehind).toBe(true);
    unsent.take();
    expect(unsent.isBehind).toBe(false);
  });

  it('keeps at most MAX_UNSENT_MESSAGES', () => {
    const unsent = new UnsentMessages(NO_LIMITS, onUnread);
    for (let index = 0; index < MAX_UNSENT_MESSAGES; index++) unsent.add(1);
    expect(unsent.add(1)).toBe(false);
    unsent.take();
    expect(unsent.add(1)).toBe(true);
  });
});

describe('UnsentShare', () => {
  let ended: string[];
  const shares: UnsentShare[] = [];
  const shareOf = (name: string, maxTotal = 1_000_000) => {
    const share = new UnsentShare(maxTotal, () => ended.push(name));
    shares.push(share);
    return share;
  };

  beforeEach(() => {
    jest.useFakeTimers();
    ended = [];
  });
  afterEach(() => {
    for (const share of shares.splice(0)) share.clear();
    jest.useRealTimers();
  });

  it('has the stream let go whose client rests the longest with the most waiting, then a slow one, then the others', () => {
    const resting = shareOf('resting');
    const restingWithMore = shareOf('resting with more');
    const slow = shareOf('slow');
    const reading = shareOf('reading');
    resting.add(100_000);
    restingWithMore.add(200_000);
    slow.add(200_000);
    reading.add(400_000);
    for (let second = 0; second < 12; second++) {
      jest.advanceTimersByTime(1_000);
      slow.noteTaken(1_000);
      reading.noteTaken(50_000);
    }
    const latest = shareOf('latest');
    expect(latest.add(100_000)).toBe(true);
    expect(ended).toEqual([]);

    expect(latest.add(100_000)).toBe(true);
    expect(ended).toEqual(['resting with more']);
    expect(latest.add(250_000)).toBe(true);
    expect(ended).toEqual(['resting with more', 'resting', 'slow']);
    // Most waits for the least taken
    expect(latest.add(200_000)).toBe(false);
    expect(ended).toHaveLength(3);
  });

  it('has a stream with more waiting than the limit let go itself, and ends none without a limit', () => {
    const other = shareOf('other');
    other.add(900_000);
    const unlimited = shareOf('unlimited', Infinity);
    expect(unlimited.add(5_000_000)).toBe(true);
    expect(shareOf('large').add(1_000_001)).toBe(false);
    expect(ended).toEqual([]);
    other.release(900_000);
    expect(shareOf('next').add(1_000_000)).toBe(true);
    expect(ended).toEqual([]);
  });

  it('has a stream refuse more once half of the limit waits and its client took nothing for a second', () => {
    const limits = { maxUnsentBytes: 1_000_000, stallTimeoutMs: 60_000, maxUnsentBytesTotal: 1_000_000 };
    shareOf('other').add(500_000);
    const unsent = new UnsentMessages(limits, () => ended.push('unsent'));
    expect(unsent.isBehind).toBe(false);
    unsent.add(10);
    expect(unsent.isBehind).toBe(false);
    jest.advanceTimersByTime(1_000);
    expect(unsent.isBehind).toBe(true);
    unsent.take(1);
    expect(unsent.isBehind).toBe(false);
    unsent.clear();
  });
});

describe('piecesOf', () => {
  it('keeps a short message whole, and cuts a long one without a gap', () => {
    const short = new Uint8Array(10);
    expect([...piecesOf(short)]).toEqual([short]);
    const long = Buffer.from('abcdefgh'.repeat(20_000));
    const pieces = [...piecesOf(long)];
    expect(pieces.map((piece) => piece.byteLength)).toEqual([65_536, 65_536, 28_928]);
    expect(Buffer.concat(pieces).equals(long)).toBe(true);
  });
});

describe('PacedWriter', () => {
  /** A response whose connection takes what was written with `drain`. */
  function slowResponse() {
    const written: Array<string | Uint8Array> = [];
    const response = Object.assign(new EventEmitter(), {
      write: (chunk: string | Uint8Array) => written.push(chunk) < 0,
      end: jest.fn(),
    });
    const text = () => written.map((chunk) => Buffer.from(chunk).toString()).join('');
    return { response, written, text };
  }

  it('writes the next piece once the connection took the one before, and ends after the last', () => {
    const { response, written, text } = slowResponse();
    const writer = new PacedWriter(response, { maxUnsentBytes: 10, stallTimeoutMs: 0 }, jest.fn());
    const messages = ['first', '\u00e9'.repeat(50_000), 'x'.repeat(70_000), 'last'];
    for (const message of messages) expect(writer.write(message)).toBe(true);
    writer.end();
    expect(written).toEqual(['first']);
    expect(writer.isWaiting).toBe(true);

    for (let index = 0; index < 20; index++) response.emit('drain');
    expect(text()).toBe(messages.join(''));
    expect(response.end).toHaveBeenCalledTimes(1);
    expect(writer.isWaiting).toBe(false);
  });

  it('lets go of what waits once the client does not read', async () => {
    const { response, written } = slowResponse();
    const onUnread = jest.fn();
    const writer = new PacedWriter(response, { maxUnsentBytes: 10, stallTimeoutMs: 30 }, onUnread);
    for (let index = 0; index < 3; index++) writer.write('a message');
    await pause(80);
    expect(onUnread).toHaveBeenCalledTimes(1);
    response.emit('drain');
    expect(written).toEqual(['a message']);
  });
});

describe('endWhenStalled', () => {
  const hostWith = (members: object) => Object.assign(new EventEmitter(), { destroy: jest.fn(), ...members });

  it('ends a response whose connection takes nothing of what waits', async () => {
    const host = hostWith({ writableLength: 10, socket: { bytesWritten: 110, writableLength: 10 } });
    endWhenStalled(host, { maxUnsentBytes: 1, stallTimeoutMs: 40 });
    await pause(150);
    expect(host.destroy).toHaveBeenCalled();
    host.emit('close');
  });

  it('leaves one whose connection goes on, or that has nothing waiting', async () => {
    const socket = { bytesWritten: 110, writableLength: 10 };
    const slow = hostWith({ writableLength: 10, socket });
    const quiet = hostWith({ writableLength: 0, socket: { bytesWritten: 0, writableLength: 0 } });
    for (const host of [slow, quiet]) endWhenStalled(host, { maxUnsentBytes: 1, stallTimeoutMs: 40 });
    for (let index = 0; index < 15; index++) {
      socket.bytesWritten += 1;
      await pause(10);
    }
    expect(slow.destroy).not.toHaveBeenCalled();
    expect(quiet.destroy).not.toHaveBeenCalled();
    for (const host of [slow, quiet]) host.emit('close');
  });
});

describe('endedWhenUnread', () => {
  it('ends the source once the reader asks for no more', async () => {
    const ended = jest.fn();
    async function* frames() {
      try {
        for (;;) yield new Uint8Array(1);
      } finally {
        ended();
      }
    }
    const on = { progress: jest.fn(), unread: jest.fn() };
    const limits = { maxUnsentBytes: 1, stallTimeoutMs: 40 };
    const reader = endedWhenUnread(frames(), limits, on)[Symbol.asyncIterator]();
    for (let index = 0; index < 4; index++) {
      expect((await reader.next()).done).toBe(false);
      await pause(20);
    }
    expect(ended).not.toHaveBeenCalled();
    await pause(80);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(on.unread).toHaveBeenCalledTimes(1);
    expect(on.progress.mock.calls).toEqual([[1], [1], [1]]);
    expect((await reader.next()).done).toBe(true);
  });

  it('keeps a stream whose reader waits for its source, however long the source takes', async () => {
    jest.useFakeTimers();
    try {
      async function* frames() {
        await new Promise((resolve) => setTimeout(resolve, 60_000));
        yield new Uint8Array(1);
      }
      const unread = jest.fn();
      const limits = { maxUnsentBytes: 1, stallTimeoutMs: 1_000 };
      const next = endedWhenUnread(frames(), limits, { unread })[Symbol.asyncIterator]().next();
      await jest.advanceTimersByTimeAsync(60_000);
      expect((await next).done).toBe(false);
      expect(unread).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('hands on no further piece of a frame once it has expired, and a frame that begins then whole', async () => {
    async function* frames() {
      yield new Uint8Array(200_000);
      yield new Uint8Array(10);
    }
    let hasExpired = false;
    const read = async (piecesBefore: number) => {
      hasExpired = false;
      const on = { hasExpired: () => hasExpired };
      const reader = endedWhenUnread(frames(), streamLimitsOf(undefined), on)[Symbol.asyncIterator]();
      const sizes: number[] = [];
      for (let step = await reader.next(); !step.done; step = await reader.next()) {
        sizes.push(step.value.byteLength);
        hasExpired = sizes.length === piecesBefore;
      }
      return sizes;
    };

    expect(await read(1)).toEqual([65_536]);
    expect(await read(4)).toEqual([65_536, 65_536, 65_536, 3_392, 10]);
  });
});

describe('withinStreamLimits', () => {
  const chunk = (bytes: number) => new Uint8Array(bytes);

  /** A body the test writes to. */
  function source() {
    const cancel = jest.fn();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (made) => void (controller = made), cancel });
    return { body, controller, cancel };
  }

  it('hands every chunk on, in order, then ends', async () => {
    const { body, controller } = source();
    const reader = withinStreamLimits(body, { maxUnsentBytes: 100, stallTimeoutMs: 0 }).getReader();
    for (const bytes of [500, 30, 20]) controller.enqueue(chunk(bytes));
    controller.close();

    const sizes: number[] = [];
    for (let step = await reader.read(); !step.done; step = await reader.read()) sizes.push(step.value.byteLength);
    expect(sizes).toEqual([500, 30, 20]);
  });

  it('hands on a large chunk in pieces, and keeps more than the limit for a reader that reads', async () => {
    const { body, controller } = source();
    const reader = withinStreamLimits(body, { maxUnsentBytes: 100, stallTimeoutMs: 1_000 }).getReader();
    for (const bytes of [200_000, 50_000, 50_000]) controller.enqueue(chunk(bytes));
    controller.close();

    let received = 0;
    for (let step = await reader.read(); !step.done; step = await reader.read()) {
      expect(step.value.byteLength).toBeLessThanOrEqual(65_536);
      received += step.value.byteLength;
      await pause(30);
    }
    expect(received).toBe(300_000);
  });

  it('ends once its reader takes nothing for stallTimeoutMs', async () => {
    const { body, controller, cancel } = source();
    const onUnread = jest.fn();
    const reader = withinStreamLimits(body, { maxUnsentBytes: 100, stallTimeoutMs: 40 }, onUnread).getReader();
    controller.enqueue(chunk(1));
    await pause(120);

    expect(onUnread).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    await expect(reader.read()).rejects.toMatchObject({ code: 'STREAM_NOT_READ' });
  });

  it('passes on that its reader left, and an error of its source', async () => {
    const left = source();
    await withinStreamLimits(left.body, NO_LIMITS).cancel('gone');
    expect(left.cancel).toHaveBeenCalledWith('gone');

    const failed = source();
    const reader = withinStreamLimits(failed.body, NO_LIMITS).getReader();
    failed.controller.error(new Error('the source failed'));
    await expect(reader.read()).rejects.toThrow('the source failed');
  });
});
