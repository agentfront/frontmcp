import { createMemoryStorage, sha256Hex, type NamespacedStorage } from '@frontmcp/utils';

import { type EventCheckResult, type EventEntry, type EventSubscriptionRef } from '../../common';
import { type NewEventDelivery } from '../delivery/event-outbox';
import {
  EventReplays,
  MAX_PENDING_BATCHES,
  READING_IN_TICK_MS,
  REPLAY_LEASE_MS,
  REPLAY_STOP_GRACE_MS,
  TURN_IN_TICK_MS,
  type EventReplaysOptions,
} from '../replay/event-replays';
import {
  type EventReplayState,
  type EventSubscriptionPatch,
  type EventSubscriptionRecord,
  type EventSubscriptionRevision,
} from '../subscription/event-subscription.store';

const NOW = 1_800_000_000_000;
const INTERVAL_MS = 30_000;
const REAUTHORIZE_EVERY_MS = 300_000;
type Checked = EventCheckResult<Record<string, unknown>>;

function subscription(overrides: Partial<EventSubscriptionRecord> = {}): EventSubscriptionRecord {
  return {
    id: 'sub_0001',
    principalKey: 'principal:ada',
    subscriber: { sub: 'ada', roles: [], permissions: [], scopes: [], claims: {} },
    eventName: 'ticket.updated',
    arguments: { queue: 'billing' },
    argumentsKey: '{"queue":"billing"}',
    delivery: { mode: 'webhook', url: 'https://hooks.example.com/mcp', secret: 'whsec_secret' },
    dialect: 'sep-3415',
    createdAt: NOW,
    updatedAt: NOW,
    expiresAt: NOW + 3_600_000,
    verifiedAt: NOW,
    lastAuthorizedAt: NOW,
    active: true,
    status: {},
    ...overrides,
  };
}

/** The subscription `check()` is given for a stored one: its four fields, with neither the callback nor a secret. */
function checkedFor(record: EventSubscriptionRecord): EventSubscriptionRef {
  return { id: record.id, name: 'ticket.updated', mode: 'webhook', subscriber: record.subscriber };
}

async function harness(
  storage?: NamespacedStorage,
  storedWithoutTenant?: (record: EventSubscriptionRecord) => boolean,
  retryWindowMs?: number,
) {
  const leaseStorage = storage ?? createMemoryStorage({ prefix: 'spec:events:' });
  if (!storage) await leaseStorage.connect();
  const check = jest.fn<
    Promise<Checked> | Checked,
    [Record<string, unknown>, string | null, unknown, EventSubscriptionRef]
  >();
  const event = {
    name: 'ticket.updated',
    metadata: { name: 'ticket.updated' },
    create: () => ({ check }),
    parsePayload: (data: { ticketId?: unknown }) => {
      if (typeof data.ticketId !== 'string') throw new Error('ticketId must be a string');
      return data;
    },
  } as unknown as EventEntry;
  const records = new Map<string, EventSubscriptionRecord>();
  const pendingDeliveries = new Set<string>();
  let nextDelivery = 1;
  const enqueue = jest.fn(async (_delivery: NewEventDelivery) => {
    const id = `dlv_${nextDelivery++}`;
    pendingDeliveries.add(id);
    return id;
  });
  const update = jest.fn(async (id: string, patch: EventSubscriptionPatch, revision?: EventSubscriptionRevision) => {
    const record = records.get(id);
    const isRevision =
      !revision || (record?.createdAt === revision.createdAt && record.updatedAt === revision.updatedAt);
    if (!record || !isRevision) return undefined;
    records.set(id, { ...record, ...(typeof patch === 'function' ? patch(record) : patch) });
    return records.get(id);
  });
  const warn = jest.fn();
  const logger = { child: () => ({ warn, info: jest.fn() }) };
  const reauthorize = jest.fn().mockResolvedValue({ outcome: 'granted' });
  const checkOwner = jest.fn().mockResolvedValue({ outcome: 'granted' });
  const terminate = jest.fn(async (record: EventSubscriptionRecord) => {
    records.delete(record.id);
  });
  const options: EventReplaysOptions = {
    store: { listByEvent: async () => [...records.values()], update: update as never },
    outbox: { enqueue: enqueue as never, isPending: async (id) => pendingDeliveries.has(id) },
    storage: leaseStorage,
    intervalMs: INTERVAL_MS,
    maxEvents: 100,
    maxBodyBytes: 500,
    reauthorizeEveryMs: REAUTHORIZE_EVERY_MS,
    reauthorize,
    checkOwner,
    terminate,
    storedWithoutTenant,
    retryWindowMs,
    logger: logger as never,
  };
  const replays = new EventReplays(options);
  const acknowledge = (...ids: string[]) => ids.forEach((id) => pendingDeliveries.delete(id));
  return {
    replays,
    /** The same event read by another isolate. */
    elsewhere: new EventReplays(options),
    event,
    check,
    records,
    enqueue,
    update,
    warn,
    acknowledge,
    reauthorize,
    checkOwner,
    terminate,
    storage: leaseStorage,
  };
}

function bodyOf(enqueue: jest.Mock, call: number): Record<string, unknown> {
  return JSON.parse(enqueue.mock.calls[call][0].body);
}

describe('EventReplays', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('knows an event that reads an upstream from one that does not', async () => {
    const { replays, event } = await harness();

    expect(replays.isReplayable(event)).toBe(true);
    expect(replays.isReplayable({ create: () => ({}) } as unknown as EventEntry)).toBe(false);
  });

  describe('a new subscription', () => {
    it('starts from now on a null cursor: the position of the upstream is its cursor and its watermark', async () => {
      const { replays, event, check, enqueue, update, records } = await harness();
      records.set('sub_0001', subscription());
      check.mockResolvedValue({ events: [], cursor: '5' });

      const step = await replays.begin(event, subscription(), null, 60_000);

      expect(check).toHaveBeenCalledWith({ queue: 'billing' }, null, { maxEvents: 100 }, checkedFor(subscription()));
      expect(step).toMatchObject({
        replay: { cursor: '5', watermark: '5', pending: [] },
        truncated: false,
        hasMore: false,
        replaced: false,
      });
      expect(enqueue).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith('sub_0001', { replay: step.replay }, subscription());
    });

    it('says its position was not stored when another subscribe replaced the subscription while it read', async () => {
      const { replays, event, check, records } = await harness();
      const successor = subscription({ createdAt: NOW + 1, updatedAt: NOW + 1 });
      check.mockImplementation(async () => {
        records.set(successor.id, successor);
        return { events: [], cursor: '5' };
      });

      const step = await replays.begin(event, subscription(), null, undefined);

      expect(step.replaced).toBe(true);
      expect(records.get(successor.id)).toEqual(successor);
    });

    it('replays from the cursor of its request, and keeps the watermark behind what is not acknowledged', async () => {
      const { replays, event, check, enqueue, acknowledge } = await harness();
      check.mockResolvedValue({
        events: [
          { data: { ticketId: 't-1' } },
          { data: { ticketId: 't-2' }, eventId: 'evt_upstream', timestamp: '2026-10-01T10:00:00.000Z' },
        ],
        cursor: '4',
        nextPollMs: 5000,
      });
      const record = subscription();

      const step = await replays.begin(event, record, '2', undefined);

      expect(check).toHaveBeenCalledWith({ queue: 'billing' }, '2', { maxEvents: 100 }, checkedFor(subscription()));
      expect(step.replay).toEqual({
        cursor: '4',
        watermark: '2',
        pending: [{ cursor: '4', deliveryIds: ['dlv_1', 'dlv_2'] }],
      });
      expect(enqueue.mock.calls[0][0]).toMatchObject({
        kind: 'event',
        subscriptionId: 'sub_0001',
        subscriptionCreatedAt: record.createdAt,
        eventName: 'ticket.updated',
        webhookId: expect.stringMatching(/^msg_/),
      });
      expect(bodyOf(enqueue, 0)).toEqual({
        eventId: expect.stringMatching(/^evt_/),
        name: 'ticket.updated',
        timestamp: new Date(NOW).toISOString(),
        data: { ticketId: 't-1' },
        cursor: '2',
      });
      expect(bodyOf(enqueue, 1)).toMatchObject({
        eventId: 'evt_upstream',
        timestamp: '2026-10-01T10:00:00.000Z',
        cursor: '2',
      });

      acknowledge('dlv_1');
      expect((await replays.refresh(record, step.replay)).replay.watermark).toBe('2');
      acknowledge('dlv_2');
      expect(await replays.refresh(record, step.replay)).toEqual({
        replay: { cursor: '4', watermark: '4', pending: [] },
        truncated: false,
        hasMore: false,
      });
    });

    it('says truncated when the upstream cut the cursor, or maxAgeMs left events out', async () => {
      const { replays, event, check, enqueue } = await harness();
      check.mockResolvedValueOnce({ events: [], cursor: '9', truncated: true });
      const cut = await replays.begin(event, subscription(), '1', undefined);

      const old = new Date(NOW - 3_600_000).toISOString();
      check.mockResolvedValueOnce({
        events: [{ data: { ticketId: 't-old' }, timestamp: old }, { data: { ticketId: 't-new' } }],
        cursor: '11',
      });
      const second = subscription({ id: 'sub_0002' });
      const aged = await replays.begin(event, second, '9', 60_000);

      expect(cut.truncated).toBe(true);
      expect(cut.replay.firstReadTruncated).toBe(true);
      expect(check).toHaveBeenLastCalledWith(
        { queue: 'billing' },
        '9',
        { maxEvents: 100, maxAgeMs: 60_000 },
        checkedFor(second),
      );
      expect(aged.truncated).toBe(true);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(bodyOf(enqueue, 0)).toMatchObject({ data: { ticketId: 't-new' } });
    });

    it('uses the event id as webhook-id for a subscription of the sketch dialect', async () => {
      const { replays, event, check, enqueue } = await harness();
      check.mockResolvedValue({ events: [{ data: { ticketId: 't-1' }, eventId: 'evt_7' }], cursor: '2' });

      await replays.begin(event, subscription({ dialect: 'sketch' }), '1', undefined);

      expect(enqueue.mock.calls[0][0].webhookId).toBe('evt_7');
    });

    it('keeps its position when check() throws, and leaves out data that is not the payload or is too large', async () => {
      const { replays, event, check, enqueue, warn } = await harness();
      check.mockRejectedValueOnce(new Error('upstream 503'));
      const failed = await replays.begin(event, subscription(), '3', undefined);

      check.mockResolvedValueOnce({
        events: [{ data: { ticketId: 7 } }, { data: { ticketId: 'x'.repeat(600) } }, { data: { ticketId: 't-1' } }],
        cursor: '6',
      });
      const partial = await replays.begin(event, subscription(), '3', undefined);

      expect(failed.replay).toEqual({ cursor: '3', watermark: '3', pending: [] });
      expect(warn).toHaveBeenCalledWith(
        'check() of event "ticket.updated" failed for subscription sub_0001',
        expect.any(Error),
      );
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(partial.replay.pending).toEqual([{ cursor: '6', deliveryIds: ['dlv_1'] }]);
      expect(warn).toHaveBeenCalledWith(
        'check() of event "ticket.updated" returned data that is not its payload',
        expect.any(Error),
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('over the 500 byte limit; it is not delivered'));
    });
  });

  describe('the loop of an event', () => {
    it('reads the upstream for each active subscription that has a position, at each interval', async () => {
      const { replays, event, check, records, enqueue } = await harness();
      records.set('sub_0001', subscription({ replay: { cursor: '1', watermark: '1', pending: [] } }));
      records.set(
        'sub_idle',
        subscription({ id: 'sub_idle', active: false, replay: { cursor: '1', watermark: '1', pending: [] } }),
      );
      records.set('sub_new', subscription({ id: 'sub_new' }));
      check
        .mockResolvedValueOnce({ events: [{ data: { ticketId: 't-1' } }], cursor: '2' })
        .mockResolvedValue({ events: [], cursor: '2' });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(check).toHaveBeenCalledTimes(1);
      expect(check).toHaveBeenCalledWith({ queue: 'billing' }, '1', { maxEvents: 100 }, checkedFor(subscription()));
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(records.get('sub_0001')?.replay).toEqual({
        cursor: '2',
        watermark: '1',
        pending: [{ cursor: '2', deliveryIds: ['dlv_1'] }],
      });

      await jest.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(check).toHaveBeenCalledTimes(2);
      await replays.stop();
    });

    it('reads again at once while check() has more, and waits the interval check() asks for', async () => {
      const { replays, event, check, records } = await harness();
      records.set('sub_0001', subscription({ replay: { cursor: '1', watermark: '1', pending: [] } }));
      check
        .mockResolvedValueOnce({ events: [], cursor: '2', hasMore: true })
        .mockResolvedValue({ events: [], cursor: '3', nextPollMs: 90_000 });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);
      expect(check).toHaveBeenCalledTimes(2);

      await jest.advanceTimersByTimeAsync(INTERVAL_MS * 2);
      expect(check).toHaveBeenCalledTimes(2);

      await jest.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(check).toHaveBeenCalledTimes(3);
      expect(records.get('sub_0001')?.replay).toEqual({ cursor: '3', watermark: '3', pending: [] });
      await replays.stop();
    });

    it('names each subscription to check(), also of two with the same arguments, and queues to each its own events', async () => {
      const { replays, event, check, records, enqueue } = await harness();
      const position = { cursor: '1', watermark: '1', pending: [] };
      const adas = subscription({ replay: position });
      const bobs = subscription({
        id: 'sub_0002',
        principalKey: 'principal:bob',
        subscriber: { sub: 'bob', tenantId: 'acme', roles: ['member'], permissions: [], scopes: [], claims: {} },
        replay: position,
      });
      records.set(adas.id, adas);
      records.set(bobs.id, bobs);
      check.mockImplementation((_args, _cursor, _limits, { subscriber }) => ({
        events: [{ data: { ticketId: `t-of-${subscriber.sub}` } }],
        cursor: `2-${subscriber.sub}`,
      }));

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(check.mock.calls).toEqual([
        [{ queue: 'billing' }, '1', { maxEvents: 100 }, checkedFor(adas)],
        [{ queue: 'billing' }, '1', { maxEvents: 100 }, checkedFor(bobs)],
      ]);
      const queued = enqueue.mock.calls.map(([delivery], call) => [
        delivery.subscriptionId,
        bodyOf(enqueue, call)['data'],
      ]);
      expect(queued).toEqual([
        ['sub_0001', { ticketId: 't-of-ada' }],
        ['sub_0002', { ticketId: 't-of-bob' }],
      ]);
      expect(records.get('sub_0001')?.replay?.cursor).toBe('2-ada');
      expect(records.get('sub_0002')?.replay?.cursor).toBe('2-bob');
      await replays.stop();
    });

    it('gives check() a copy of the subscription: what it changes reaches neither the next read nor the record', async () => {
      const { replays, event, check, records, checkOwner } = await harness();
      const subscriber = {
        sub: 'ada',
        roles: ['admin'],
        permissions: [],
        scopes: [],
        claims: { org: { plan: 'pro' } },
      };
      const position = { cursor: '1', watermark: '1', pending: [] };
      records.set('sub_0001', subscription({ subscriber, replay: position }));
      const expected = checkedFor(subscription({ subscriber: structuredClone(subscriber) }));
      const given: EventSubscriptionRef[] = [];
      check.mockImplementation((_args, _cursor, _limits, checked) => {
        given.push(structuredClone(checked));
        Object.assign(checked, { id: 'sub_other', name: 'other', mode: 'poll' });
        checked.subscriber.sub = 'changed-by-check';
        checked.subscriber.roles.push('owner');
        Object.assign(checked.subscriber.claims['org'] as object, { plan: 'free' });
        return { events: [], cursor: '2', hasMore: given.length === 1 };
      });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(given).toEqual([expected, expected]);
      expect(checkOwner.mock.calls.map(([record]) => record.subscriber)).toEqual([
        expected.subscriber,
        expected.subscriber,
      ]);
      expect(records.get('sub_0001')?.subscriber).toEqual(expected.subscriber);
      await replays.stop();
    });

    it('sends a gap envelope with the watermark when the upstream skipped events, to a dialect that has one', async () => {
      const { replays, event, check, records, enqueue } = await harness();
      records.set('sub_0001', subscription({ replay: { cursor: '1', watermark: '1', pending: [] } }));
      check.mockResolvedValue({ events: [], cursor: '9', truncated: true });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(enqueue.mock.calls[0][0]).toMatchObject({
        kind: 'gap',
        subscriptionId: 'sub_0001',
        body: '{"type":"gap","cursor":"9"}',
        webhookId: expect.stringMatching(/^msg_gap_/),
      });
      expect(records.get('sub_0001')?.replay).toEqual({ cursor: '9', watermark: '9', pending: [] });
      await replays.stop();
    });

    it("queues what it finds, and a gap, with the event's priority", async () => {
      const { replays, event, check, records, enqueue } = await harness();
      event.metadata.priority = 'high';
      records.set('sub_0001', subscription({ replay: { cursor: '1', watermark: '1', pending: [] } }));
      check.mockResolvedValue({ events: [{ data: { ticketId: 't-1' } }], cursor: '9', truncated: true });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(enqueue.mock.calls.map(([delivery]) => [delivery.kind, delivery.priority])).toEqual([
        ['event', 'high'],
        ['gap', 'high'],
      ]);
      await replays.stop();
    });

    it('keeps a gap for the next refresh of a subscription of the sketch dialect, and tells it once', async () => {
      const { replays, event, check, records, enqueue } = await harness();
      const record = subscription({ dialect: 'sketch', replay: { cursor: '1', watermark: '1', pending: [] } });
      records.set('sub_0001', record);
      check
        .mockResolvedValueOnce({ events: [], cursor: '9', truncated: true })
        .mockResolvedValue({ events: [], cursor: '9' });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);
      const stored = records.get('sub_0001')?.replay as EventReplayState;
      const refreshed = await replays.refresh(record, stored);
      const again = await replays.refresh(record, refreshed.replay);

      expect(enqueue).not.toHaveBeenCalled();
      expect(stored.truncated).toBe(true);
      expect(refreshed).toMatchObject({ truncated: true, replay: { cursor: '9', watermark: '9', pending: [] } });
      expect(refreshed.replay).not.toHaveProperty('truncated');
      expect(again.truncated).toBe(false);
      await replays.stop();
    });

    it('stops reading while too many batches wait for the callback', async () => {
      const { replays, event, check, records } = await harness();
      const pending = Array.from({ length: MAX_PENDING_BATCHES }, (_unused, index) => ({
        cursor: String(index + 2),
        deliveryIds: [`dlv_stuck_${index}`],
      }));
      records.set('sub_0001', subscription({ replay: { cursor: '60', watermark: '1', pending } }));
      const { outbox } = (
        replays as unknown as { options: { outbox: { isPending: (id: string) => Promise<boolean> } } }
      ).options;
      jest.spyOn(outbox, 'isPending').mockResolvedValue(true);

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(check).not.toHaveBeenCalled();
      await replays.stop();
    });

    it('asks only for the last delivery of a batch while that one waits', async () => {
      const { replays, event, check, records } = await harness();
      const pending = [{ cursor: '2', deliveryIds: ['dlv_a', 'dlv_b', 'dlv_c'] }];
      records.set('sub_0001', subscription({ replay: { cursor: '2', watermark: '1', pending } }));
      check.mockResolvedValue({ events: [], cursor: '2' });
      const { outbox } = (
        replays as unknown as { options: { outbox: { isPending: (id: string) => Promise<boolean> } } }
      ).options;
      const isPending = jest.spyOn(outbox, 'isPending').mockResolvedValue(true);

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(new Set(isPending.mock.calls.map(([id]) => id))).toEqual(new Set(['dlv_c']));
      await replays.stop();
    });

    it('reads on while one delivery is tried again and all after it are done', async () => {
      const { replays, event, check, records, acknowledge } = await harness();
      records.set('sub_0001', subscription({ replay: { cursor: '0', watermark: '0', pending: [] } }));
      check.mockImplementation((_arguments, cursor) => ({
        events: [{ data: { ticketId: 't-1' } }],
        cursor: String(Number(cursor) + 1),
      }));
      const reads = MAX_PENDING_BATCHES + 10;

      await replays.start([event]);
      for (let read = 1; read <= reads; read++) {
        await jest.advanceTimersByTimeAsync(read === 1 ? 0 : INTERVAL_MS);
        if (read > 1) acknowledge(`dlv_${read}`);
      }
      expect(check).toHaveBeenCalledTimes(reads);
      expect(records.get('sub_0001')?.replay?.watermark).toBe('0');

      acknowledge('dlv_1');
      check.mockImplementation((_arguments, cursor) => ({ events: [], cursor }));
      await jest.advanceTimersByTimeAsync(INTERVAL_MS);
      const position = String(reads);
      expect(records.get('sub_0001')?.replay).toEqual({ cursor: position, watermark: position, pending: [] });
      await replays.stop();
    });

    it('logs a turn that fails and runs the next one', async () => {
      const { replays, event, check, records, update, warn } = await harness();
      records.set('sub_0001', subscription({ replay: { cursor: '1', watermark: '1', pending: [] } }));
      check.mockResolvedValue({ events: [], cursor: '2' });
      const failure = new Error('store down');
      update.mockRejectedValueOnce(failure);

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(INTERVAL_MS);

      expect(warn).toHaveBeenCalledWith(
        'The webhook loop of event "ticket.updated" failed for subscription sub_0001',
        failure,
      );
      expect(check).toHaveBeenCalledTimes(2);
      await replays.stop();
    });

    it('logs a turn whose subscriptions could not be listed, and runs the next one', async () => {
      const { replays, event, check, records, warn } = await harness();
      records.set('sub_0001', subscription({ replay: { cursor: '1', watermark: '1', pending: [] } }));
      check.mockResolvedValue({ events: [], cursor: '1' });
      const failure = new Error('store down');
      const { store } = (replays as unknown as { options: { store: { listByEvent: () => Promise<unknown> } } }).options;
      jest.spyOn(store, 'listByEvent').mockRejectedValueOnce(failure);

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(INTERVAL_MS);

      expect(warn).toHaveBeenCalledWith('The webhook loop of event "ticket.updated" failed', failure);
      expect(check).toHaveBeenCalledTimes(1);
      await replays.stop();
    });

    it('goes on with the next subscription when one fails', async () => {
      const { replays, event, check, records, enqueue, warn } = await harness();
      const position = { cursor: '1', watermark: '1', pending: [] };
      records.set('sub_broken', subscription({ id: 'sub_broken', replay: position }));
      records.set('sub_fine', subscription({ id: 'sub_fine', replay: position }));
      check.mockResolvedValue({ events: [{ data: { ticketId: 't-1' } }], cursor: '2' });
      const failure = new Error('outbox down');
      enqueue.mockImplementationOnce(async () => {
        throw failure;
      });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(warn).toHaveBeenCalledWith(
        'The webhook loop of event "ticket.updated" failed for subscription sub_broken',
        failure,
      );
      expect(enqueue.mock.calls.map(([delivery]) => delivery.subscriptionId)).toEqual(['sub_broken', 'sub_fine']);
      expect(records.get('sub_fine')?.replay?.cursor).toBe('2');
      await replays.stop();
    });

    it('keeps what it queued before a failure, and does not queue it again on the next turn', async () => {
      const { replays, event, check, records, enqueue } = await harness();
      records.set('sub_0001', subscription({ replay: { cursor: '1', watermark: '1', pending: [] } }));
      check.mockResolvedValue({
        events: [{ data: { ticketId: 't-1' } }, { data: { ticketId: 't-2' } }, { data: { ticketId: 't-3' } }],
        cursor: '4',
      });
      let calls = 0;
      const queue = enqueue.getMockImplementation() as (delivery: NewEventDelivery) => Promise<string>;
      enqueue.mockImplementation(async (delivery) => {
        calls += 1;
        if (calls === 2) throw new Error('outbox down');
        return queue(delivery);
      });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);
      expect(records.get('sub_0001')?.replay).toEqual({
        cursor: '1',
        watermark: '1',
        pending: [{ cursor: '1', deliveryIds: ['dlv_1'] }],
        queuedAtCursor: 1,
      });
      await jest.advanceTimersByTimeAsync(INTERVAL_MS);

      const queued = enqueue.mock.calls.map(([delivery]) => JSON.parse(delivery.body).data.ticketId);
      expect(queued).toEqual(['t-1', 't-2', 't-2', 't-3']);
      expect(records.get('sub_0001')?.replay).toEqual({
        cursor: '4',
        watermark: '1',
        pending: [
          { cursor: '1', deliveryIds: ['dlv_1'] },
          { cursor: '4', deliveryIds: ['dlv_2', 'dlv_3'] },
        ],
      });
      await replays.stop();
    });

    it('keeps the batch it queued when telling a gap fails, and the gap for the next refresh', async () => {
      const { replays, event, check, records, enqueue } = await harness();
      records.set('sub_0001', subscription({ replay: { cursor: '1', watermark: '1', pending: [] } }));
      check.mockResolvedValue({ events: [{ data: { ticketId: 't-1' } }], cursor: '9', truncated: true });
      const queue = enqueue.getMockImplementation() as (delivery: NewEventDelivery) => Promise<string>;
      enqueue.mockImplementation(async (delivery) => {
        if (delivery.kind === 'gap') throw new Error('outbox down');
        return queue(delivery);
      });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(records.get('sub_0001')?.replay).toEqual({
        cursor: '9',
        watermark: '1',
        pending: [{ cursor: '9', deliveryIds: ['dlv_1'] }],
        truncated: true,
      });
      await replays.stop();
    });
  });

  describe('a turn while the lease is lost', () => {
    /** The lease holder of the event's loop. */
    function holderOf(replays: EventReplays): { holding: boolean; renew(): Promise<boolean> } {
      const holders = (replays as unknown as { holders: Map<string, { holding: boolean; renew(): Promise<boolean> }> })
        .holders;
      const holder = holders.get('ticket.updated');
      if (!holder) throw new Error('the loop has no lease holder');
      return holder;
    }

    it('reads no further subscription and stores nothing once the lease is lost during a read', async () => {
      const { replays, event, check, records } = await harness();
      const position = { cursor: '1', watermark: '1', pending: [] };
      records.set('sub_first', subscription({ id: 'sub_first', replay: position }));
      records.set('sub_second', subscription({ id: 'sub_second', replay: position }));
      let finishRead: (checked: Checked) => void = () => undefined;
      check.mockImplementationOnce(() => new Promise<Checked>((resolve) => (finishRead = resolve)));
      check.mockResolvedValue({ events: [], cursor: '2' });
      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      jest.spyOn(holderOf(replays), 'holding', 'get').mockReturnValue(false);
      finishRead({ events: [{ data: { ticketId: 't-1' } }], cursor: '2' });
      await jest.advanceTimersByTimeAsync(0);

      expect(check).toHaveBeenCalledTimes(1);
      expect(records.get('sub_first')?.replay).toEqual(position);
      expect(records.get('sub_second')?.replay).toEqual(position);
      jest.restoreAllMocks();
      await replays.stop();
    });

    it('stores nothing when the lease cannot be renewed before the write', async () => {
      const { replays, event, check, records } = await harness();
      const position = { cursor: '1', watermark: '1', pending: [] };
      records.set('sub_0001', subscription({ replay: position }));
      check.mockResolvedValue({ events: [{ data: { ticketId: 't-1' } }], cursor: '2' });
      await replays.start([event]);
      jest.spyOn(holderOf(replays), 'renew').mockResolvedValue(false);

      await jest.advanceTimersByTimeAsync(0);

      expect(check).toHaveBeenCalledTimes(1);
      expect(records.get('sub_0001')?.replay).toEqual(position);
      jest.restoreAllMocks();
      await replays.stop();
    });

    it('does not write over a position another holder stored meanwhile', async () => {
      const { replays, event, check, records } = await harness();
      records.set('sub_0001', subscription({ replay: { cursor: '1', watermark: '1', pending: [] } }));
      let finishRead: (checked: Checked) => void = () => undefined;
      check.mockImplementationOnce(() => new Promise<Checked>((resolve) => (finishRead = resolve)));
      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      const movedOn = { cursor: '7', watermark: '7', pending: [] };
      records.set('sub_0001', subscription({ replay: movedOn }));
      finishRead({ events: [{ data: { ticketId: 't-1' } }], cursor: '2' });
      await jest.advanceTimersByTimeAsync(0);

      expect(records.get('sub_0001')?.replay).toEqual(movedOn);
      await replays.stop();
    });

    it('does not move a subscription stored anew under the same id at the same position past what it missed', async () => {
      const { replays, event, check, records } = await harness();
      const position = { cursor: '1', watermark: '1', pending: [] };
      records.set('sub_0001', subscription({ replay: position, lastAuthorizedAt: NOW - 2 * REAUTHORIZE_EVERY_MS }));
      let finishRead: (checked: Checked) => void = () => undefined;
      check.mockImplementationOnce(() => new Promise<Checked>((resolve) => (finishRead = resolve)));
      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      const successor = subscription({ createdAt: NOW + 1, updatedAt: NOW + 1, replay: position });
      records.set('sub_0001', successor);
      finishRead({ events: [{ data: { ticketId: 't-1' } }], cursor: '2' });
      await jest.advanceTimersByTimeAsync(0);

      expect(records.get('sub_0001')).toEqual(successor);
      await replays.stop();
    });

    it('stores its progress after noting the check of the owner it made in the same turn', async () => {
      const { replays, event, check, records } = await harness();
      const position = { cursor: '1', watermark: '1', pending: [] };
      records.set('sub_0001', subscription({ replay: position, lastAuthorizedAt: NOW - 2 * REAUTHORIZE_EVERY_MS }));
      check.mockResolvedValue({ events: [{ data: { ticketId: 't-1' } }], cursor: '2' });
      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(records.get('sub_0001')).toMatchObject({ lastAuthorizedAt: NOW, replay: { cursor: '2' } });
      await replays.stop();
    });
  });

  describe('checking the owner of a subscription again', () => {
    const position = { cursor: '1', watermark: '1', pending: [] };
    const longAgo = NOW - 2 * REAUTHORIZE_EVERY_MS;

    it('is not done within reauthorizeEveryMs of the last check, and is done, and noted, once it passed', async () => {
      const { replays, event, check, records, reauthorize, update } = await harness();
      records.set('sub_recent', subscription({ id: 'sub_recent', replay: position }));
      records.set('sub_stale', subscription({ id: 'sub_stale', replay: position, lastAuthorizedAt: longAgo }));
      check.mockResolvedValue({ events: [], cursor: '1' });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(reauthorize).toHaveBeenCalledTimes(1);
      expect(reauthorize).toHaveBeenCalledWith(event, expect.objectContaining({ id: 'sub_stale' }));
      expect(update).toHaveBeenCalledWith('sub_stale', { lastAuthorizedAt: NOW });
      expect(check).toHaveBeenCalledTimes(2);

      await jest.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(reauthorize).toHaveBeenCalledTimes(1);
      await replays.stop();
    });

    it('ends a subscription stored before owner keys had the tenant, and reads nothing for it', async () => {
      const storedWithoutTenant = (record: EventSubscriptionRecord) => record.tenantKeyed !== true;
      const { replays, event, check, records, terminate, enqueue } = await harness(undefined, storedWithoutTenant);
      const stored = subscription({ replay: position, arguments: { queue: 'legacy' } });
      const current = subscription({ id: 'sub_current', replay: position, tenantKeyed: true });
      records.set(stored.id, stored);
      records.set(current.id, current);
      check.mockResolvedValue({ events: [{ data: { ticketId: 't-1' } }], cursor: '2' });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(terminate).toHaveBeenCalledTimes(1);
      expect(terminate).toHaveBeenCalledWith(stored, expect.any(String));
      expect(check).toHaveBeenCalledTimes(1);
      expect(check).toHaveBeenCalledWith(current.arguments, '1', { maxEvents: 100 }, checkedFor(current));
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue.mock.calls[0][0]).toMatchObject({ subscriptionId: 'sub_current' });
      await replays.stop();
    });

    it('logs an end that fails for a subscription stored before owner keys had the tenant, and reads the next one', async () => {
      const storedWithoutTenant = (record: EventSubscriptionRecord) => record.tenantKeyed !== true;
      const { replays, event, check, records, terminate, enqueue, warn } = await harness(
        undefined,
        storedWithoutTenant,
      );
      const stored = subscription({ replay: position, arguments: { queue: 'legacy' } });
      const current = subscription({ id: 'sub_current', replay: position, tenantKeyed: true });
      records.set(stored.id, stored);
      records.set(current.id, current);
      terminate.mockRejectedValueOnce(new Error('store unavailable'));
      check.mockResolvedValue({ events: [{ data: { ticketId: 't-1' } }], cursor: '2' });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(terminate).toHaveBeenCalledWith(stored, expect.any(String));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(stored.id), expect.any(Error));
      expect(check).toHaveBeenCalledTimes(1);
      expect(check).toHaveBeenCalledWith(current.arguments, '1', { maxEvents: 100 }, checkedFor(current));
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue.mock.calls[0][0]).toMatchObject({ subscriptionId: 'sub_current' });
      await replays.stop();
    });

    it('asks nothing about the owner of a subscription that is not due', async () => {
      const storedWithoutTenant = jest.fn().mockReturnValue(false);
      const { replays, event, check, records } = await harness(undefined, storedWithoutTenant);
      const record = subscription({ replay: position });
      records.set(record.id, record);
      check.mockResolvedValue({ events: [], cursor: '1', nextPollMs: 3 * INTERVAL_MS });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(2 * INTERVAL_MS);
      expect(storedWithoutTenant).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(storedWithoutTenant).toHaveBeenCalledTimes(2);
      expect(check).toHaveBeenCalledTimes(2);
      await replays.stop();
    });

    it('ends a subscription whose owner is refused, and reads nothing more for it', async () => {
      const { replays, event, check, records, reauthorize, terminate, enqueue } = await harness();
      const refused = subscription({ replay: position, lastAuthorizedAt: longAgo });
      records.set(refused.id, refused);
      reauthorize.mockResolvedValue({ outcome: 'refused', reason: 'vault closed' });
      check.mockResolvedValue({ events: [{ data: { ticketId: 't-1' } }], cursor: '2' });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(INTERVAL_MS);

      expect(terminate).toHaveBeenCalledTimes(1);
      expect(terminate).toHaveBeenCalledWith(refused, 'vault closed');
      expect(check).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      await replays.stop();
    });

    it('skips a subscription whose check could not be made, without moving its cursor, and checks it again', async () => {
      const { replays, event, check, records, reauthorize, terminate, update, warn } = await harness();
      records.set('sub_0001', subscription({ replay: position, lastAuthorizedAt: longAgo }));
      const failure = new Error('the upstream timed out');
      reauthorize.mockResolvedValueOnce({ outcome: 'failed', error: failure }).mockRejectedValueOnce(failure);
      check.mockResolvedValue({ events: [{ data: { ticketId: 't-1' } }], cursor: '2' });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(INTERVAL_MS);

      expect(check).not.toHaveBeenCalled();
      expect(terminate).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(records.get('sub_0001')?.replay).toEqual(position);
      expect(warn).toHaveBeenCalledWith('The access of subscription sub_0001 could not be checked', failure);

      await jest.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(reauthorize).toHaveBeenCalledTimes(3);
      expect(check).toHaveBeenCalledWith({ queue: 'billing' }, '1', { maxEvents: 100 }, checkedFor(subscription()));
      expect(records.get('sub_0001')?.replay?.cursor).toBe('2');
      await replays.stop();
    });
  });

  describe("checking a WAG principal's entry", () => {
    const position = { cursor: '1', watermark: '1', pending: [] };

    it('is done on every turn, within reauthorizeEveryMs too, and ends the subscription once it is not live', async () => {
      const { replays, event, check, records, reauthorize, checkOwner, terminate } = await harness();
      const agent = subscription({ replay: position });
      records.set(agent.id, agent);
      checkOwner
        .mockResolvedValueOnce({ outcome: 'granted' })
        .mockResolvedValueOnce({ outcome: 'refused', reason: 'entry_disabled' });
      check.mockResolvedValue({ events: [], cursor: '1' });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);
      expect(check).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(checkOwner).toHaveBeenCalledTimes(2);
      expect(reauthorize).not.toHaveBeenCalled();
      expect(terminate).toHaveBeenCalledWith(agent, 'entry_disabled');
      expect(check).toHaveBeenCalledTimes(1);
      await replays.stop();
    });

    it('skips the turn, its cursor where it was, while the entry cannot be checked', async () => {
      const { replays, event, check, records, checkOwner, terminate } = await harness();
      records.set('sub_0001', subscription({ replay: position }));
      checkOwner.mockResolvedValueOnce({ outcome: 'failed', error: new Error('registry down') });
      check.mockResolvedValue({ events: [{ data: { ticketId: 't-1' } }], cursor: '2' });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(check).not.toHaveBeenCalled();
      expect(terminate).not.toHaveBeenCalled();
      expect(records.get('sub_0001')?.replay).toEqual(position);

      await jest.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(records.get('sub_0001')?.replay?.cursor).toBe('2');
      await replays.stop();
    });
    it('is checked before each read while check() has more, and ends the subscription between reads', async () => {
      const { replays, event, check, records, checkOwner, terminate } = await harness();
      const agent = subscription({ replay: position });
      records.set(agent.id, agent);
      checkOwner
        .mockResolvedValueOnce({ outcome: 'granted' })
        .mockResolvedValueOnce({ outcome: 'refused', reason: 'entry_disabled' });
      check.mockResolvedValue({ events: [], cursor: '2', hasMore: true });

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(checkOwner).toHaveBeenCalledTimes(2);
      expect(check).toHaveBeenCalledTimes(1);
      expect(terminate).toHaveBeenCalledWith(agent, 'entry_disabled');
      await replays.stop();
    });

    it('is checked before the first read of a new subscription, which an entry no longer live ends', async () => {
      const { replays, event, check, records, checkOwner, terminate, enqueue } = await harness();
      const agent = subscription();
      records.set(agent.id, agent);
      checkOwner.mockResolvedValueOnce({ outcome: 'refused', reason: 'entry_disabled' });
      check.mockResolvedValue({ events: [{ data: { ticketId: 't-1' } }], cursor: '2' });

      const step = await replays.begin(event, agent, '1', undefined);

      expect(check).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(terminate).toHaveBeenCalledWith(agent, 'entry_disabled');
      expect(step).toEqual({ replay: position, truncated: false, hasMore: false, replaced: false });
    });

    it('stores no first position on a subscription that replaced the refused one under the same id', async () => {
      const { replays, event, records, checkOwner, terminate } = await harness();
      const agent = subscription();
      const successor = subscription({ createdAt: NOW + 1, updatedAt: NOW + 1, replay: { ...position, cursor: '7' } });
      records.set(agent.id, agent);
      checkOwner.mockResolvedValueOnce({ outcome: 'refused', reason: 'entry_disabled' });
      terminate.mockImplementationOnce(async () => {
        records.set(agent.id, successor);
      });

      await replays.begin(event, agent, '1', undefined);

      expect(records.get(agent.id)).toEqual(successor);
    });

    it('stores no first position on a subscription that replaced it under the same id during the first read', async () => {
      const { replays, event, check, records } = await harness();
      const agent = subscription();
      const successor = subscription({ createdAt: NOW + 1, updatedAt: NOW + 1, replay: { ...position, cursor: '7' } });
      records.set(agent.id, agent);
      check.mockImplementationOnce(async () => {
        records.set(agent.id, successor);
        return { events: [], cursor: '2' };
      });

      const step = await replays.begin(event, agent, '1', undefined);

      expect(step.replay.cursor).toBe('2');
      expect(records.get(agent.id)).toEqual(successor);
    });

    it('leaves a new subscription at the cursor of its request while the entry cannot be checked', async () => {
      const { replays, event, check, records, checkOwner, terminate } = await harness();
      const agent = subscription();
      records.set(agent.id, agent);
      checkOwner.mockResolvedValueOnce({ outcome: 'failed', error: new Error('registry down') });
      check.mockResolvedValue({ events: [{ data: { ticketId: 't-1' } }], cursor: '2' });

      await replays.begin(event, agent, '1', undefined);

      expect(check).not.toHaveBeenCalled();
      expect(terminate).not.toHaveBeenCalled();
      expect(records.get(agent.id)?.replay).toEqual(position);

      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);
      expect(check).toHaveBeenCalledWith({ queue: 'billing' }, '1', { maxEvents: 100 }, checkedFor(subscription()));
      expect(records.get(agent.id)?.replay?.cursor).toBe('2');
      await replays.stop();
    });

    it('keeps the maxAgeMs of a new subscription for the first read the loop makes once the entry can be checked', async () => {
      const { replays, event, check, records, checkOwner, enqueue } = await harness();
      const agent = subscription();
      records.set(agent.id, agent);
      checkOwner.mockResolvedValueOnce({ outcome: 'failed', error: new Error('registry down') });
      const hourAgo = new Date(NOW - 3_600_000).toISOString();
      check.mockResolvedValue({
        events: [{ data: { ticketId: 't-old' }, timestamp: hourAgo }, { data: { ticketId: 't-new' } }],
        cursor: '2',
      });

      await replays.begin(event, agent, '1', 60_000);
      await jest.advanceTimersByTimeAsync(10_000);
      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      expect(check).toHaveBeenCalledWith(
        { queue: 'billing' },
        '1',
        { maxEvents: 100, maxAgeMs: 70_000 },
        checkedFor(subscription()),
      );
      expect(enqueue).toHaveBeenCalledTimes(2);
      expect(bodyOf(enqueue, 0)).toMatchObject({ data: { ticketId: 't-new' } });
      expect(enqueue.mock.calls[1][0]).toMatchObject({ kind: 'gap' });
      expect(records.get(agent.id)?.replay?.notBefore).toBeUndefined();
      await replays.stop();
    });
  });

  describe('a refresh', () => {
    it('stores what it settled while the loop has not moved on', async () => {
      const { replays, records } = await harness();
      const replay = { cursor: '4', watermark: '2', pending: [{ cursor: '4', deliveryIds: ['dlv_gone'] }] };
      records.set('sub_0001', subscription({ replay }));

      await replays.refresh(subscription({ replay }), replay);

      expect(records.get('sub_0001')?.replay).toEqual({ cursor: '4', watermark: '4', pending: [] });
    });

    it('settles a finished batch into the unfinished one before it, and moves the watermark past both with that one', async () => {
      const { replays, enqueue, acknowledge } = await harness();
      const pending: EventReplayState['pending'] = [];
      for (const cursor of ['2', '3', '4', '5']) {
        pending.push({ cursor, deliveryIds: [await enqueue({} as NewEventDelivery)] });
      }
      const replay = { cursor: '5', watermark: '1', pending };
      acknowledge('dlv_2', 'dlv_4');

      const step = await replays.refresh(subscription(), replay);
      const settled = [
        { cursor: '3', deliveryIds: ['dlv_1'] },
        { cursor: '5', deliveryIds: ['dlv_3'] },
      ];
      expect(step.replay).toEqual({ cursor: '5', watermark: '1', pending: settled });

      acknowledge('dlv_1');
      const { replay: next } = await replays.refresh(subscription(), step.replay);
      expect(next).toEqual({ cursor: '5', watermark: '3', pending: [settled[1]] });
    });

    it('keeps the position the loop reached meanwhile instead of writing an older one', async () => {
      const { replays, records } = await harness();
      const stale = { cursor: '4', watermark: '4', pending: [] };
      const advanced = { cursor: '9', watermark: '4', pending: [{ cursor: '9', deliveryIds: ['dlv_7'] }] };
      records.set('sub_0001', subscription({ replay: advanced }));

      const step = await replays.refresh(subscription({ replay: stale }), stale);

      expect(step.replay.watermark).toBe('4');
      expect(records.get('sub_0001')?.replay).toEqual(advanced);
    });

    it('stores nothing on a subscription that replaced it under the same id', async () => {
      const { replays, records } = await harness();
      const replay = { cursor: '4', watermark: '2', pending: [] };
      const successor = subscription({ createdAt: NOW + 1, updatedAt: NOW + 1, replay });
      records.set('sub_0001', successor);

      await replays.refresh(subscription({ replay }), replay);

      expect(records.get('sub_0001')).toEqual(successor);
    });
  });

  describe('the turns of a loop', () => {
    /** The private `schedule()`, as a lease lost and acquired again during a turn calls it. */
    function scheduleAgain(replays: EventReplays, event: EventEntry): void {
      (replays as unknown as { schedule(event: EventEntry, delayMs: number): void }).schedule(event, 0);
    }

    it('run one at a time when the loop is scheduled again while a turn runs', async () => {
      const { replays, event, check, records } = await harness();
      records.set('sub_0001', subscription({ replay: { cursor: '1', watermark: '1', pending: [] } }));
      let finishTurn: (checked: Checked) => void = () => undefined;
      check.mockImplementationOnce(() => new Promise<Checked>((resolve) => (finishTurn = resolve)));
      check.mockResolvedValue({ events: [], cursor: '1' });
      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      scheduleAgain(replays, event);
      await jest.advanceTimersByTimeAsync(0);
      expect(check).toHaveBeenCalledTimes(1);
      finishTurn({ events: [], cursor: '1' });
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(INTERVAL_MS);

      expect(check).toHaveBeenCalledTimes(2);
      await replays.stop();
    });

    it('schedule no turn once stop() began, even when the turn in flight ends after it', async () => {
      const { replays, event, check, records } = await harness();
      records.set('sub_0001', subscription({ replay: { cursor: '1', watermark: '1', pending: [] } }));
      let finishTurn: (checked: Checked) => void = () => undefined;
      check.mockImplementationOnce(() => new Promise<Checked>((resolve) => (finishTurn = resolve)));
      check.mockResolvedValue({ events: [], cursor: '1' });
      await replays.start([event]);
      await jest.advanceTimersByTimeAsync(0);

      const stopping = replays.stop();
      finishTurn({ events: [], cursor: '1' });
      await jest.advanceTimersByTimeAsync(0);
      await stopping;
      await jest.advanceTimersByTimeAsync(3 * INTERVAL_MS);

      expect(check).toHaveBeenCalledTimes(1);
    });

    it('let stop() end within the grace when check() never answers, the leases left to expire', async () => {
      const { replays, event, check, records, storage, warn } = await harness();
      records.set('sub_0001', subscription({ replay: { cursor: '1', watermark: '1', pending: [] } }));
      check.mockReturnValue(new Promise<Checked>(() => undefined));
      const otherEvent = { ...event, name: 'ticket.closed' } as EventEntry;
      const leaseOf = (eventName: string) => storage.get(`replay-lease:${sha256Hex(eventName).slice(0, 32)}`);
      await replays.start([event, otherEvent]);
      await jest.advanceTimersByTimeAsync(0);
      expect(check).toHaveBeenCalledTimes(2);

      let stopped = false;
      const stopping = replays.stop().then(() => (stopped = true));
      await jest.advanceTimersByTimeAsync(REPLAY_STOP_GRACE_MS);

      expect(stopped).toBe(true);
      await stopping;
      expect(await leaseOf(event.name)).not.toBeNull();
      expect(await leaseOf(otherEvent.name)).not.toBeNull();
      expect(warn).toHaveBeenCalledWith(
        'The webhook loop of event "ticket.updated" did not end within 3000 ms; its lease expires by itself',
      );

      await jest.advanceTimersByTimeAsync(REPLAY_LEASE_MS);
      expect(await leaseOf(event.name)).toBeNull();
      expect(await leaseOf(otherEvent.name)).toBeNull();
    });

    it('schedule no turn when a check takes the lease while stop() runs', async () => {
      const storage = createMemoryStorage({ prefix: 'spec:events:', enableSweeper: false });
      await storage.connect();
      const { replays, event, check, records } = await harness(storage);
      records.set('sub_0001', subscription({ replay: { cursor: '1', watermark: '1', pending: [] } }));
      check.mockResolvedValue({ events: [], cursor: '1' });
      const key = `replay-lease:${sha256Hex(event.name).slice(0, 32)}`;
      await storage.set(key, 'another-process', { ttlSeconds: 30 });
      await replays.start([event]);
      await storage.delete(key);
      let openStore: () => void = () => undefined;
      const set = storage.set.bind(storage);
      const gatedSet = jest.spyOn(storage, 'set').mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve) => (openStore = resolve));
        return set(...args);
      });
      await jest.advanceTimersByTimeAsync(REPLAY_LEASE_MS / 3);
      expect(gatedSet).toHaveBeenCalled();

      const stopping = replays.stop();
      openStore();
      await stopping;

      expect(jest.getTimerCount()).toBe(0);
      expect(await storage.get(key)).toBeNull();
      jest.restoreAllMocks();
    });
  });

  describe("the turn of a clock's tick", () => {
    const at = (cursor: string): EventReplayState => ({ cursor, watermark: cursor, pending: [] });

    it('reads for a while, and in the next one first for those who were left, wherever it comes', async () => {
      const { replays, elsewhere, event, check, records } = await harness();
      for (const id of ['sub_a', 'sub_b', 'sub_c']) records.set(id, subscription({ id, replay: at('1') }));
      check.mockImplementation(() => {
        jest.setSystemTime(Date.now() + READING_IN_TICK_MS / 2);
        return { events: [], cursor: '1' };
      });
      const readFor = () => check.mock.calls.splice(0).map(([, , , { id }]) => id);

      await replays.readInTick([event]);
      expect(readFor()).toEqual(['sub_a', 'sub_b']);

      jest.setSystemTime(NOW + 60_000);
      await elsewhere.readInTick([event]);
      expect(readFor()).toEqual(['sub_c', 'sub_a']);
    });

    it('waits for a slow check(), and gives one up before the next tick, of which it queues nothing', async () => {
      const { replays, elsewhere, event, check, records, enqueue } = await harness();
      for (const id of ['sub_a', 'sub_b']) records.set(id, subscription({ id, replay: at('1') }));
      const found = { events: [{ eventId: 'evt_1', data: { ticketId: 't-1' } }], cursor: '2' };
      const afterMs = (ms: number) => () => new Promise<Checked>((resolve) => setTimeout(() => resolve(found), ms));
      const queued = () => enqueue.mock.calls.map(([{ subscriptionId }]) => subscriptionId);
      const tick = async (place: EventReplays, minute: number) => {
        jest.setSystemTime(NOW + minute * 60_000);
        const reading = place.readInTick([event]);
        await jest.advanceTimersByTimeAsync(TURN_IN_TICK_MS);
        await reading;
      };

      check.mockImplementationOnce(afterMs(70_000)).mockImplementationOnce(afterMs(40_000));
      await tick(replays, 0);
      expect(queued()).toEqual([]);
      await tick(elsewhere, 1);

      expect(check).toHaveBeenCalledTimes(2);
      expect(queued()).toEqual(['sub_b']);
      expect(records.get('sub_b')?.replay?.cursor).toBe('2');
      expect(records.get('sub_a')?.replay?.cursor).toBe('1');
    });

    it('queues no further item once it is given up, and the next turn goes on with that one', async () => {
      const { replays, elsewhere, event, check, records, enqueue } = await harness();
      records.set('sub_a', subscription({ id: 'sub_a', replay: at('1') }));
      const items = ['evt_1', 'evt_2', 'evt_3'].map((eventId) => ({ eventId, data: { ticketId: 't-1' } }));
      check.mockResolvedValue({ events: items, cursor: '2' });
      enqueue.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, TURN_IN_TICK_MS + 1_000));
        return 'dlv_slow';
      });
      const queued = () => enqueue.mock.calls.map((_, call) => bodyOf(enqueue, call)['eventId']);

      const reading = replays.readInTick([event]);
      await jest.advanceTimersByTimeAsync(TURN_IN_TICK_MS + 1_000);
      await reading;
      expect(queued()).toEqual(['evt_1']);

      jest.setSystemTime(NOW + 60_000);
      await elsewhere.readInTick([event]);
      expect(queued()).toEqual(['evt_1', 'evt_2', 'evt_3']);
      expect(records.get('sub_a')?.replay?.cursor).toBe('2');
    });

    it('sends an item it queues a second time with the same webhook-id', async () => {
      const { replays, elsewhere, event, check, records, enqueue } = await harness();
      records.set('sub_a', subscription({ id: 'sub_a', replay: at('1') }));
      const items = ['evt_1', 'evt_2'].map((eventId) => ({ eventId, data: { ticketId: 't-1' } }));
      check.mockResolvedValue({ events: items, cursor: '2' });
      enqueue
        .mockImplementationOnce(async () => 'dlv_first')
        .mockImplementationOnce(() => new Promise<string>(() => undefined));

      const reading = replays.readInTick([event]);
      await jest.advanceTimersByTimeAsync(TURN_IN_TICK_MS);
      await reading;
      jest.setSystemTime(NOW + 60_000);
      await elsewhere.readInTick([event]);

      const sent = enqueue.mock.calls.map(([{ webhookId }], call) => [bodyOf(enqueue, call)['eventId'], webhookId]);
      expect(sent.map(([eventId]) => eventId)).toEqual(['evt_1', 'evt_2', 'evt_1', 'evt_2']);
      expect(sent.slice(2)).toEqual(sent.slice(0, 2));
      expect(sent[0][1]).not.toBe(sent[1][1]);
    });

    it('keeps the webhook-id of an item as long as its delivery may be tried again', async () => {
      const { replays, event, check, records, storage } = await harness(undefined, undefined, 7_200_000);
      records.set('sub_a', subscription({ id: 'sub_a', replay: at('1') }));
      const stored = jest.spyOn(storage, 'setIfAbsent');
      const items = [{ eventId: 'evt_1', data: { ticketId: 't-1' } }, { data: { ticketId: 't-2' } }];
      check.mockResolvedValue({ events: items, cursor: '2' });

      await replays.readInTick([event]);

      const kept = stored.mock.calls.filter(([key]) => key.startsWith('message:'));
      expect(kept.map(([, , options]) => options)).toEqual([{ ttlSeconds: 7_200 }]);
    });

    it.each(['is given up', 'fails'])('keeps the gap of events that were too old when queuing then %s', async (how) => {
      const { replays, event, check, records, enqueue } = await harness();
      const replay = { ...at('1'), notBefore: NOW - 1_000 };
      records.set('sub_a', subscription({ id: 'sub_a', dialect: 'sketch', replay }));
      const tooOld = { data: { ticketId: 't-0' }, timestamp: new Date(NOW - 60_000).toISOString() };
      check.mockResolvedValue({
        events: [tooOld, ...['t-1', 't-2'].map((ticketId) => ({ data: { ticketId } }))],
        cursor: '2',
      });
      enqueue.mockImplementationOnce(async () => {
        if (how === 'fails') throw new Error('outbox down');
        await new Promise((resolve) => setTimeout(resolve, TURN_IN_TICK_MS + 1_000));
        return 'dlv_slow';
      });

      const reading = replays.readInTick([event]);
      await jest.advanceTimersByTimeAsync(TURN_IN_TICK_MS + 1_000);
      await reading;

      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(records.get('sub_a')?.replay).toMatchObject({ cursor: '1', truncated: true });
    });

    it('queues a page once when the next page of it is given up, tick after tick', async () => {
      const { replays, elsewhere, event, check, records, enqueue } = await harness();
      records.set('sub_a', subscription({ id: 'sub_a', replay: at('1') }));
      check.mockImplementation((_arguments, cursor) =>
        cursor === '1'
          ? { events: [{ data: { ticketId: 't-1' } }], cursor: '2', hasMore: true }
          : new Promise<Checked>(() => undefined),
      );

      for (const [minute, place] of [replays, elsewhere, replays].entries()) {
        jest.setSystemTime(NOW + minute * 60_000);
        const reading = place.readInTick([event]);
        await jest.advanceTimersByTimeAsync(TURN_IN_TICK_MS);
        await reading;
      }

      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(records.get('sub_a')?.replay?.cursor).toBe('2');
    });

    it('waits the time that check() asked for, also in another isolate', async () => {
      const { replays, elsewhere, event, check, records } = await harness();
      records.set('sub_0001', subscription({ replay: at('1') }));
      check.mockResolvedValue({ events: [], cursor: '1', nextPollMs: 180_000 });
      const start = NOW + 30_000;

      jest.setSystemTime(start);
      await replays.readInTick([event]);
      for (const minute of [1, 2]) {
        jest.setSystemTime(start + minute * 60_000);
        await elsewhere.readInTick([event]);
      }
      expect(check).toHaveBeenCalledTimes(1);

      // A little early, as ticks do not come at the same second of each minute
      jest.setSystemTime(start + 180_000 - 2_000);
      await elsewhere.readInTick([event]);
      expect(check).toHaveBeenCalledTimes(2);
    });

    it('fails for an event whose lease the store does not give, once the others were read', async () => {
      const { replays, event, check, records, storage } = await harness();
      records.set('sub_0001', subscription({ replay: at('1') }));
      const other = { ...event, name: 'ticket.closed' } as EventEntry;
      const { set } = storage;
      jest.spyOn(storage, 'set').mockImplementation(async (key, ...rest) => {
        if (key === `replay-lease:${sha256Hex(event.name).slice(0, 32)}`) throw new Error('the database is locked');
        return set.call(storage, key, ...rest);
      });
      const order: string[] = [];
      check.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        order.push('the other one was read');
        return { events: [], cursor: '1' };
      });

      const reading = replays.readInTick([event, other]).catch((error: Error) => order.push(error.message));
      await jest.advanceTimersByTimeAsync(5_000);
      await reading;

      expect(order).toEqual(['the other one was read', 'the database is locked']);
    });

    it('is made by one isolate at a time', async () => {
      const { replays, elsewhere, event, check, records, enqueue } = await harness();
      records.set('sub_0001', subscription({ replay: at('1') }));
      check.mockResolvedValue({ events: [{ data: { ticketId: 't-1' } }], cursor: '2' });

      await Promise.all([replays.readInTick([event]), elsewhere.readInTick([event])]);

      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(records.get('sub_0001')?.replay).toMatchObject({ cursor: '2', watermark: '1' });
    });

    it('ends the subscription of an owner who was refused, and goes on with the next one', async () => {
      const { replays, event, check, records, checkOwner, terminate } = await harness();
      for (const id of ['sub_a', 'sub_b']) records.set(id, subscription({ id, replay: at('1') }));
      check.mockResolvedValue({ events: [], cursor: '1' });
      checkOwner.mockResolvedValueOnce({ outcome: 'refused', reason: 'revoked' });

      await replays.readInTick([event]);

      expect(terminate).toHaveBeenCalledWith(expect.objectContaining({ id: 'sub_a' }), 'revoked');
      expect(check.mock.calls.map(([, , , { id }]) => id)).toEqual(['sub_b']);
    });
  });

  describe('two processes', () => {
    it('run the loop of an event in one process, and in the other once the first stopped', async () => {
      const first = await harness();
      const second = await harness(first.storage);
      for (const each of [first, second]) {
        each.records.set('sub_0001', subscription({ replay: { cursor: '1', watermark: '1', pending: [] } }));
        each.check.mockResolvedValue({ events: [], cursor: '1' });
      }

      await first.replays.start([first.event]);
      await second.replays.start([second.event]);
      await jest.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(first.check).toHaveBeenCalled();
      expect(second.check).not.toHaveBeenCalled();

      await first.replays.stop();
      const callsOfFirst = first.check.mock.calls.length;
      await jest.advanceTimersByTimeAsync(REPLAY_LEASE_MS);

      expect(second.check).toHaveBeenCalled();
      expect(first.check).toHaveBeenCalledTimes(callsOfFirst);
      await second.replays.stop();
    });
  });
});
