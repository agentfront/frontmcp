import { FULL_STREAM_GRACE_MS } from '../../stream-limits';
import { meetsLogLevel, RequestNotificationSink } from '../request-notifications';

describe('meetsLogLevel', () => {
  it('accepts a level at or above the minimum', () => {
    expect(meetsLogLevel('warning', 'info')).toBe(true);
    expect(meetsLogLevel('info', 'info')).toBe(true);
    expect(meetsLogLevel('emergency', 'debug')).toBe(true);
  });

  it('rejects a level below the minimum', () => {
    expect(meetsLogLevel('debug', 'warning')).toBe(false);
    expect(meetsLogLevel('info', 'error')).toBe(false);
  });

  it('lets unknown levels through rather than silently dropping them', () => {
    expect(meetsLogLevel('bogus' as never, 'error')).toBe(true);
    expect(meetsLogLevel('error', 'bogus' as never)).toBe(true);
  });
});

describe('RequestNotificationSink', () => {
  it('is inactive when the client opted into nothing', () => {
    expect(new RequestNotificationSink(undefined, undefined).active).toBe(false);
  });

  it('is active when a log level was requested', () => {
    expect(new RequestNotificationSink('info', undefined).active).toBe(true);
  });

  it('is active when a progress token was supplied', () => {
    expect(new RequestNotificationSink(undefined, 'tok').active).toBe(true);
  });

  it('drops log messages when no level was requested', () => {
    // The spec makes this a MUST NOT, not a preference.
    const sink = new RequestNotificationSink(undefined, 'tok');
    expect(sink.log('error', 'tool', { message: 'x' })).toBe(false);
    expect(sink.drain()).toEqual([]);
  });

  it('queues log messages at or above the requested level', () => {
    const sink = new RequestNotificationSink('warning', undefined);

    expect(sink.log('info', 'tool', { message: 'quiet' })).toBe(false);
    expect(sink.log('error', 'tool', { message: 'loud' })).toBe(true);

    expect(sink.drain()).toEqual([
      { method: 'notifications/message', params: { level: 'error', logger: 'tool', data: { message: 'loud' } } },
    ]);
  });

  it('omits the logger field when no name was supplied', () => {
    const sink = new RequestNotificationSink('debug', undefined);
    sink.log('debug', undefined, { message: 'x' });
    expect(sink.drain()[0]?.params).toEqual({ level: 'debug', data: { message: 'x' } });
  });

  it('drops progress when no token was supplied', () => {
    const sink = new RequestNotificationSink('debug', undefined);
    expect(sink.progress(1, 2, 'half')).toBe(false);
    expect(sink.drain()).toEqual([]);
  });

  it('queues progress with the client token', () => {
    const sink = new RequestNotificationSink(undefined, 'tok-1');
    expect(sink.progress(1, 3, 'step 1')).toBe(true);

    expect(sink.drain()).toEqual([
      {
        method: 'notifications/progress',
        params: { progressToken: 'tok-1', progress: 1, total: 3, message: 'step 1' },
      },
    ]);
  });

  it('omits optional progress fields that were not supplied', () => {
    const sink = new RequestNotificationSink(undefined, 7);
    sink.progress(1);
    expect(sink.drain()[0]?.params).toEqual({ progressToken: 7, progress: 1 });
  });

  it('drains everything queued and empties the buffer', () => {
    const sink = new RequestNotificationSink('debug', 'tok');
    sink.log('info', 'a', {});
    sink.progress(1);

    expect(sink.drain()).toHaveLength(2);
    expect(sink.drain()).toEqual([]);
  });

  it('stops accepting notifications once closed', () => {
    const sink = new RequestNotificationSink('debug', 'tok');
    sink.close();
    sink.log('error', 'a', {});

    expect(sink.closed).toBe(true);
    expect(sink.drain()).toEqual([]);
  });

  it('resolves waitForActivity immediately when work is pending', async () => {
    const sink = new RequestNotificationSink('debug', undefined);
    sink.log('info', 'a', {});
    await expect(sink.waitForActivity()).resolves.toBeUndefined();
  });

  it('resolves waitForActivity immediately once closed', async () => {
    const sink = new RequestNotificationSink('debug', undefined);
    sink.close();
    await expect(sink.waitForActivity()).resolves.toBeUndefined();
  });

  it('wakes a waiter when a notification arrives', async () => {
    const sink = new RequestNotificationSink('debug', undefined);
    const waiting = sink.waitForActivity();
    sink.log('info', 'a', { message: 'hi' });

    await expect(waiting).resolves.toBeUndefined();
    expect(sink.drain()).toHaveLength(1);
  });

  it('wakes a waiter when the sink closes', async () => {
    // Otherwise the streaming loop would hang forever on a silent request.
    const sink = new RequestNotificationSink('debug', undefined);
    const waiting = sink.waitForActivity();
    sink.close();
    await expect(waiting).resolves.toBeUndefined();
  });

  it('drops what waits and tells once, when its client takes nothing and more waits than the limit', () => {
    jest.useFakeTimers();
    try {
      const onUnread = jest.fn();
      const limits = { maxUnsentBytes: 500, stallTimeoutMs: 60_000 };
      const sink = new RequestNotificationSink('debug', undefined, { limits, onUnread });

      for (let index = 0; index < 20; index++) sink.log('info', undefined, 'x'.repeat(100));
      expect(sink.next()?.params).toEqual({ level: 'info', data: 'x'.repeat(100) });
      jest.advanceTimersByTime(FULL_STREAM_GRACE_MS - 1);
      sink.noteProgress(100);
      jest.advanceTimersByTime(FULL_STREAM_GRACE_MS - 1);
      expect(onUnread).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);

      expect(onUnread).toHaveBeenCalledTimes(1);
      expect(sink.closed).toBe(true);
      expect(sink.next()).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps any number for a reader that drains them', () => {
    const onUnread = jest.fn();
    const limits = { maxUnsentBytes: 500, stallTimeoutMs: 0 };
    const sink = new RequestNotificationSink('debug', undefined, { limits, onUnread });

    for (let index = 0; index < 20; index++) {
      sink.log('info', undefined, 'x'.repeat(100));
      expect(sink.drain()).toHaveLength(1);
    }
    expect(onUnread).not.toHaveBeenCalled();
  });

  it('counts what waits in UTF-8 bytes', () => {
    const onUnread = jest.fn();
    const limits = { maxUnsentBytes: Infinity, stallTimeoutMs: 0, maxUnsentBytesTotal: 1_000 };
    const sink = new RequestNotificationSink('debug', undefined, { limits, onUnread });

    sink.log('info', undefined, '\u20ac'.repeat(300));
    expect(onUnread).not.toHaveBeenCalled();
    sink.log('info', undefined, '\u20ac'.repeat(50));

    expect(onUnread).toHaveBeenCalledTimes(1);
    expect(sink.drain()).toEqual([]);
  });

  it('counts what is queued until it is taken or discarded, also once it is closed', () => {
    const limits = { maxUnsentBytes: Infinity, stallTimeoutMs: 0, maxUnsentBytesTotal: 1_000 };
    const closedSink = () => {
      const sink = new RequestNotificationSink('debug', undefined, { limits, onUnread: jest.fn() });
      sink.log('info', undefined, 'x'.repeat(600));
      sink.close();
      return sink;
    };
    const hasRoom = () => {
      const onUnread = jest.fn();
      const sink = new RequestNotificationSink('debug', undefined, { limits, onUnread });
      for (let index = 0; index < 2; index++) sink.log('info', undefined, 'x'.repeat(250));
      sink.discard();
      return onUnread.mock.calls.length === 0;
    };

    const taken = closedSink();
    expect(taken.next()?.params['data']).toHaveLength(600);
    expect(hasRoom()).toBe(true);

    const left = closedSink();
    left.discard();
    expect(left.next()).toBeUndefined();
    expect(hasRoom()).toBe(true);

    const first = closedSink();
    const second = closedSink();
    expect([first.drain(), second.drain()].flat()).toHaveLength(1);
  });
});
