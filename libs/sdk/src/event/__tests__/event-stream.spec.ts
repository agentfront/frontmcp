import { captureRequest, createRequestStore, type RequestEntry } from '@frontmcp/utils';

import { type EventContext, type EventEntry, type EventSubscriptionRef } from '../../common';
import { UnsentShare } from '../../transport/stream-limits';
import { EventBuffer } from '../poll/event-buffer';
import {
  EventStream,
  MAX_QUEUED_NOTIFICATIONS,
  type EventStreamNotification,
  type EventStreamOptions,
} from '../stream/event-stream';

const NOW = 1_800_000_000_000;
const META = { 'io.modelcontextprotocol/subscriptionId': 7 };
const HEARTBEAT_MS = 25_000;
const accessRevoked = { code: -32024, message: 'Forbidden', data: { reason: 'Access revoked' } };
const entryDisabled = { code: -32024, message: 'Forbidden', data: { reason: 'entry_disabled' } };
const granted = { outcome: 'granted' };
const refused = { outcome: 'refused', reason: 'vault closed' };
const failed = { outcome: 'failed', error: new Error('the upstream timed out') };

function occurrence(id: string, status = 'paid') {
  return { eventId: id, name: 'order.created', timestamp: new Date(NOW).toISOString(), data: { status } };
}

/** The subscription a harness stream stands for. */
function streamSubscription(): EventSubscriptionRef {
  return {
    id: 'sub_stream',
    name: 'order.created',
    mode: 'push',
    subscriber: { sub: 'ada', roles: ['admin'], permissions: [], scopes: [], claims: {} },
  };
}

interface Harness {
  stream: EventStream;
  buffer: EventBuffer;
  received: EventStreamNotification[];
  warn: jest.Mock;
  reauthorize: jest.Mock;
  abort: () => void;
}

function openable(
  context: Partial<EventContext> = {},
  overrides: Partial<EventStreamOptions> = {},
  isRead = true,
): Harness {
  const buffer = new EventBuffer({ maxAgeMs: 600_000, maxEvents: 100 });
  const controller = new AbortController();
  const warn = jest.fn();
  const reauthorize = jest.fn().mockResolvedValue(granted);
  const event = {
    name: 'order.created',
    parsePayload: (data: { status?: unknown }) => {
      if (typeof data.status !== 'string') throw new Error('status must be a string');
      return data;
    },
  } as unknown as EventEntry;
  const stream = new EventStream({
    requestId: 7,
    event,
    context: context as EventContext,
    reader: {
      principalKey: 'principal:ada',
      subscriber: { sub: 'ada', roles: ['admin'], permissions: [], scopes: [], claims: {} },
    },
    subscription: streamSubscription(),
    arguments: { status: 'paid' },
    cursor: null,
    maxAgeMs: undefined,
    buffer: context.check ? undefined : buffer,
    heartbeatMs: HEARTBEAT_MS,
    checkIntervalMs: 30_000,
    checkMaxEvents: 100,
    reauthorizeEveryMs: 300_000,
    reauthorize,
    refusalError: (reason) => (reason === 'entry_disabled' ? entryDisabled : accessRevoked),
    signal: controller.signal,
    logger: { warn } as never,
    ...overrides,
  });
  const received: EventStreamNotification[] = [];
  const readAll = async () => {
    for await (const notification of stream) received.push(notification);
  };
  if (isRead) void readAll();
  return { stream, buffer, received, warn, reauthorize, abort: () => controller.abort() };
}

async function settle(ms = 0): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms);
}

/** Whether a pending read of the stream was answered once the timers and promises settled. */
async function isAnswered(next: Promise<unknown>): Promise<boolean> {
  let answered = false;
  void next.then(() => (answered = true));
  await settle();
  return answered;
}

function methodsOf(received: EventStreamNotification[]): string[] {
  return received.map((notification) => notification.method.replace('notifications/events/', ''));
}

describe('EventStream', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('of a published event', () => {
    it('confirms with active and the current cursor, tagged with the id of the request', async () => {
      const { stream, buffer, received } = openable();
      buffer.append(occurrence('evt_before'));

      await stream.open();
      await settle();

      expect(received).toEqual([
        {
          method: 'notifications/events/active',
          params: { cursor: buffer.currentCursor(), truncated: false, heartbeatMs: HEARTBEAT_MS, _meta: META },
        },
      ]);
      expect(stream.eventName).toBe('order.created');
      expect(stream.principalKey).toBe('principal:ada');
      expect(stream.subscription.id).toBe('sub_stream');
    });

    it('delivers an occurrence that is offered, with the cursor after it', async () => {
      const { stream, buffer, received } = openable();
      await stream.open();

      await stream.offer(buffer.append(occurrence('evt_1')));
      await settle();

      expect(received[1]).toEqual({
        method: 'notifications/events/event',
        params: { ...occurrence('evt_1'), cursor: buffer.cursorAt(1), _meta: META },
      });
    });

    it('tells a gap after what was offered before it, and none on a stream that check() feeds', async () => {
      const { stream, buffer, received } = openable();
      const checked = openable({ check: async () => ({ events: [], cursor: '1' }) });
      await stream.open();
      await checked.stream.open();

      void stream.offer(buffer.append(occurrence('evt_1')));
      await Promise.all([stream.reportGap(), checked.stream.reportGap()]);
      await settle();

      expect(methodsOf(received)).toEqual(['active', 'event', 'active']);
      expect(received[2].params).toMatchObject({ truncated: true, cursor: received[1].params['cursor'] });
      expect(methodsOf(checked.received)).toEqual(['active']);
    });

    it('filters by a targeted subscription, the audience, match() and shapes with transform()', async () => {
      const match = jest.fn((event: { data: { status?: string } }, args: { status?: string }) => {
        if (event.data.status === 'explode') throw new Error('match failed');
        return event.data.status === args.status;
      });
      const transform = jest.fn((event: object) => ({ ...event, data: { status: 'paid', shaped: true } }));
      const { stream, buffer, received, warn } = openable({ match, transform } as never);
      await stream.open();

      await stream.offer(buffer.append(occurrence('evt_other_sub'), undefined, 'sub_another'));
      await stream.offer(buffer.append(occurrence('evt_audience'), { roles: { any: ['member'] } }));
      await stream.offer(buffer.append(occurrence('evt_unmatched', 'refunded')));
      await stream.offer(buffer.append(occurrence('evt_failing', 'explode')));
      await stream.offer(buffer.append(occurrence('evt_mine'), { roles: { any: ['admin'] } }, 'sub_stream'));
      await settle();

      expect(received.slice(1).map((notification) => notification.params['eventId'])).toEqual(['evt_mine']);
      expect(received[1].params['data']).toEqual({ status: 'paid', shaped: true });
      expect(warn).toHaveBeenCalledWith('Event "order.created" failed for stream sub_stream', expect.any(Error));
    });

    it('replays what was published after the cursor of the request, then continues live', async () => {
      const first = openable();
      const cursor = first.buffer.currentCursor();
      first.buffer.append(occurrence('evt_1'));
      first.buffer.append(occurrence('evt_2', 'refunded'));
      const replaying = new EventStream({
        ...(first.stream as unknown as { options: EventStreamOptions }).options,
        cursor,
        signal: undefined,
      });
      const received: EventStreamNotification[] = [];
      void (async () => {
        for await (const notification of replaying) received.push(notification);
      })();

      await replaying.open();
      await replaying.offer(first.buffer.append(occurrence('evt_3')));
      await settle();

      expect(methodsOf(received)).toEqual(['active', 'event', 'event', 'event']);
      expect(received[0].params).toMatchObject({ cursor, truncated: false });
      expect(received.slice(1).map((notification) => notification.params['eventId'])).toEqual([
        'evt_1',
        'evt_2',
        'evt_3',
      ]);
      replaying.close();
    });

    it('delivers in the order offered while an earlier match() is still deciding, with cursors that only grow', async () => {
      const match = jest.fn(async (event: { eventId: string }) => {
        if (event.eventId === 'evt_slow') await new Promise((resolve) => setTimeout(resolve, 100));
        return true;
      });
      const { stream, buffer, received } = openable({ match } as never);
      await stream.open();

      const slow = stream.offer(buffer.append(occurrence('evt_slow')));
      const fast = stream.offer(buffer.append(occurrence('evt_fast')));
      await settle(100);
      await Promise.all([slow, fast]);

      const events = received.filter((notification) => notification.method.endsWith('/event'));
      expect(events.map((notification) => notification.params['eventId'])).toEqual(['evt_slow', 'evt_fast']);
      expect(events.map((notification) => notification.params['cursor'])).toEqual([
        buffer.cursorAt(1),
        buffer.cursorAt(2),
      ]);
    });

    it('delivers once, after the replay, an occurrence offered while the stream opens', async () => {
      const first = openable();
      const cursor = first.buffer.currentCursor();
      first.buffer.append(occurrence('evt_1'));
      const live = first.buffer.append(occurrence('evt_2'));
      const replaying = new EventStream({
        ...(first.stream as unknown as { options: EventStreamOptions }).options,
        cursor,
        signal: undefined,
      });
      const received: EventStreamNotification[] = [];
      void (async () => {
        for await (const notification of replaying) received.push(notification);
      })();

      const offered = replaying.offer(live);
      await replaying.open();
      await offered;
      await settle();

      expect(received.slice(1).map((notification) => notification.params['eventId'])).toEqual(['evt_1', 'evt_2']);
      expect(received.at(-1)?.params['cursor']).toBe(first.buffer.cursorAt(2));
      replaying.close();
    });

    it('confirms with truncated when the cursor cannot be placed, or maxAgeMs skipped something', async () => {
      const unplaceable = openable({}, { cursor: 'another-process.4' });
      await unplaceable.stream.open();

      const aged = openable();
      const cursor = aged.buffer.currentCursor();
      aged.buffer.append(occurrence('evt_old'));
      jest.setSystemTime(NOW + 120_000);
      aged.buffer.append(occurrence('evt_new'));
      const bounded = new EventStream({
        ...(aged.stream as unknown as { options: EventStreamOptions }).options,
        cursor,
        maxAgeMs: 60_000,
        signal: undefined,
      });
      const received: EventStreamNotification[] = [];
      void (async () => {
        for await (const notification of bounded) received.push(notification);
      })();
      await bounded.open();
      await settle();

      expect(unplaceable.received[0].params).toMatchObject({ truncated: true });
      expect(received[0].params).toMatchObject({ truncated: true });
      expect(received.slice(1).map((notification) => notification.params['eventId'])).toEqual(['evt_new']);
      bounded.close();
    });

    it('opens without a buffer, with no cursor to give', async () => {
      const { stream, received } = openable({}, { buffer: undefined });

      await stream.open();
      await settle();

      expect(received[0].params).toMatchObject({ cursor: null, truncated: false });
    });
  });

  describe('heartbeat and access', () => {
    it("ends without `terminated` when the reader's credentials expire, so the client opens the next one", async () => {
      const { stream, received } = openable({}, { expiresAt: NOW + 60_000 });
      await stream.open();

      await settle(59_999);
      expect(stream.isClosed).toBe(false);
      await settle(1);

      expect(methodsOf(received)).toEqual(['active', 'heartbeat', 'heartbeat']);
      expect(stream.isClosed).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('ends at the next event when the timer of the expiry comes late', async () => {
      const { stream, buffer } = openable({}, { expiresAt: NOW + 60_000 });
      await stream.open();

      jest.setSystemTime(NOW + 60_000);
      await stream.offer(buffer.append(occurrence('evt_late')));

      expect(stream.isClosed).toBe(true);
    });

    it('stays open until an expiry beyond the longest timer delay', async () => {
      const day = 24 * 60 * 60 * 1000;
      const { stream } = openable({}, { expiresAt: NOW + 30 * day, heartbeatMs: day });
      await stream.open();

      await settle(29 * day);
      expect(stream.isClosed).toBe(false);
      await settle(day);
      expect(stream.isClosed).toBe(true);
    });

    it('clears the timer of the expiry when it closes first', () => {
      const { stream } = openable({}, { expiresAt: NOW + 60_000 });

      stream.close();

      expect(jest.getTimerCount()).toBe(0);
    });

    it('sends the cursor after events that are not for its reader', async () => {
      const { stream, buffer, received } = openable({ match: () => false });
      await stream.open();

      await stream.offer(buffer.append(occurrence('evt_1')));
      await settle(HEARTBEAT_MS);

      expect(methodsOf(received)).toEqual(['active', 'heartbeat']);
      expect(received[1].params['cursor']).toBe(buffer.cursorAt(1));
    });

    it('sends a heartbeat with the cursor at each interval', async () => {
      const { stream, buffer, received } = openable();
      await stream.open();
      await stream.offer(buffer.append(occurrence('evt_1')));

      await settle(HEARTBEAT_MS * 2);

      expect(methodsOf(received)).toEqual(['active', 'event', 'heartbeat', 'heartbeat']);
      expect(received[2]).toEqual({
        method: 'notifications/events/heartbeat',
        params: { cursor: buffer.cursorAt(1), _meta: META },
      });
    });

    it('checks the access of its reader again once reauthorizeEveryMs passed, and ends when it is refused', async () => {
      const { stream, received, reauthorize } = openable();
      await stream.open();

      await settle(300_000);
      expect(reauthorize).not.toHaveBeenCalled();

      reauthorize.mockResolvedValueOnce(granted).mockResolvedValueOnce(refused);
      await settle(HEARTBEAT_MS);
      expect(reauthorize).toHaveBeenCalledTimes(1);
      expect(stream.isClosed).toBe(false);

      await settle(325_000);
      expect(received[received.length - 1]).toEqual({
        method: 'notifications/events/terminated',
        params: { error: accessRevoked, _meta: META },
      });
      expect(stream.isClosed).toBe(true);
    });

    it('keeps a stream whose check could not be made, holds its events back, and checks again at the next beat', async () => {
      const { stream, buffer, received, reauthorize, warn } = openable();
      await stream.open();
      reauthorize.mockResolvedValueOnce(failed);
      await settle(300_000 + HEARTBEAT_MS);

      expect(stream.isClosed).toBe(false);
      expect(warn).toHaveBeenCalledWith('The access of stream sub_stream could not be checked', failed.error);
      await stream.offer(buffer.append(occurrence('evt_held')));
      expect(methodsOf(received)).not.toContain('event');

      await settle(HEARTBEAT_MS);
      expect(reauthorize).toHaveBeenCalledTimes(2);
      await stream.offer(buffer.append(occurrence('evt_after')));
      await settle();

      expect(methodsOf(received).slice(-3)).toEqual(['active', 'heartbeat', 'event']);
      expect(received[received.length - 3].params).toMatchObject({ truncated: true });
      expect(received[received.length - 1].params).toMatchObject({ eventId: 'evt_after' });
    });

    it('keeps the stream open when the check rejects, as a check that could not be made', async () => {
      const { stream, reauthorize } = openable();
      reauthorize.mockRejectedValue(new Error('policy store down'));
      await stream.open();

      await settle(325_000);

      expect(stream.isClosed).toBe(false);
    });

    it('resumes without a gap when nothing was held back', async () => {
      const { stream, received, reauthorize } = openable();
      await stream.open();
      reauthorize.mockResolvedValueOnce(failed);
      await settle(300_000 + 2 * HEARTBEAT_MS);

      expect(reauthorize).toHaveBeenCalledTimes(2);
      expect(methodsOf(received).filter((method) => method === 'active')).toHaveLength(1);
    });

    describe('whose access cannot be checked, with events queued for a slow reader', () => {
      async function slowReader(nextCheck: object) {
        const { stream, buffer, reauthorize } = openable({}, { heartbeatMs: 310_000 });
        reauthorize.mockResolvedValueOnce(failed).mockResolvedValueOnce(nextCheck);
        const unread = new EventStream({
          ...(stream as unknown as { options: EventStreamOptions }).options,
          signal: undefined,
        });
        await unread.open();
        await unread.offer(buffer.append(occurrence('evt_queued')));
        await settle(310_000);
        const reader = unread[Symbol.asyncIterator]();
        expect((await reader.next()).value?.method).toBe('notifications/events/active');
        return { unread, reader };
      }

      it('holds the queued events, and sends them in order once a later check grants', async () => {
        const { reader } = await slowReader(granted);
        const held = reader.next();
        expect(await isAnswered(held)).toBe(false);

        await settle(310_000);
        expect((await held).value?.params).toMatchObject({ eventId: 'evt_queued' });
        expect((await reader.next()).value?.method).toBe('notifications/events/heartbeat');
      });

      it('drops the held events and sends terminated once a later check refuses', async () => {
        const { reader } = await slowReader(refused);
        const held = reader.next();
        expect(await isAnswered(held)).toBe(false);

        await settle(310_000);
        // The heartbeat behind them had the cursor after them
        expect((await held).value).toMatchObject({
          method: 'notifications/events/terminated',
          params: { error: accessRevoked },
        });
        expect((await reader.next()).done).toBe(true);
      });

      it('drops the held events when the stream ends before a check grants', async () => {
        const { unread } = await slowReader(granted);

        unread.close();
        const queued: EventStreamNotification[] = [];
        for await (const notification of unread) queued.push(notification);

        expect(queued).toEqual([]);
      });
    });
  });

  describe("of a WAG principal's reader", () => {
    const entryRefused = { outcome: 'refused', reason: 'entry_disabled' };

    it('checks the entry before every delivery, and ends with entry_disabled once it is not live', async () => {
      let live = true;
      const checkOwner = jest.fn().mockImplementation(async () => (live ? granted : entryRefused));
      const { stream, buffer, received, reauthorize } = openable({}, { checkOwner });
      await stream.open();

      await stream.offer(buffer.append(occurrence('evt_live')));
      await settle();
      live = false;
      await stream.offer(buffer.append(occurrence('evt_after_disable')));
      await settle();

      expect(checkOwner).toHaveBeenCalledTimes(3);
      expect(reauthorize).not.toHaveBeenCalled();
      expect(methodsOf(received)).toEqual(['active', 'event', 'terminated']);
      expect(received[1].params).toMatchObject({ eventId: 'evt_live' });
      expect(received[2].params).toEqual({ error: entryDisabled, _meta: META });
      expect(stream.isClosed).toBe(true);
    });

    it('neither delivers nor ends while the entry cannot be checked, and reports the gap once it can', async () => {
      const checkOwner = jest.fn().mockResolvedValueOnce(failed).mockResolvedValue(granted);
      const { stream, buffer, received, warn } = openable({}, { checkOwner });
      await stream.open();

      await stream.offer(buffer.append(occurrence('evt_unchecked')));
      expect(stream.isClosed).toBe(false);
      expect(warn).toHaveBeenCalledWith('The owner of stream sub_stream could not be checked', failed.error);
      await stream.offer(buffer.append(occurrence('evt_checked')));
      await settle();

      expect(methodsOf(received)).toEqual(['active', 'active', 'event']);
      expect(received[1].params).toMatchObject({ truncated: true });
      expect(received[2].params).toMatchObject({ eventId: 'evt_checked' });
    });

    it('leaves a slow check that could not be made to the heartbeat, so what is published meanwhile does not wait', async () => {
      const checkOwner = jest
        .fn()
        .mockResolvedValueOnce({ ...failed, isSlow: true })
        .mockResolvedValue(granted);
      const { stream, buffer, received } = openable({}, { checkOwner });
      await stream.open();

      for (const id of ['evt_1', 'evt_2', 'evt_3']) await stream.offer(buffer.append(occurrence(id)));
      expect(checkOwner).toHaveBeenCalledTimes(1);
      await settle(HEARTBEAT_MS);
      await stream.offer(buffer.append(occurrence('evt_4')));
      await settle();

      expect(methodsOf(received)).toEqual(['active', 'active', 'heartbeat', 'event']);
      expect(received[1].params).toMatchObject({ truncated: true });
      expect(received[3].params).toMatchObject({ eventId: 'evt_4' });
    });

    it('checks the entry before each replayed occurrence of a cursor', async () => {
      const checkOwner = jest.fn().mockResolvedValueOnce(granted).mockResolvedValueOnce(entryRefused);
      const { stream: template, buffer } = openable();
      const from = buffer.currentCursor();
      buffer.append(occurrence('evt_replay_1'));
      buffer.append(occurrence('evt_replay_2'));
      const options = (template as unknown as { options: EventStreamOptions }).options;
      const unread = new EventStream({ ...options, checkOwner, cursor: from, signal: undefined });

      await unread.open();
      const queued: EventStreamNotification[] = [];
      for await (const notification of unread) queued.push(notification);

      expect(checkOwner).toHaveBeenCalledTimes(2);
      expect(methodsOf(queued)).toEqual(['active', 'terminated']);
    });

    it('drops an event queued while the entry was live once a check before it is read refuses', async () => {
      let live = true;
      const checkOwner = jest.fn().mockImplementation(async () => (live ? granted : entryRefused));
      const { stream: template, buffer } = openable();
      const options = (template as unknown as { options: EventStreamOptions }).options;
      const unread = new EventStream({ ...options, checkOwner, signal: undefined });
      await unread.open();
      await unread.offer(buffer.append(occurrence('evt_queued_while_live')));

      live = false;
      const queued: EventStreamNotification[] = [];
      for await (const notification of unread) queued.push(notification);

      expect(methodsOf(queued)).toEqual(['active', 'terminated']);
      expect(queued[1].params).toEqual({ error: entryDisabled, _meta: META });
    });

    it('reports the gap at the heartbeat whose check of the entry grants after one that could not be made', async () => {
      const checkOwner = jest.fn().mockResolvedValueOnce(failed).mockResolvedValue(granted);
      const { stream, buffer, received } = openable({}, { checkOwner });
      await stream.open();

      await stream.offer(buffer.append(occurrence('evt_unchecked')));
      await settle(HEARTBEAT_MS);

      expect(methodsOf(received)).toEqual(['active', 'active', 'heartbeat']);
      expect(received[1].params).toMatchObject({ truncated: true });
    });

    it('keeps the cursor before replayed occurrences held back while the entry cannot be checked', async () => {
      const checkOwner = jest.fn().mockResolvedValue(failed);
      const { buffer } = openable();
      const from = buffer.currentCursor();
      buffer.append(occurrence('evt_replay_1'));
      buffer.append(occurrence('evt_replay_2'));
      const { stream, received } = openable({}, { checkOwner, buffer, cursor: from });

      await stream.open();
      await settle(HEARTBEAT_MS);

      expect(methodsOf(received)).toEqual(['active', 'heartbeat']);
      expect(received[1].params).toMatchObject({ cursor: from });
      expect(buffer.currentCursor()).not.toBe(from);
    });

    it('does not call check() once the entry is not live', async () => {
      const check = jest.fn().mockResolvedValue({ events: [{ data: { status: 'paid' } }], cursor: '5' });
      const checkOwner = jest.fn().mockResolvedValue(entryRefused);
      const { stream, received } = openable({ check }, { checkOwner });
      await stream.open();
      const callsAtOpen = check.mock.calls.length;

      await settle(30_000);

      expect(check.mock.calls.length).toBe(callsAtOpen);
      expect(received[received.length - 1].params).toEqual({ error: entryDisabled, _meta: META });
      expect(stream.isClosed).toBe(true);
    });
    it('checks the entry before the first check(), and ends without calling it once the entry is not live', async () => {
      const check = jest.fn().mockResolvedValue({ events: [{ data: { status: 'paid' } }], cursor: '5' });
      const checkOwner = jest.fn().mockResolvedValue(entryRefused);
      const { stream, received } = openable({ check }, { checkOwner });

      await stream.open();
      await settle(30_000);

      expect(check).not.toHaveBeenCalled();
      expect(received).toEqual([
        { method: 'notifications/events/terminated', params: { error: entryDisabled, _meta: META } },
      ]);
      expect(stream.isClosed).toBe(true);
    });

    it('opens at the cursor of the request without calling check() while the entry cannot be checked', async () => {
      const check = jest.fn().mockResolvedValue({ events: [{ data: { status: 'paid' } }], cursor: '5' });
      const checkOwner = jest.fn().mockResolvedValueOnce(failed).mockResolvedValue(granted);
      const { stream, received } = openable({ check }, { checkOwner, cursor: '4', heartbeatMs: 60_000 });

      await stream.open();
      await settle();

      expect(check).not.toHaveBeenCalled();
      expect(stream.isClosed).toBe(false);
      expect(received).toEqual([
        {
          method: 'notifications/events/active',
          params: { cursor: '4', truncated: false, heartbeatMs: 60_000, _meta: META },
        },
      ]);

      await settle(30_000);
      expect(check).toHaveBeenCalledWith({ status: 'paid' }, '4', { maxEvents: 100 }, streamSubscription());
      expect(methodsOf(received)).toEqual(['active', 'event']);
    });

    it('reports the gap once a check() turn finds the entry live after a published event was held back', async () => {
      const check = jest.fn().mockResolvedValue({ events: [{ data: { status: 'paid' } }], cursor: '5' });
      let ownerCheck: typeof granted | typeof failed = granted;
      const checkOwner = jest.fn().mockImplementation(async () => ownerCheck);
      const { stream, buffer, received } = openable({ check }, { checkOwner, heartbeatMs: 60_000 });
      await stream.open();
      await settle();

      ownerCheck = failed;
      await stream.offer(buffer.append(occurrence('evt_unchecked')));
      await settle();
      ownerCheck = granted;
      await settle(30_000);

      expect(methodsOf(received)).toEqual(['active', 'event', 'active', 'event']);
      expect(received[2].params).toMatchObject({ truncated: true });
    });

    describe('whose entry cannot be checked, with events queued for a slow reader', () => {
      async function slowReader(checkOwner: jest.Mock) {
        const { stream, buffer } = openable({}, { checkOwner });
        const unread = new EventStream({
          ...(stream as unknown as { options: EventStreamOptions }).options,
          signal: undefined,
        });
        await unread.open();
        await unread.offer(buffer.append(occurrence('evt_queued')));
        await unread.offer(buffer.append(occurrence('evt_unchecked')));
        return { unread, buffer, reader: unread[Symbol.asyncIterator]() };
      }

      it('holds the queued events, and sends them once a check of the next delivery grants', async () => {
        const checkOwner = jest
          .fn()
          .mockResolvedValueOnce(granted)
          .mockResolvedValueOnce(failed)
          .mockResolvedValue(granted);
        const { unread, buffer, reader } = await slowReader(checkOwner);

        expect((await reader.next()).value?.method).toBe('notifications/events/active');
        const held = reader.next();
        expect(await isAnswered(held)).toBe(false);

        await unread.offer(buffer.append(occurrence('evt_after_check')));
        expect((await held).value?.params).toMatchObject({ eventId: 'evt_queued' });
        expect((await reader.next()).value?.params).toMatchObject({ truncated: true });
        expect((await reader.next()).value?.params).toMatchObject({ eventId: 'evt_after_check' });
      });

      it('checks the entry again at the heartbeat, and sends the held events once it grants', async () => {
        const checkOwner = jest
          .fn()
          .mockResolvedValueOnce(granted)
          .mockResolvedValueOnce(failed)
          .mockResolvedValue(granted);
        const { reader } = await slowReader(checkOwner);

        await reader.next();
        const held = reader.next();
        expect(await isAnswered(held)).toBe(false);

        await settle(HEARTBEAT_MS);
        expect(checkOwner).toHaveBeenCalledTimes(4);
        expect((await held).value?.params).toMatchObject({ eventId: 'evt_queued' });
        expect((await reader.next()).value?.params).toMatchObject({ truncated: true });
        expect((await reader.next()).value?.method).toBe('notifications/events/heartbeat');
      });

      it('drops the held events when the stream ends before a check grants', async () => {
        const checkOwner = jest.fn().mockResolvedValueOnce(granted).mockResolvedValue(failed);
        const { unread } = await slowReader(checkOwner);

        unread.close();
        const queued: EventStreamNotification[] = [];
        for await (const notification of unread) queued.push(notification);

        expect(methodsOf(queued)).toEqual(['active']);
      });
    });
  });

  describe('of an event with check()', () => {
    it('keeps the cursor of check() when an occurrence published by name is offered', async () => {
      const check = jest.fn().mockResolvedValue({ events: [], cursor: 'upstream-5' });
      const { stream, buffer, received } = openable({ check });
      await stream.open();

      await stream.offer(buffer.append(occurrence('evt_published')));
      await settle(HEARTBEAT_MS);

      expect(received.find((notification) => notification.method.endsWith('/event'))?.params).toMatchObject({
        eventId: 'evt_published',
        cursor: 'upstream-5',
      });
      expect(received.find((notification) => notification.method.endsWith('/heartbeat'))?.params).toMatchObject({
        cursor: 'upstream-5',
      });
    });

    it('asks check() for the position, confirms with it, and asks again at each interval', async () => {
      const check = jest
        .fn()
        .mockResolvedValueOnce({ events: [], cursor: '5' })
        .mockResolvedValueOnce({ events: [{ data: { status: 'paid' } }], cursor: '6', nextPollMs: 1000 })
        .mockResolvedValue({ events: [], cursor: '6' });
      const { stream, received } = openable({ check });

      await stream.open();
      await settle(30_000);
      await settle(1000);

      expect(check).toHaveBeenNthCalledWith(1, { status: 'paid' }, null, { maxEvents: 100 }, streamSubscription());
      expect(check).toHaveBeenNthCalledWith(2, { status: 'paid' }, '5', { maxEvents: 100 }, streamSubscription());
      expect(check).toHaveBeenCalledTimes(3);
      expect(received[0].params).toMatchObject({ cursor: '5', truncated: false });
      expect(received.find((notification) => notification.method.endsWith('/event'))?.params).toMatchObject({
        eventId: expect.stringMatching(/^evt_/),
        name: 'order.created',
        data: { status: 'paid' },
        cursor: '6',
      });
    });

    it('gives each call of check() its own copy of the subscription, so a change stays in that call', async () => {
      const given: EventSubscriptionRef[] = [];
      const check = jest.fn((_args, _cursor, _limits, subscription: EventSubscriptionRef) => {
        given.push(structuredClone(subscription));
        subscription.id = 'sub_other';
        subscription.subscriber.sub = 'changed-by-check';
        subscription.subscriber.roles.length = 0;
        return { events: [], cursor: '5' };
      });
      const { stream } = openable({ check });

      await stream.open();
      await settle(30_000);

      expect(given).toEqual([streamSubscription(), streamSubscription()]);
      expect(stream.subscription).toEqual(streamSubscription());
    });

    it('does not call check() while the access of its reader could not be checked', async () => {
      const check = jest.fn().mockResolvedValue({ events: [], cursor: '5' });
      const { stream, reauthorize } = openable({ check }, { heartbeatMs: 310_000 });
      reauthorize.mockResolvedValueOnce(failed);
      await stream.open();
      await settle(310_000);
      const callsWhenUnchecked = check.mock.calls.length;

      await settle(309_000);
      expect(check.mock.calls.length).toBe(callsWhenUnchecked);

      await settle(1000);
      await settle(30_000);
      expect(reauthorize).toHaveBeenCalledTimes(2);
      expect(check.mock.calls.length).toBeGreaterThan(callsWhenUnchecked);
    });

    it('replays from the cursor of the request with its maxAgeMs, and asks again at once when there is more', async () => {
      const check = jest
        .fn()
        .mockResolvedValueOnce({ events: [{ data: { status: 'paid' }, eventId: 'evt_a' }], cursor: '2', hasMore: true })
        .mockResolvedValueOnce({ events: [{ data: { status: 'paid' }, eventId: 'evt_b' }], cursor: '3' })
        .mockResolvedValue({ events: [], cursor: '3' });
      const { stream, received } = openable({ check }, { cursor: '1', maxAgeMs: 60_000 });

      await stream.open();
      await settle(30_000);
      await settle(0);

      expect(check).toHaveBeenNthCalledWith(
        1,
        { status: 'paid' },
        '1',
        { maxEvents: 100, maxAgeMs: 60_000 },
        streamSubscription(),
      );
      expect(received.filter((n) => n.method.endsWith('/event')).map((n) => n.params['eventId'])).toEqual([
        'evt_a',
        'evt_b',
      ]);
    });

    it('replays from one moment, however long its pages take', async () => {
      const startedAt = Date.now();
      const recent = { data: { status: 'paid' }, timestamp: new Date(startedAt - 500).toISOString() };
      const check = jest
        .fn()
        .mockImplementationOnce(async () => {
          jest.setSystemTime(startedAt + 1_000);
          return { events: [{ ...recent, eventId: 'evt_a' }], cursor: '2', hasMore: true };
        })
        .mockResolvedValueOnce({ events: [{ ...recent, eventId: 'evt_b' }], cursor: '3' })
        .mockResolvedValue({ events: [], cursor: '3' });
      const { stream, received } = openable({ check }, { cursor: '1', maxAgeMs: 1_000 });

      await stream.open();
      await settle(0);
      await settle(0);

      expect(received.filter((n) => n.method.endsWith('/event')).map((n) => n.params['eventId'])).toEqual([
        'evt_a',
        'evt_b',
      ]);
      expect(check.mock.calls.slice(0, 2).map(([, , limits]) => limits.maxAgeMs)).toEqual([1_000, 2_000]);
    });

    it('reports a check() that throws as an error on the stream, which stays open', async () => {
      const check = jest
        .fn()
        .mockResolvedValueOnce({ events: [], cursor: '5' })
        .mockRejectedValueOnce(new Error('upstream 503'))
        .mockResolvedValue({ events: [], cursor: '5' });
      const { stream, received, warn } = openable({ check });

      await stream.open();
      await settle(30_000);
      await settle(30_000);

      expect(received.find((notification) => notification.method.endsWith('/error'))).toEqual({
        method: 'notifications/events/error',
        params: { error: { code: -32603, message: 'UpstreamError', data: { reason: 'check() failed' } }, _meta: META },
      });
      expect(stream.isClosed).toBe(false);
      expect(check).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledWith(
        'check() of event "order.created" failed for stream sub_stream',
        expect.any(Error),
      );
    });

    it('confirms again with truncated when check() reports a gap, and leaves out data that is not the payload', async () => {
      const check = jest
        .fn()
        .mockResolvedValueOnce({ events: [], cursor: '5' })
        .mockResolvedValue({
          events: [{ data: { status: 7 } }, { data: { status: 'paid' } }],
          cursor: '9',
          truncated: true,
        });
      const { stream, received, warn } = openable({ check });

      await stream.open();
      await settle(30_000);

      const withoutHeartbeats = received.filter((notification) => !notification.method.endsWith('/heartbeat'));
      expect(methodsOf(withoutHeartbeats)).toEqual(['active', 'active', 'event']);
      expect(withoutHeartbeats[1].params).toMatchObject({ cursor: '5', truncated: true });
      expect(withoutHeartbeats[2].params).toMatchObject({ cursor: '9' });
      expect(warn).toHaveBeenCalledWith(
        'check() of event "order.created" returned data that is not its payload',
        expect.any(Error),
      );
    });

    it('opens with an error when the first check() fails', async () => {
      const check = jest
        .fn()
        .mockRejectedValueOnce(new Error('upstream 503'))
        .mockResolvedValue({ events: [], cursor: '1' });
      const { stream, received } = openable({ check });

      await stream.open();
      await settle();

      expect(methodsOf(received)).toEqual(['active', 'error']);
    });

    it('gives each event the cursor to go on from after it, and only the last one that of the whole read', async () => {
      const paid = { data: { status: 'paid' } };
      const events = [paid, { ...paid, cursor: '7' }, paid, paid, { data: { status: 7 } }];
      const check = jest
        .fn()
        .mockResolvedValueOnce({ events, cursor: '9' })
        .mockResolvedValue({ events: [], cursor: '9' });
      const { stream, received } = openable({ check }, { cursor: '5' });

      await stream.open();
      await settle(HEARTBEAT_MS);

      expect(methodsOf(received)).toEqual(['active', 'event', 'event', 'event', 'event', 'heartbeat']);
      expect(received.map(({ params }) => params['cursor'])).toEqual(['5', '5', '7', '7', '9', '9']);
    });

    it('confirms a gap without events at the cursor check() went on to', async () => {
      const check = jest
        .fn()
        .mockResolvedValueOnce({ events: [], cursor: '5' })
        .mockResolvedValue({ events: [], cursor: '9', truncated: true });
      const { stream, received } = openable({ check }, { heartbeatMs: 60_000 });

      await stream.open();
      await settle(30_000);

      expect(received[1]).toMatchObject({
        method: 'notifications/events/active',
        params: { cursor: '9', truncated: true },
      });
    });

    it('tells a client that was too slow of no cursor, once an event came without one', async () => {
      const paid = (eventId: string) => ({ eventId, timestamp: new Date(NOW).toISOString(), data: { status: 'paid' } });
      const many = Array.from({ length: MAX_QUEUED_NOTIFICATIONS + 5 }, (_, index) => paid(`evt_${index}`));
      const check = jest
        .fn()
        .mockResolvedValueOnce({ events: [], cursor: '1' })
        .mockResolvedValueOnce({ events: [paid('evt_first')], cursor: null })
        .mockResolvedValue({ events: many, cursor: '2' });
      const { stream, received } = openable({ check }, { heartbeatMs: 600_000 });

      await stream.open();
      await settle(30_000);
      await settle(30_000);

      const gap = received.find(({ params }) => params['truncated'] === true);
      expect(received.find(({ params }) => params['eventId'] === 'evt_first')?.params['cursor']).toBeNull();
      expect(gap?.params['cursor']).toBeNull();
    });

    it('keeps one answer of more than maxUnsentBytes for a client that does not read, and asks for no further one', async () => {
      const paid = (eventId: string) => ({ eventId, timestamp: new Date(NOW).toISOString(), data: { status: 'paid' } });
      const many = Array.from({ length: 30 }, (_, index) => paid(`evt_${index}`));
      const check = jest
        .fn()
        .mockResolvedValueOnce({ events: [], cursor: '1' })
        .mockResolvedValue({ events: many, cursor: '2', hasMore: true });
      const limits = { maxUnsentBytes: 2_000 };
      const { stream } = openable({ check }, { heartbeatMs: 600_000, limits }, false);

      await stream.open();
      await settle(300_000);
      expect(check).toHaveBeenCalledTimes(2);

      const reader = stream[Symbol.asyncIterator]();
      const received: EventStreamNotification[] = [];
      while (received.length < 31) received.push((await reader.next()).value as EventStreamNotification);
      expect(received.map(({ params }) => params['eventId']).filter(Boolean)).toHaveLength(30);
      expect(received.filter(({ params }) => params['truncated'] === true)).toEqual([]);
      await settle(1);
      expect(check).toHaveBeenCalledTimes(3);
      await reader.return?.();
    });

    it.each([
      ['a stream that fills the limit alone', 0],
      ['one whose reader rests while another stream needs the room', 1_900],
    ])('puts a gap there too once all streams keep maxUnsentBytesTotal: %s', async (_name, elsewhere) => {
      const paid = (eventId: string) => ({ eventId, timestamp: new Date(NOW).toISOString(), data: { status: 'paid' } });
      const many = Array.from({ length: elsewhere ? 5 : 30 }, (_, index) => paid(`evt_${index}`));
      const check = jest
        .fn()
        .mockResolvedValueOnce({ events: [], cursor: '1' })
        .mockResolvedValue({ events: many, cursor: '2' });
      const limits = { maxUnsentBytes: 1_000_000, maxUnsentBytesTotal: 2_000 };
      const { stream } = openable({ check }, { heartbeatMs: 600_000, limits }, false);
      const reader = stream[Symbol.asyncIterator]();
      const other = new UnsentShare(limits.maxUnsentBytesTotal, jest.fn());

      await stream.open();
      await settle(30_000);
      if (elsewhere) {
        await settle(11_000);
        expect(other.add(elsewhere)).toBe(true);
      }

      const first = (await reader.next()).value as EventStreamNotification;
      expect(first.params).toMatchObject({ truncated: true });
      expect(stream.isClosed).toBe(false);
      other.clear();
      await reader.return?.();
    });

    it('applies maxAgeMs to the replay only, and leaves out older events that check() returns anyway', async () => {
      const at = (ageMs: number) => new Date(NOW - ageMs).toISOString();
      const paid = { data: { status: 'paid' } };
      const check = jest
        .fn()
        .mockResolvedValueOnce({
          events: [
            { ...paid, eventId: 'evt_old', timestamp: at(61_000) },
            { ...paid, eventId: 'evt_new', timestamp: at(1000) },
          ],
          cursor: '2',
          hasMore: true,
        })
        .mockResolvedValueOnce({ events: [], cursor: '3' })
        .mockResolvedValue({ events: [{ ...paid, eventId: 'evt_late', timestamp: at(90_000) }], cursor: '4' });
      const { stream, received } = openable({ check }, { cursor: '1', maxAgeMs: 60_000, heartbeatMs: 60_000 });

      await stream.open();
      await settle();
      await settle(30_000);

      expect(check.mock.calls.map(([, , limits]) => limits)).toEqual([
        { maxEvents: 100, maxAgeMs: 60_000 },
        { maxEvents: 100, maxAgeMs: 60_000 },
        { maxEvents: 100 },
      ]);
      expect(received[0].params).toMatchObject({ cursor: '1', truncated: true });
      expect(received.slice(1).map(({ params }) => params['eventId'])).toEqual(['evt_new', 'evt_late']);
    });
  });

  describe('ending', () => {
    it('ends with terminated and the reason when the server ends it', async () => {
      const { stream, received } = openable();
      await stream.open();

      stream.terminate(accessRevoked);
      stream.terminate(accessRevoked);
      await settle(HEARTBEAT_MS);

      expect(methodsOf(received)).toEqual(['active', 'terminated']);
      expect(stream.isClosed).toBe(true);
    });

    it('drops the events still queued for a reader whose entry is refused, and still sends terminated', async () => {
      const checkOwner = jest
        .fn()
        .mockResolvedValueOnce(granted)
        .mockResolvedValueOnce(granted)
        .mockResolvedValueOnce({ outcome: 'refused', reason: 'entry_disabled' });
      const { stream, buffer } = openable({}, { checkOwner });
      const unread = new EventStream({
        ...(stream as unknown as { options: EventStreamOptions }).options,
        signal: undefined,
      });
      await unread.open();

      await unread.offer(buffer.append(occurrence('evt_queued_1')));
      await unread.offer(buffer.append(occurrence('evt_queued_2')));
      await unread.offer(buffer.append(occurrence('evt_after_disable')));
      const queued: EventStreamNotification[] = [];
      for await (const notification of unread) queued.push(notification);

      expect(methodsOf(queued)).toEqual(['active', 'terminated']);
      expect(queued[1].params).toEqual({ error: entryDisabled, _meta: META });
    });

    it('drops the events still queued for a reader whose access is revoked, and still sends terminated', async () => {
      const { stream, buffer, reauthorize } = openable({}, { heartbeatMs: 310_000 });
      reauthorize.mockResolvedValue(refused);
      const unread = new EventStream({
        ...(stream as unknown as { options: EventStreamOptions }).options,
        signal: undefined,
      });
      await unread.open();

      await unread.offer(buffer.append(occurrence('evt_queued')));
      await settle(310_000);
      const queued: EventStreamNotification[] = [];
      for await (const notification of unread) queued.push(notification);

      expect(methodsOf(queued)).toEqual(['active', 'terminated']);
      expect(queued[1].params).toEqual({ error: accessRevoked, _meta: META });
    });

    it('ends when the request is cancelled, and tells who listens once', async () => {
      const { stream, buffer, received, abort } = openable();
      const closed = jest.fn();
      await stream.open();
      stream.onClose(closed);

      abort();
      stream.close();
      await stream.offer(buffer.append(occurrence('evt_late')));
      await settle(HEARTBEAT_MS);

      expect(closed).toHaveBeenCalledTimes(1);
      expect(methodsOf(received)).toEqual(['active']);
      const late = jest.fn();
      stream.onClose(late);
      expect(late).toHaveBeenCalledTimes(1);
    });

    it('is closed from the start when the request was already cancelled, and starts no timer', async () => {
      const controller = new AbortController();
      controller.abort();
      const { stream, received } = openable({}, { signal: controller.signal });

      await stream.open();
      await settle(HEARTBEAT_MS);

      expect(stream.isClosed).toBe(true);
      expect(received).toEqual([]);
    });

    it('stops the check() loop when it ends', async () => {
      const check = jest.fn().mockResolvedValue({ events: [], cursor: '1' });
      const { stream } = openable({ check });
      await stream.open();

      stream.close();
      await settle(120_000);

      expect(check).toHaveBeenCalledTimes(1);
    });
  });

  describe('with the request of its reader', () => {
    /** Which request code runs in; `undefined` outside every request. */
    const request = createRequestStore<string>();
    const readersRequest = () => request.run('reader', () => captureRequest());

    it('delivers an event with methods for its reader in that request, and one without them in none', async () => {
      const askedIn: Array<string | undefined> = [];
      const checkOwner = jest.fn(async () => {
        askedIn.push(request.getStore());
        return granted as never;
      });
      const inRequest = readersRequest();
      const match = jest.fn(() => Boolean(askedIn.push(`match for ${request.getStore()}`)));
      const filtered = openable({ match }, { checkOwner, inRequest });
      const plain = openable({}, { checkOwner, inRequest });

      for (const { stream, buffer, received } of [filtered, plain]) {
        await stream.open();
        await settle();
        askedIn.length = 0;
        await request.run('publish', () => stream.offer(buffer.append(occurrence('evt_1'))));
        await settle();

        expect(methodsOf(received)).toEqual(['active', 'event']);
        // Asked last: whether the event that waits may still be sent, by whoever reads the stream
        expect(askedIn.slice(0, -1)).toEqual(stream === filtered.stream ? ['reader', 'match for reader'] : [undefined]);
        stream.close();
      }
    });

    it('checks access again at a heartbeat, and calls check() again, in that request', async () => {
      const reauthorizedIn: Array<string | undefined> = [];
      const checkedIn: Array<string | undefined> = [];
      const { stream, reauthorize } = openable(
        {
          check: async () => {
            checkedIn.push(request.getStore());
            return { events: [], cursor: '1' };
          },
        },
        { inRequest: readersRequest(), reauthorizeEveryMs: 1 },
      );
      reauthorize.mockImplementation(async () => {
        reauthorizedIn.push(request.getStore());
        return granted;
      });
      await request.run('opener', () => stream.open());

      await settle(30_000);

      expect(reauthorizedIn).toEqual(['reader']);
      expect(checkedIn).toEqual(['opener', 'reader']);
      stream.close();
    });

    it('calls check() no more once it ended while the call waited for its turn', async () => {
      const waiting: Array<() => unknown> = [];
      const inRequest: RequestEntry = {
        run: (fn) => fn(),
        start: (fn) => {
          waiting.push(fn);
          return new Promise(() => undefined);
        },
      };
      const check = jest.fn().mockResolvedValue({ events: [], cursor: '1' });
      const { stream } = openable({ check }, { inRequest, heartbeatMs: 120_000 });
      await stream.open();
      await settle(30_000);
      expect(waiting).toHaveLength(1);

      stream.close();
      await waiting[0]();

      expect(check).toHaveBeenCalledTimes(1);
    });

    it('logs work that fails in it', async () => {
      const failure = new Error('no turn');
      const inRequest: RequestEntry = { run: (fn) => fn(), start: () => Promise.reject(failure) };
      const { stream, warn } = openable({}, { inRequest });
      await stream.open();

      await settle(HEARTBEAT_MS);

      expect(warn).toHaveBeenCalledWith('Work of stream sub_stream failed', failure);
      stream.close();
    });
  });

  describe('with 1,000 events of other places that wait for a slow match()', () => {
    const check = async () => ({ events: [], cursor: '5' });

    async function fullStream(context: Partial<EventContext> = {}) {
      let finishFirst: (matches: boolean) => void = () => undefined;
      const match = jest.fn((_event: unknown) => true as boolean | Promise<boolean>);
      match.mockImplementationOnce(() => new Promise<boolean>((resolve) => (finishFirst = resolve)));
      const buffer = new EventBuffer({ maxAgeMs: 600_000, maxEvents: 5000 });
      const { stream, received } = openable({ match, ...context }, { buffer: context.check ? undefined : buffer });
      await stream.open();
      const publish = (id: string) => stream.offer(buffer.append(occurrence(id)));
      const publishElsewhere = (id: string) => stream.offerFromElsewhere(buffer.append(occurrence(id)));
      for (let index = 1; index <= MAX_QUEUED_NOTIFICATIONS; index++) void publishElsewhere(`evt_${index}`);
      await settle();
      const last = (count: number) =>
        received.slice(-count).map(({ params }) => (params['truncated'] === true ? 'gap' : params['eventId']));
      return { stream, received, match, publish, publishElsewhere, last, finishFirst: () => finishFirst(true) };
    }

    it.each([
      ['published events', {}],
      ['an event with check()', { check }],
    ])('tells one gap when more come, on a stream of %s', async (_label, context) => {
      const { stream, received, match, publishElsewhere, last, finishFirst } = await fullStream(context);
      const passedBy = ['evt_past_1', 'evt_past_2', 'evt_past_3'].map(publishElsewhere);

      finishFirst();
      await Promise.all(passedBy);
      await publishElsewhere('evt_after');
      await settle();

      expect(match).toHaveBeenCalledTimes(MAX_QUEUED_NOTIFICATIONS + 1);
      expect(last(3)).toEqual([`evt_${MAX_QUEUED_NOTIFICATIONS}`, 'gap', 'evt_after']);
      expect(last(received.length).filter((told) => told === 'gap')).toHaveLength(1);
      const [before, gap] = received.slice(-3);
      expect(gap.params['cursor']).toBe(before.params['cursor']);
      stream.close();
    });

    it('tells a gap in each place where one passed by, between the events of its own server', async () => {
      const { stream, publish, publishElsewhere, last, finishFirst } = await fullStream();
      const offered = [
        publishElsewhere('evt_past_1'),
        publish('own_1'),
        publishElsewhere('evt_past_2'),
        publishElsewhere('evt_past_3'),
        publish('own_2'),
      ];

      finishFirst();
      await Promise.all(offered);
      await publishElsewhere('evt_after');
      await settle();

      expect(last(6)).toEqual([`evt_${MAX_QUEUED_NOTIFICATIONS}`, 'gap', 'own_1', 'gap', 'own_2', 'evt_after']);
      stream.close();
    });
  });

  it('delivers every event that its own server publishes at once', async () => {
    const buffer = new EventBuffer({ maxAgeMs: 600_000, maxEvents: 5000 });
    const { stream, received } = openable({}, { buffer });
    await stream.open();

    const published = Array.from({ length: 3 * MAX_QUEUED_NOTIFICATIONS }, (_, index) => occurrence(`evt_${index}`));
    await Promise.all(published.map((event) => stream.offer(buffer.append(event))));
    await settle();

    expect(received.slice(1).map(({ params }) => params['eventId'])).toEqual(published.map(({ eventId }) => eventId));
    stream.close();
  });

  it('replaces a queue a slow client let fill up by one confirmation with truncated', async () => {
    const buffer = new EventBuffer({ maxAgeMs: 600_000, maxEvents: 5000 });
    const { stream } = openable({}, { buffer });
    const unread = new EventStream({
      ...(stream as unknown as { options: EventStreamOptions }).options,
      signal: undefined,
    });
    await unread.open();

    for (let index = 0; index <= MAX_QUEUED_NOTIFICATIONS; index++) {
      await unread.offer(buffer.append(occurrence(`evt_${index}`)));
    }
    const queued: EventStreamNotification[] = [];
    unread.close();
    for await (const notification of unread) queued.push(notification);

    expect(queued).toHaveLength(3);
    expect(queued[0]).toMatchObject({
      method: 'notifications/events/active',
      params: { cursor: buffer.cursorAt(0), truncated: true },
    });
    expect(queued[2].params['eventId']).toBe(`evt_${MAX_QUEUED_NOTIFICATIONS}`);
  });

  describe('with limits and a client that does not read', () => {
    /** The events of `notes`, offered to a stream nobody reads, and what its reader then finds on it. */
    async function readAfter(notes: string[], limits: EventStreamOptions['limits']) {
      const { stream, buffer } = openable({}, { limits }, false);
      await stream.open();
      for (const [index, note] of notes.entries()) {
        await stream.offer(buffer.append(occurrence(`evt_${index}`, note)));
      }
      const received: EventStreamNotification[] = [];
      stream.close();
      for await (const notification of stream) received.push(notification);
      return received.map(({ method, params }) => params['eventId'] ?? methodsOf([{ method, params }])[0]);
    }

    it('counts what waits in UTF-8 bytes', async () => {
      const limits = { maxUnsentBytes: 2_500 };
      await expect(readAfter(['e'.repeat(800), 'e'.repeat(800)], limits)).resolves.toEqual([
        'active',
        'evt_0',
        'evt_1',
      ]);
      await expect(readAfter(['\u20ac'.repeat(700), '\u20ac'.repeat(700)], limits)).resolves.toEqual([
        'active',
        'evt_1',
      ]);
    });

    it.each([
      ['more bytes than maxUnsentBytes', { maxUnsentBytes: 4_000, maxUnsentBytesTotal: 10_000 }, [3_500, 2_000, 1_000]],
      [
        'more than may be queued',
        { maxUnsentBytes: Infinity, maxUnsentBytesTotal: 1_000_000 },
        Array<number>(MAX_QUEUED_NOTIFICATIONS + 1).fill(100),
      ],
    ])('counts what waits behind a gap after %s, until it is taken', async (_name, limits, sizes) => {
      const { stream, buffer } = openable({}, { limits }, false);
      const { queue, queuedBytes, share } = stream as unknown as {
        queue: EventStreamNotification[];
        queuedBytes: WeakMap<EventStreamNotification, number>;
        share: { kept: number };
      };
      const waiting = () => queue.reduce((sum, queued) => sum + (queuedBytes.get(queued) ?? 0), 0);
      await stream.open();
      for (const [index, size] of sizes.entries()) {
        await stream.offer(buffer.append(occurrence(`evt_${index}`, 'e'.repeat(size))));
        expect(share.kept).toBe(waiting());
      }

      const [gap, ...behind] = queue;
      expect(gap.params['truncated']).toBe(true);
      expect(behind.map(({ params }) => params['eventId'])).toEqual([
        `evt_${sizes.length - 2}`,
        `evt_${sizes.length - 1}`,
      ]);
      expect(waiting()).toBeGreaterThan(0);

      const reader = stream[Symbol.asyncIterator]();
      while (queue.length > 0) {
        await reader.next();
        expect(share.kept).toBe(waiting());
      }
      expect(share.kept).toBe(0);
      await reader.return?.();
    });

    it('lets go of the events of an unread stream before those it holds from a reader that waits', async () => {
      const limits = { maxUnsentBytes: Infinity, maxUnsentBytesTotal: 10_000 };
      const openWith = async (isRead: boolean) => {
        const opened = openable({}, { limits, heartbeatMs: 1_000, reauthorizeEveryMs: 500 }, false);
        await opened.stream.open();
        for (const size of isRead ? [2_400, 2_500] : [1_400, 1_500]) {
          await opened.stream.offer(opened.buffer.append(occurrence(`evt_${size}`, 'e'.repeat(size))));
        }
        opened.reauthorize.mockResolvedValue(failed);
        await settle(2_000);
        const reader = opened.stream[Symbol.asyncIterator]();
        if (isRead) await reader.next();
        return { ...opened, next: isRead ? reader.next() : undefined };
      };
      const isGap = (stream: EventStream) => {
        const { queue } = stream as unknown as { queue: EventStreamNotification[] };
        return queue[0].params['truncated'] === true;
      };
      const unread = await openWith(false);
      const held = await openWith(true);
      await settle(20_000);

      const other = new UnsentShare(limits.maxUnsentBytesTotal, jest.fn());
      expect(other.add(2_000)).toBe(true);
      expect([isGap(unread.stream), isGap(held.stream)]).toEqual([true, false]);
      other.clear();
      for (const { stream } of [unread, held]) stream.close();
      await held.next;
    });

    it('counts a reader it holds events from as waiting for stallTimeoutMs, and as one that rests after it', async () => {
      const limits = { maxUnsentBytes: Infinity, maxUnsentBytesTotal: 10_000, stallTimeoutMs: 120_000 };
      const { stream, buffer, reauthorize } = openable(
        {},
        { limits, heartbeatMs: 1_000, reauthorizeEveryMs: 500 },
        false,
      );
      await stream.open();
      for (const size of [2_400, 2_500]) {
        await stream.offer(buffer.append(occurrence(`evt_${size}`, 'e'.repeat(size))));
      }
      reauthorize.mockResolvedValue(failed);
      await settle(2_000);
      const reader = stream[Symbol.asyncIterator]();
      await reader.next();
      const next = reader.next();
      const { queue } = stream as unknown as { queue: EventStreamNotification[] };
      const isAnswerKept = () => {
        const answer = new UnsentShare(limits.maxUnsentBytesTotal, jest.fn());
        const isKept = answer.add(6_000);
        answer.clear();
        return isKept;
      };

      await settle(119_000);
      expect(isAnswerKept()).toBe(false);
      expect(queue[0].params['eventId']).toBe('evt_2400');
      await settle(1_000);
      expect(isAnswerKept()).toBe(true);
      expect(queue[0].params['truncated']).toBe(true);
      stream.close();
      await next;
    });

    it('keeps only the gap when all streams have no room for an event, and still tells why it ends', async () => {
      const limits = { maxUnsentBytes: Infinity, maxUnsentBytesTotal: 2_000 };
      const { stream, buffer } = openable({}, { limits }, false);
      await stream.open();
      await stream.offer(buffer.append(occurrence('evt_large', 'e'.repeat(3_000))));
      stream.terminate(accessRevoked);

      const received: EventStreamNotification[] = [];
      for await (const notification of stream) received.push(notification);
      expect(methodsOf(received)).toEqual(['active', 'terminated']);
      expect(received[0].params).toMatchObject({ truncated: true });
    });
  });

  describe('with check() and a client that does not read', () => {
    const TOTAL = 3 * MAX_QUEUED_NOTIFICATIONS;

    /** A stream nobody reads yet, over an upstream of `TOTAL` events. */
    async function unreadBacklog(checkMaxEvents: number) {
      const check = jest.fn(async (_args: unknown, cursor: string | null, limits?: { maxEvents?: number }) => {
        const from = Number(cursor);
        const events = Array.from({ length: Math.min(limits?.maxEvents ?? TOTAL, TOTAL - from) }, (_, index) => ({
          eventId: `evt_${from + index + 1}`,
          data: { status: 'paid' },
          cursor: String(from + index + 1),
        }));
        const end = from + events.length;
        return { events, cursor: String(end), hasMore: end < TOTAL };
      });
      const { stream } = openable({ check } as never);
      const { options } = stream as unknown as { options: EventStreamOptions };
      const unread = new EventStream({ ...options, cursor: '0', checkMaxEvents, signal: undefined });
      stream.close();
      await unread.open();
      await settle(1_000);
      return { unread, check };
    }

    it.each([100, 2 * MAX_QUEUED_NOTIFICATIONS])(
      'leaves the rest upstream, and loses none (%s a check)',
      async (max) => {
        const { unread, check } = await unreadBacklog(max);
        const checksUnread = check.mock.calls.length;
        await settle(60_000);
        expect(check).toHaveBeenCalledTimes(checksUnread);

        const received: EventStreamNotification[] = [];
        void (async () => {
          for await (const notification of unread) received.push(notification);
        })();
        await settle(1_000);
        unread.close();

        const ids = received.filter(({ method }) => method.endsWith('/event')).map(({ params }) => params['eventId']);
        expect(ids).toEqual(Array.from({ length: TOTAL }, (_, index) => `evt_${index + 1}`));
        expect(received.filter(({ params }) => params['truncated'] === true)).toEqual([]);
      },
    );

    it('leaves large events upstream, and sends all once its reader reads and its access is checked again', async () => {
      const pages = 10;
      const check = jest.fn(async (_args: unknown, cursor: string | null) => {
        const page = Number(cursor);
        if (page === pages) return { events: [], cursor };
        const events = Array.from({ length: 20 }, (_, index) => ({
          eventId: `evt_${page * 20 + index}`,
          data: { status: 'x'.repeat(100_000) },
        }));
        return { events, cursor: String(page + 1), hasMore: page + 1 < pages };
      });
      const { stream, reauthorize } = openable(
        { check } as never,
        { cursor: '0', heartbeatMs: 1_000, reauthorizeEveryMs: 2_000 },
        false,
      );
      await stream.open();
      await settle(1_000);
      expect(check.mock.calls.length).toBeLessThan(pages);

      reauthorize.mockResolvedValue(failed);
      await settle(4_000);
      const received: EventStreamNotification[] = [];
      void (async () => {
        for await (const notification of stream) received.push(notification);
      })();
      await settle(60_000);
      expect(methodsOf(received)).not.toContain('event');
      expect(stream.isClosed).toBe(false);

      reauthorize.mockResolvedValue(granted);
      await settle(5_000);
      stream.close();
      const ids = received.map(({ params }) => params['eventId']).filter(Boolean);
      expect(ids).toEqual(Array.from({ length: 20 * pages }, (_, index) => `evt_${index}`));
      expect(received.filter(({ params }) => params['truncated'] === true)).toEqual([]);
    });

    /** An upstream with an answer of check() for each of `answers`: as many events, of as many bytes. */
    function upstreamOf(answers: Array<[events: number, bytes: number]>) {
      return jest.fn(async (_args: unknown, cursor: string | null) => {
        const index = Number(cursor);
        const [count, bytes] = answers[index] ?? [0, 0];
        const events = Array.from({ length: count }, (_, event) => ({
          eventId: `evt_${index}_${event}`,
          data: { status: 'x'.repeat(bytes) },
        }));
        return { events, cursor: String(Math.min(index + 1, answers.length)), hasMore: index + 1 < answers.length };
      });
    }

    /** What a client gets that takes a notification every `everyMs`: the ids of the events, and the gaps. */
    async function readEvery(everyMs: number, check: jest.Mock, overrides: Partial<EventStreamOptions> = {}) {
      const { stream } = openable({ check } as never, { cursor: '0', heartbeatMs: 1_000, ...overrides }, false);
      await stream.open();
      const received: EventStreamNotification[] = [];
      void (async () => {
        for await (const notification of stream) {
          received.push(notification);
          await new Promise((resolve) => setTimeout(resolve, everyMs));
        }
      })();
      await settle(60_000);
      stream.close();
      const ids = received.map(({ params }) => params['eventId']).filter(Boolean);
      return { ids, gaps: received.filter(({ params }) => params['truncated'] === true).length };
    }

    it.each<[string, Array<[number, number]>, number]>([
      ['2.0 MB', Array(6).fill([20, 100_000]), 10],
      ['3.0 MB', Array(6).fill([30, 100_000]), 10],
      ['3.0 MB, in many events', Array(6).fill([100, 30_000]), 1],
      ['4.5 MB', Array(6).fill([100, 45_000]), 1],
      [
        '20 MB, then a small one',
        [
          [100, 200_000],
          [3, 100],
          [100, 200_000],
          [3, 100],
        ],
        10,
      ],
      [
        'another size each',
        [
          [1, 100],
          [19, 100_000],
          [40, 100_000],
          [5, 100],
          [18, 100_000],
          [41, 100_000],
          [2, 100],
        ],
        10,
      ],
    ])(
      'gives a client that reads every event once and no gap, with answers of %s',
      async (_title, answers, everyMs) => {
        const { ids, gaps } = await readEvery(everyMs, upstreamOf(answers));
        const all = answers.flatMap(([count], index) =>
          Array.from({ length: count }, (_, event) => `evt_${index}_${event}`),
        );

        expect(gaps).toBe(0);
        expect(ids).toEqual(all);
      },
    );

    it('asks for an answer that had no room again with the same cursor and maxAgeMs', async () => {
      const upstream = upstreamOf([
        [19, 100_000],
        [30, 100_000],
      ]);
      const { ids } = await readEvery(10, upstream, { maxAgeMs: 60_000 });

      expect(ids).toHaveLength(49);
      const limits = upstream.mock.calls.map((call) => [call[1], (call as unknown[])[2]]);
      const second = limits.filter(([cursor]) => cursor === '1');
      expect(second).toHaveLength(2);
      for (const [, asked] of second) expect(asked).toMatchObject({ maxAgeMs: expect.any(Number) });
    });

    it('gives what is published while an answer of more than maxUnsentBytes waits after that answer', async () => {
      const check = upstreamOf([[100, 45_000]]);
      const { stream } = openable({ check } as never, { cursor: '0' }, false);
      await stream.open();
      const published = new EventBuffer({ maxAgeMs: 600_000, maxEvents: 100 });
      await stream.offer(published.append(occurrence('evt_published')));
      await settle(HEARTBEAT_MS);
      stream.close();

      const received: EventStreamNotification[] = [];
      for await (const notification of stream) received.push(notification);
      const ids = received.map(({ params }) => params['eventId']).filter(Boolean);
      expect(ids).toHaveLength(101);
      expect(ids.at(-1)).toBe('evt_published');
      expect(received.filter(({ params }) => params['truncated'] === true)).toEqual([]);
    });

    it.each([
      ['2.0 MB', 20_000],
      ['4.5 MB', 45_000],
    ])('gives every answer of %s to a client that reads as fast as the event is published', async (_title, bytes) => {
      const upstream = upstreamOf(Array(3).fill([100, bytes]));
      const check = jest.fn(async (args: unknown, cursor: string | null) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return upstream(args, cursor);
      });
      const published = new EventBuffer({ maxAgeMs: 600_000, maxEvents: 10_000 });
      const { stream } = openable({ check } as never, { cursor: '0', heartbeatMs: 1_000 }, false);
      const opened = stream.open();
      await settle(5);
      await opened;
      const received: EventStreamNotification[] = [];
      void (async () => {
        for await (const notification of stream) {
          received.push(notification);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      })();
      const publisher = setInterval(() => void stream.offer(published.append(occurrence('published'))), 10);
      await settle(60_000);
      clearInterval(publisher);
      stream.close();

      const ids = received.map(({ params }) => params['eventId']).filter((id) => id && id !== 'published');
      expect(ids).toEqual([0, 1, 2].flatMap((index) => Array.from({ length: 100 }, (_, e) => `evt_${index}_${e}`)));
      expect(received.filter(({ params }) => params['truncated'] === true)).toEqual([]);
    });

    it('keeps one heartbeat behind them, however long the client does not read', async () => {
      const { unread } = await unreadBacklog(100);

      await settle(MAX_QUEUED_NOTIFICATIONS * HEARTBEAT_MS);
      unread.close();
      const received: EventStreamNotification[] = [];
      for await (const notification of unread) received.push(notification);

      expect(methodsOf(received).filter((method) => method !== 'event')).toEqual(['active', 'heartbeat']);
      expect(received.at(-1)?.params['cursor']).toBe('500');
    });
  });
});
