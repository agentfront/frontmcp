import { createMemoryStorage, getRuntimeContext, type NamespacedStorage } from '@frontmcp/utils';

import { eventsConfigSchema } from '../../common/metadata/event.metadata';
import {
  EventOutbox,
  MAX_RETRIES_IN_TICK,
  OUTBOX_SWEEP_INTERVAL_MS,
  type EventDeliveryOutcome,
  type EventDeliveryRecord,
  type EventOutboxOptions,
  type NewEventDelivery,
} from '../delivery/event-outbox';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  return { ...actual, getRuntimeContext: jest.fn(actual.getRuntimeContext) };
});

const NOW = 1_800_000_000_000;
const defaults = eventsConfigSchema.parse({}).webhook.delivery;
const settings = { ...defaults, backoffMs: 1_000 };
const delivered: EventDeliveryOutcome = { result: 'delivered' };
const failed: EventDeliveryOutcome = { result: 'failed', category: 'http_5xx' };

function delivery(overrides: Partial<NewEventDelivery> = {}): NewEventDelivery {
  return {
    kind: 'event',
    subscriptionId: 'sub_0001',
    eventName: 'order.created',
    body: '{"eventId":"evt_1"}',
    webhookId: 'msg_1',
    ...overrides,
  };
}

async function sharedStorage(): Promise<NamespacedStorage> {
  const storage = createMemoryStorage({ prefix: 'spec:events:' });
  await storage.connect();
  return storage;
}

interface Harness {
  outbox: EventOutbox;
  attempt: jest.Mock<Promise<EventDeliveryOutcome>, [EventDeliveryRecord, AbortSignal?]>;
  count: jest.Mock;
  warn: jest.Mock;
  storage: NamespacedStorage;
}

async function outboxOver(
  storage: NamespacedStorage,
  overrides: Partial<EventOutboxOptions> = {},
  outcomes: EventDeliveryOutcome[] = [],
): Promise<Harness> {
  const attempt = jest.fn<Promise<EventDeliveryOutcome>, [EventDeliveryRecord, AbortSignal?]>();
  for (const outcome of outcomes) attempt.mockResolvedValueOnce(outcome);
  attempt.mockResolvedValue(delivered);
  const count = jest.fn();
  const warn = jest.fn();
  const outbox = new EventOutbox({
    storage,
    durable: true,
    settings,
    attempt,
    metrics: { count },
    logger: { child: () => ({ warn }) } as never,
    random: () => 1,
    ...overrides,
  });
  return { outbox, attempt, count, warn, storage };
}

async function newOutbox(overrides: Partial<EventOutboxOptions> = {}, outcomes: EventDeliveryOutcome[] = []) {
  return outboxOver(await sharedStorage(), overrides, outcomes);
}

/** Lets timers that are due fire, and the promises they start settle. */
async function advance(ms: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms);
}

describe('EventOutbox', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.mocked(getRuntimeContext).mockReset();
    jest.mocked(getRuntimeContext).mockImplementation(jest.requireActual('@frontmcp/utils').getRuntimeContext);
  });

  describe('a delivery', () => {
    it('is stored, attempted once and removed when the callback acknowledges it', async () => {
      const { outbox, attempt, count } = await newOutbox();

      await outbox.enqueue(delivery());
      await expect(outbox.depth()).resolves.toBe(1);
      await advance(0);

      expect(attempt).toHaveBeenCalledTimes(1);
      expect(attempt.mock.calls[0][0]).toMatchObject({
        id: expect.stringMatching(/^dlv_/),
        kind: 'event',
        subscriptionId: 'sub_0001',
        body: '{"eventId":"evt_1"}',
        webhookId: 'msg_1',
        attempt: 0,
        firstAttemptAt: NOW,
      });
      await expect(outbox.depth()).resolves.toBe(0);
      expect(count).toHaveBeenCalledWith('delivered', 'order.created');
    });

    it('is removed without a retry when it is dropped', async () => {
      const { outbox, attempt, count } = await newOutbox({}, [{ result: 'dropped', reason: 'refused' }]);

      await outbox.enqueue(delivery());
      await advance(settings.retryWindowMs);

      expect(attempt).toHaveBeenCalledTimes(1);
      await expect(outbox.depth()).resolves.toBe(0);
      expect(count).toHaveBeenCalledWith('dropped', 'order.created');
    });

    it('keeps its body and its webhook-id on every attempt', async () => {
      const { outbox, attempt } = await newOutbox({}, [failed, failed]);

      await outbox.enqueue(delivery());
      await advance(10_000);

      expect(attempt).toHaveBeenCalledTimes(3);
      for (const [record] of attempt.mock.calls) {
        expect(record).toMatchObject({ body: '{"eventId":"evt_1"}', webhookId: 'msg_1' });
      }
      expect(attempt.mock.calls.map(([record]) => record.attempt)).toEqual([0, 1, 2]);
    });
  });

  describe('retries', () => {
    it('wait twice as long after each failed attempt, up to the maximum', async () => {
      const slow = { ...settings, maxAttempts: 9, maxBackoffMs: 8_000 };
      const { outbox, attempt } = await newOutbox({ settings: slow });
      const startedAt: number[] = [];
      attempt.mockImplementation(async () => {
        startedAt.push(Date.now() - NOW);
        return startedAt.length <= 8 ? failed : delivered;
      });

      await outbox.enqueue(delivery());
      await advance(60_000);

      expect(startedAt).toEqual([0, 1000, 3000, 7000, 15_000, 23_000, 31_000, 39_000, 47_000]);
    });

    /** When the attempts of a delivery that always fails start, in seconds. */
    async function attemptsWith(own: Partial<typeof defaults>): Promise<number[]> {
      const { outbox, attempt } = await newOutbox({ settings: { ...defaults, ...own } });
      const queuedAt = Date.now();
      const startedAt: number[] = [];
      attempt.mockImplementation(async () => {
        startedAt.push((Date.now() - queuedAt) / 1000);
        return failed;
      });
      await outbox.enqueue(delivery());
      await advance(3_600_000);
      return startedAt;
    }

    it('are spread over almost seven minutes where no backoffMs is set', async () => {
      await expect(attemptsWith({})).resolves.toEqual([0, 5, 25, 105, 405]);
    });

    it('wait no longer than maxBackoffMs there too, and five minutes again before each further attempt', async () => {
      await expect(attemptsWith({ maxBackoffMs: 30_000 })).resolves.toEqual([0, 5, 25, 55, 85]);
      await expect(attemptsWith({ maxAttempts: 6 })).resolves.toEqual([0, 5, 25, 105, 405, 705]);
    });

    it('double from the backoffMs a server sets, up to a minute', async () => {
      await expect(attemptsWith({ backoffMs: 5_000 })).resolves.toEqual([0, 5, 15, 35, 75]);
      await expect(attemptsWith({ backoffMs: 40_000 })).resolves.toEqual([0, 40, 100, 160, 220]);
    });

    it('end with one when the retry window ends, not after it', async () => {
      await expect(attemptsWith({ retryWindowMs: 60_000 })).resolves.toEqual([0, 5, 25, 60]);
    });

    it('wait a random part less than the full backoff', async () => {
      const { outbox, attempt } = await newOutbox({ random: () => 0 }, [failed]);

      await outbox.enqueue(delivery());
      await advance(499);
      expect(attempt).toHaveBeenCalledTimes(1);

      await advance(1);
      expect(attempt).toHaveBeenCalledTimes(2);
    });

    it('count each failed attempt', async () => {
      const { outbox, count } = await newOutbox({}, [failed, failed]);

      await outbox.enqueue(delivery());
      await advance(10_000);

      expect(count.mock.calls.map(([counter]) => counter)).toEqual(['retried', 'retried', 'delivered']);
    });

    it('stop after the last attempt: the delivery is abandoned, logged and counted', async () => {
      const { outbox, attempt, count, warn } = await newOutbox({}, new Array(5).fill(failed));

      await outbox.enqueue(delivery());
      await advance(settings.retryWindowMs);

      expect(attempt).toHaveBeenCalledTimes(settings.maxAttempts);
      await expect(outbox.depth()).resolves.toBe(0);
      expect(count).toHaveBeenLastCalledWith('abandoned', 'order.created');
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Delivery dlv_\S+ of event "order\.created" to subscription sub_0001 is abandoned after 5 attempt\(s\): http_5xx$/,
        ),
      );
    });

    it('stop once the retry window is over, whatever attempts are left', async () => {
      const patient = { ...settings, maxAttempts: 100, retryWindowMs: 10_000, maxBackoffMs: 4_000 };
      const { outbox, attempt, count } = await newOutbox({ settings: patient });
      attempt.mockResolvedValue(failed);

      await outbox.enqueue(delivery());
      await advance(60_000);

      expect(attempt).toHaveBeenCalledTimes(5);
      expect(count).toHaveBeenLastCalledWith('abandoned', 'order.created');
    });

    it('treat an attempt that throws as a failed one', async () => {
      const { outbox, attempt, warn } = await newOutbox();
      attempt.mockReset();
      const failure = new Error('flow crashed');
      attempt.mockRejectedValueOnce(failure).mockResolvedValue(delivered);

      await outbox.enqueue(delivery());
      await advance(1000);

      expect(attempt).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^The attempt of delivery dlv_\S+ threw$/), failure);
      await expect(outbox.depth()).resolves.toBe(0);
    });
  });

  describe('a delivery to a suspended subscription', () => {
    const HOUR = 3_600_000;

    /** An outbox over a subscription that is suspended until `refresh`; what waits for it is attempted by `answer`. */
    async function suspendedOutbox(
      overrides: Partial<EventOutboxOptions> = {},
      answer: () => Promise<EventDeliveryOutcome> = async () => delivered,
    ) {
      const storage = await sharedStorage();
      let suspendedSince: number | undefined = NOW;
      const isSuspended = jest.fn(async () => suspendedSince !== undefined);
      const attemptNow = async () => (suspendedSince === undefined ? answer() : { result: 'waiting', suspendedSince });
      const over = async () => {
        const harness = await outboxOver(storage, { isSuspended, ...overrides });
        harness.attempt.mockImplementation(attemptNow as () => Promise<EventDeliveryOutcome>);
        harness.outbox.start();
        return harness;
      };
      const refresh = () => (suspendedSince = undefined);
      const suspend = () => (suspendedSince = Date.now());
      return { ...(await over()), isSuspended, refresh, suspend, over };
    }

    it('waits for the refresh however long it takes, without an attempt or a use of the store meanwhile', async () => {
      const { outbox, attempt, count, storage, isSuspended, refresh } = await suspendedOutbox();
      for (const webhookId of ['msg_1', 'msg_2', 'msg_3']) await outbox.enqueue(delivery({ webhookId }));
      await advance(OUTBOX_SWEEP_INTERVAL_MS);
      expect(attempt).toHaveBeenCalledTimes(3);
      isSuspended.mockClear();
      const used = (['get', 'set', 'setIfEquals'] as const).map((operation) => jest.spyOn(storage, operation));

      await advance(24 * HOUR);

      expect(attempt).toHaveBeenCalledTimes(3);
      for (const operation of used) expect(operation).not.toHaveBeenCalled();
      // One look at the subscription each time, not one for each delivery
      expect(isSuspended).toHaveBeenCalledTimes((24 * HOUR) / OUTBOX_SWEEP_INTERVAL_MS);
      await expect(outbox.depth()).resolves.toBe(3);

      refresh();
      await advance(OUTBOX_SWEEP_INTERVAL_MS);
      await expect(outbox.depth()).resolves.toBe(0);
      expect(count.mock.calls.map(([counter]) => counter)).toEqual(['delivered', 'delivered', 'delivered']);
      expect(attempt.mock.calls.every(([record]) => record.attempt === 0)).toBe(true);
      await outbox.stop();
    });

    it('starts again in the order it was queued, within the slots of one subscriber', async () => {
      const answers: Array<() => void> = [];
      const answer = () =>
        new Promise<EventDeliveryOutcome>((resolve) => answers.push(() => resolve({ result: 'delivered' })));
      const { outbox, attempt, storage, refresh, over } = await suspendedOutbox({}, answer);
      const queued = Array.from({ length: 9 }, (_, index) => `msg_${index}`);
      for (const webhookId of queued) {
        await outbox.enqueue(delivery({ webhookId }));
        await advance(1);
      }
      await advance(HOUR);
      attempt.mockClear();
      const stored = await storage.keys('outbox:*');
      jest.spyOn(storage, 'keys').mockResolvedValue([...stored].reverse());

      refresh();
      await advance(OUTBOX_SWEEP_INTERVAL_MS);

      expect(attempt).toHaveBeenCalledTimes(4);
      // Those that wait for a slot are held again, so a process that starts now does not take them
      const next = await over();
      await advance(0);
      expect(next.attempt).not.toHaveBeenCalled();
      await next.outbox.stop();
      for (let made = 0; made < queued.length; made++) {
        answers[made]();
        await advance(0);
      }
      expect(attempt.mock.calls.map(([record]) => record.webhookId)).toEqual(queued);
      await outbox.stop();
    });

    it.each([
      ['when the subscription was suspended', undefined, [0, 4_000, 7_000]],
      // The first look was four seconds later
      ['at its first look when nobody knows since when', { result: 'waiting' }, [0, 3_000]],
    ] as const)('keeps the attempts and the retry window it had left %s', async (_case, firstLook, attemptsAt) => {
      const patient = { ...settings, maxAttempts: 100, retryWindowMs: 10_000, maxBackoffMs: 4_000 };
      const { outbox, attempt, count, refresh, suspend } = await suspendedOutbox(
        { settings: patient },
        async () => failed,
      );
      refresh();
      await outbox.enqueue(delivery());
      await advance(3_000);
      expect(attempt).toHaveBeenCalledTimes(3);
      suspend();
      if (firstLook) attempt.mockResolvedValueOnce(firstLook);
      await advance(HOUR);
      expect(attempt).toHaveBeenCalledTimes(4);
      attempt.mockClear();

      refresh();
      const startedAt: number[] = [];
      const refreshedAt = Date.now();
      attempt.mockImplementation(async () => {
        startedAt.push(Date.now() - refreshedAt);
        return failed;
      });
      await advance(HOUR);

      const [first] = startedAt;
      expect(startedAt.map((time) => time - first)).toEqual(attemptsAt);
      expect(attempt.mock.calls[0][0].attempt).toBe(3);
      expect(count).toHaveBeenLastCalledWith('abandoned', 'order.created');
      await outbox.stop();
    });

    it('is given up when its window was over before the subscription was suspended, so a dead callback stores no more', async () => {
      const short = { ...settings, retryWindowMs: 500 };
      const { outbox, attempt, warn, refresh, suspend } = await suspendedOutbox(
        { settings: short },
        async () => failed,
      );
      refresh();
      await outbox.enqueue(delivery());
      await advance(499);
      attempt.mockResolvedValue({ result: 'waiting', suspendedSince: NOW + 500 });
      suspend();
      await advance(1);

      await expect(outbox.depth()).resolves.toBe(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('the subscription is suspended'));
      await outbox.stop();
    });

    it('is found by the process that starts next, and started by one of two', async () => {
      const { outbox, storage, refresh, over } = await suspendedOutbox();
      const deliveryId = await outbox.enqueue(delivery());
      await advance(0);
      await outbox.stop();
      const next = [await over(), await over()];

      await advance(HOUR);
      for (const { attempt } of next) expect(attempt).not.toHaveBeenCalled();
      await expect(next[0].outbox.isPending(deliveryId)).resolves.toBe(true);

      refresh();
      await advance(OUTBOX_SWEEP_INTERVAL_MS);
      expect(next[0].attempt.mock.calls.length + next[1].attempt.mock.calls.length).toBe(1);
      await expect(storage.keys('outbox:*')).resolves.toEqual([]);
      for (const process of next) await process.outbox.stop();
    });

    it('costs a stop no use of the store, and is started by the next process although the lease was not given up', async () => {
      const { outbox, storage, refresh, over } = await suspendedOutbox();
      const queued = ['msg_1', 'msg_2', 'msg_3'];
      for (const webhookId of queued) await outbox.enqueue(delivery({ webhookId }));
      await advance(OUTBOX_SWEEP_INTERVAL_MS);
      const used = (['get', 'setIfEquals'] as const).map((operation) => jest.spyOn(storage, operation));

      await outbox.stop();
      for (const operation of used) expect(operation).not.toHaveBeenCalled();
      const leases = await Promise.all((await storage.keys('outbox:*')).map((key) => storage.get(key)));
      for (const stored of leases) expect(JSON.parse(stored as string).leaseUntil).toBeGreaterThan(Date.now());

      refresh();
      const next = await over();
      await advance(0);
      expect(next.attempt.mock.calls.map(([record]) => record.webhookId)).toEqual(queued);
      await expect(storage.keys('outbox:*')).resolves.toEqual([]);
      await next.outbox.stop();
    });

    it('is dropped soon after its subscription ended', async () => {
      const { outbox, count, refresh } = await suspendedOutbox({}, async () => ({ result: 'dropped', reason: 'gone' }));
      await outbox.enqueue(delivery());
      await advance(HOUR);

      refresh();
      await advance(OUTBOX_SWEEP_INTERVAL_MS);

      await expect(outbox.depth()).resolves.toBe(0);
      expect(count).toHaveBeenLastCalledWith('dropped', 'order.created');
      await outbox.stop();
    });

    it('waits on while its subscription cannot be read, and holds up no other delivery', async () => {
      const { outbox, attempt, warn, isSuspended, refresh, storage } = await suspendedOutbox();
      for (const subscriptionId of ['sub_0001', 'sub_0002']) await outbox.enqueue(delivery({ subscriptionId }));
      await advance(0);
      const failure = new Error('store down');
      refresh();
      isSuspended.mockRejectedValueOnce(failure);
      const other = await outboxOver(storage);
      await other.outbox.enqueue(delivery({ subscriptionId: 'sub_other' }));
      await other.outbox.stop();
      attempt.mockClear();

      await advance(OUTBOX_SWEEP_INTERVAL_MS);
      expect(warn.mock.calls).toEqual([[expect.stringMatching(/sub_000\d could not be read/), failure]]);
      expect(attempt).toHaveBeenCalledTimes(2);

      await advance(OUTBOX_SWEEP_INTERVAL_MS);
      await expect(outbox.depth()).resolves.toBe(0);
      await outbox.stop();
    });

    it('has all of its window when it waited for its owner before, and then for the refresh', async () => {
      const unchecked: EventDeliveryOutcome = { result: 'waiting', reason: 'owner-unchecked' };
      const { outbox, attempt, refresh } = await suspendedOutbox();
      attempt.mockResolvedValueOnce(unchecked);
      await outbox.enqueue(delivery());
      await advance(HOUR);
      expect(attempt).toHaveBeenCalledTimes(2);

      refresh();
      await advance(OUTBOX_SWEEP_INTERVAL_MS);

      const [sent] = attempt.mock.calls[2];
      expect(sent).toMatchObject({ attempt: 0, firstAttemptAt: NOW + HOUR + OUTBOX_SWEEP_INTERVAL_MS });
      expect(sent.ownerWaitSince).toBeUndefined();
      expect(sent.suspendedSince).toBeUndefined();
      await outbox.stop();
    });

    it('waits for its owner again when both are the reason, each wait left off the window', async () => {
      const unchecked: EventDeliveryOutcome = { result: 'waiting', reason: 'owner-unchecked' };
      const answer = jest.fn<Promise<EventDeliveryOutcome>, []>().mockResolvedValueOnce(unchecked);
      answer.mockResolvedValue(failed);
      const short = { ...settings, maxAttempts: 100, retryWindowMs: 10_000 };
      const { outbox, count, refresh } = await suspendedOutbox({ settings: short }, answer);
      await outbox.enqueue(delivery());
      await advance(HOUR);

      refresh();
      await advance(OUTBOX_SWEEP_INTERVAL_MS + 30_000);
      expect(count).not.toHaveBeenCalledWith('abandoned', 'order.created');
      await advance(HOUR);

      expect(count).toHaveBeenLastCalledWith('abandoned', 'order.created');
      // The wait for the owner, then attempts after 0, 1, 3, 7 and 10 seconds
      expect(answer).toHaveBeenCalledTimes(6);
      await outbox.stop();
    });
  });

  describe('a delivery whose owner could not be checked', () => {
    const unchecked: EventDeliveryOutcome = { result: 'waiting', reason: 'owner-unchecked' };

    it('is kept past the retry window while the check cannot be made, and sent once it can', async () => {
      const { outbox, attempt, count } = await newOutbox();
      attempt.mockResolvedValue(unchecked);

      await outbox.enqueue(delivery());
      await advance(settings.retryWindowMs * 2);
      await expect(outbox.depth()).resolves.toBe(1);
      expect(count).not.toHaveBeenCalledWith('abandoned', expect.anything());

      attempt.mockResolvedValue(delivered);
      await advance(30_000);
      await expect(outbox.depth()).resolves.toBe(0);
      expect(count).toHaveBeenLastCalledWith('delivered', 'order.created');
      expect(attempt.mock.calls.every(([record]) => record.attempt === 0)).toBe(true);
    });

    it('keeps the retry window it had left for the attempts after the wait', async () => {
      const patient = { ...settings, maxAttempts: 100, retryWindowMs: 10_000, maxBackoffMs: 4_000 };
      const { outbox, attempt, count } = await newOutbox({ settings: patient }, [unchecked, unchecked, unchecked]);
      attempt.mockResolvedValue(failed);

      await outbox.enqueue(delivery());
      await advance(150_000);

      // Three waits of 30 s, then the five failed attempts a 10 s window holds, as without a wait
      expect(attempt).toHaveBeenCalledTimes(8);
      expect(count).toHaveBeenLastCalledWith('abandoned', 'order.created');
    });
  });

  describe('concurrency', () => {
    it('keeps at most `concurrency` attempts in flight', async () => {
      const narrow = { ...settings, concurrency: 2 };
      const { outbox, attempt } = await newOutbox({ settings: narrow });
      const finish: Array<(outcome: EventDeliveryOutcome) => void> = [];
      attempt.mockImplementation(() => new Promise((resolve) => finish.push(resolve)));

      for (let index = 0; index < 5; index++) {
        await outbox.enqueue(delivery({ webhookId: `msg_${index}`, subscriptionId: `sub_${index}` }));
      }
      await advance(0);
      expect(attempt).toHaveBeenCalledTimes(2);

      finish[0](delivered);
      await advance(0);
      expect(attempt).toHaveBeenCalledTimes(3);

      for (const done of finish.splice(1)) done(delivered);
      await advance(0);
      for (const done of finish.splice(1)) done(delivered);
      await advance(0);
      expect(attempt).toHaveBeenCalledTimes(5);
    });
  });

  describe('slots per subscriber', () => {
    it('starts a delivery of another owner while one owner holds its share of the slots', async () => {
      const narrow = { ...settings, concurrency: 2 };
      const { outbox, attempt } = await newOutbox({ settings: narrow });
      const finish: Array<(outcome: EventDeliveryOutcome) => void> = [];
      attempt.mockImplementation(() => new Promise((resolve) => finish.push(resolve)));

      for (let index = 0; index < 4; index++) {
        const slow = { webhookId: `msg_slow_${index}`, subscriptionId: `sub_slow_${index}` };
        await outbox.enqueue(delivery({ ...slow, principalKey: 'principal:slow' }));
      }
      await outbox.enqueue(
        delivery({ webhookId: 'msg_bob', subscriptionId: 'sub_bob', principalKey: 'principal:bob' }),
      );
      await advance(0);

      expect(attempt.mock.calls.map(([record]) => record.principalKey)).toEqual(['principal:slow', 'principal:bob']);
      for (const done of finish.splice(0)) done(delivered);
      await advance(0);
      expect(attempt).toHaveBeenCalledTimes(3);
    });

    it('takes concurrencyPerSubscriber, never more than concurrency', async () => {
      const wide = { ...settings, concurrency: 3, concurrencyPerSubscriber: 2 };
      const { outbox, attempt } = await newOutbox({ settings: wide });
      attempt.mockImplementation(() => new Promise(() => undefined));

      for (let index = 0; index < 4; index++) {
        await outbox.enqueue(
          delivery({ webhookId: `msg_${index}`, subscriptionId: `sub_${index}`, principalKey: 'principal:ada' }),
        );
      }
      await advance(0);

      expect(attempt).toHaveBeenCalledTimes(2);
    });
  });

  describe('failing subscriptions', () => {
    const MINUTE = 60_000;
    /** The callback of each subscription: whether it hangs until its attempt times out, and how often it failed in a row. */
    interface Callback {
      hangs: boolean;
      failures: number;
    }

    /** An outbox whose attempts take as long as a callback that hangs, and end and count as in `events:deliver`. */
    async function outboxTo(
      callbacks: Map<string, Callback>,
      slots: Partial<EventOutboxOptions['settings']> = {},
      storage?: NamespacedStorage,
      durable = true,
    ) {
      const used = storage ?? (await sharedStorage());
      const harness = await outboxOver(used, { settings: { ...settings, ...slots }, durable });
      const inFlight = new Map<string, number>();
      harness.attempt.mockImplementation(async ({ subscriptionId }, signal) => {
        const callback = callbacks.get(subscriptionId) ?? { hangs: false, failures: 0 };
        if (!callback.hangs) {
          callback.failures = 0;
          return delivered;
        }
        inFlight.set(subscriptionId, (inFlight.get(subscriptionId) ?? 0) + 1);
        const isEnded = await new Promise<boolean>((resolve) => {
          setTimeout(() => resolve(false), settings.timeoutMs);
          signal?.addEventListener('abort', () => resolve(true));
        });
        inFlight.set(subscriptionId, (inFlight.get(subscriptionId) ?? 0) - 1);
        if (isEnded) return { result: 'waiting' };
        callback.failures += 1;
        return { result: 'failed', category: 'timeout', failures: callback.failures };
      });
      let queued = 0;
      /** Queue a delivery to a subscription, by default with an owner of its own; gives its `webhook-id`. */
      const queue = async (subscriptionId: string, overrides: Partial<NewEventDelivery> = {}) => {
        const webhookId = `msg_${++queued}`;
        const principalKey = `principal:${subscriptionId}`;
        await harness.outbox.enqueue(delivery({ subscriptionId, principalKey, webhookId, ...overrides }));
        await advance(0);
        return webhookId;
      };
      /** The deliveries attempted so far, by subscription, in the order their attempts started. */
      const started = () => harness.attempt.mock.calls.map(([record]) => record.subscriptionId);
      const wasAttempted = (webhookId: string) =>
        harness.attempt.mock.calls.some(([record]) => record.webhookId === webhookId);
      /** How many attempts are in flight to callbacks that hang. */
      const hanging = () => [...inFlight.values()].reduce((sum, count) => sum + count, 0);
      return { ...harness, queue, started, wasAttempted, hanging };
    }

    /** Callbacks that hang, with this many failures so far, of `prefix_0`, `prefix_1` and so on. */
    const hangingCallbacks = (count: number, prefix = 'sub_dead', failures = 0) =>
      new Map<string, Callback>(
        Array.from({ length: count }, (_, index) => [`${prefix}_${index}`, { hangs: true, failures }]),
      );

    it('share the slots of one subscriber, so the others are served at once while many callbacks hang', async () => {
      const callbacks = hangingCallbacks(20);
      const { queue, wasAttempted, hanging } = await outboxTo(callbacks);
      const share = Math.ceil(settings.concurrency / 4);

      for (let second = 0; second < 15 * 60; second += 10) {
        if (second % 30 === 0) for (const id of callbacks.keys()) await queue(id);
        // Until each of them failed five times they are not known to fail, and hold every slot
        if (second >= 120) {
          expect(hanging()).toBeLessThanOrEqual(share);
          expect(wasAttempted(await queue('sub_healthy'))).toBe(true);
        }
        await advance(10_000);
      }
    }, 60_000);

    it('get their slots in turns, however many deliveries wait for one of them', async () => {
      const callbacks = hangingCallbacks(3, 'sub', 1);
      const { attempt, queue, started } = await outboxTo(callbacks, { concurrency: 4, concurrencyPerSubscriber: 1 });
      for (const id of callbacks.keys()) await queue(id);
      await advance(settings.timeoutMs);

      for (let index = 0; index < 4; index++) await queue('sub_0');
      await queue('sub_1');
      const routine = await queue('sub_2');
      const urgent = await queue('sub_2', { priority: 'high' });
      const before = started().length;
      await advance(11 * settings.timeoutMs);

      const turns = started().slice(before);
      for (let index = 0; index + 3 <= turns.length; index += 3) {
        expect(turns.slice(index, index + 3).sort()).toEqual(['sub_0', 'sub_1', 'sub_2']);
      }
      expect(turns.length).toBeGreaterThanOrEqual(9);
      const order = attempt.mock.calls.map(([record]) => record.webhookId);
      expect(order.find((id) => id === urgent || id === routine)).toBe(urgent);
    });

    it('all get to the failures that suspend them', async () => {
      const callbacks = hangingCallbacks(30);
      const { queue } = await outboxTo(callbacks);

      // 30 subscriptions, 20 failures each, 4 at a time: 25 minutes, and the first minutes with every slot
      for (let minute = 0; minute < 26; minute++) {
        for (const id of callbacks.keys()) await queue(id);
        await advance(MINUTE);
      }

      expect(Math.min(...[...callbacks.values()].map(({ failures }) => failures))).toBeGreaterThanOrEqual(20);
    }, 60_000);

    it('are those with more failures in a row than one subscriber has slots', async () => {
      const callbacks = hangingCallbacks(3);
      const slots = { concurrency: 9, concurrencyPerSubscriber: 2, maxAttempts: 1 };
      const { queue, hanging } = await outboxTo(callbacks, slots);
      const queueAll = async () => {
        for (const id of callbacks.keys()) for (let index = 0; index < 2; index++) await queue(id);
      };

      await queueAll();
      expect(hanging()).toBe(6);
      await advance(settings.timeoutMs);
      // Two failures each: one bad moment for both of the slots a subscriber has
      await queueAll();
      expect(hanging()).toBe(6);
      await advance(settings.timeoutMs);

      await queueAll();
      expect(hanging()).toBe(2);
    });

    /** Six callbacks that hang and `sub_back`, which hung too, with two deliveries that wait for its turn. */
    async function withOneToRecover(concurrencyPerSubscriber = 1) {
      const callbacks = hangingCallbacks(6, 'sub_dead', 9);
      const back: Callback = { hangs: true, failures: 9 };
      callbacks.set('sub_back', back);
      const harness = await outboxTo(callbacks, { concurrencyPerSubscriber });
      for (const id of callbacks.keys()) await harness.queue(id);
      await advance(settings.timeoutMs + settings.backoffMs);
      expect(harness.hanging()).toBe(concurrencyPerSubscriber);
      const waiting = [await harness.queue('sub_back'), await harness.queue('sub_back')];
      expect(waiting.map(harness.wasAttempted)).toEqual([false, false]);
      /** One attempt of each of the seven, the time in which the turn of `sub_back` comes. */
      const roundMs = 7 * settings.timeoutMs;
      return { ...harness, back, waiting, roundMs };
    }

    it('take the slots of their owner again once a delivery arrives, with all that waits', async () => {
      const { back, waiting, roundMs, queue, wasAttempted } = await withOneToRecover();

      back.hangs = false;
      await advance(roundMs);

      expect(waiting.map(wasAttempted)).toEqual([true, true]);
      expect(wasAttempted(await queue('sub_back'))).toBe(true);
    });

    it('take the slots of their owner again once a refresh ended the count', async () => {
      const { back, roundMs, hanging } = await withOneToRecover();

      back.failures = 0;
      await advance(roundMs);

      // The one the failing subscriptions share, and the one of its owner
      expect(hanging()).toBe(2);
    });

    it('take the slots of their owner again at once when this process answers the refresh', async () => {
      const { outbox, started, hanging } = await withOneToRecover(2);
      const attemptsOfIt = () => started().filter((id) => id === 'sub_back').length;
      const made = attemptsOfIt();

      outbox.noteRefresh({ subscriptionId: 'sub_unknown' });
      await advance(0);
      expect(hanging()).toBe(2);
      outbox.noteRefresh({ subscriptionId: 'sub_back' });
      await advance(0);

      // Beside the two the failing subscriptions share, both of its owner
      expect(hanging()).toBe(4);
      expect(attemptsOfIt()).toBe(made + 2);
    });

    it('take the slots of their owner again after a refresh when they were suspended, also in another process', async () => {
      let isRefreshed = false;
      const isSuspended: EventOutboxOptions['isSuspended'] = async ({ subscriptionId }) =>
        subscriptionId === 'sub_back' && !isRefreshed;
      const slots = { ...settings, concurrencyPerSubscriber: 1 };
      const { outbox, attempt } = await outboxOver(await sharedStorage(), { settings: slots, isSuspended });
      attempt.mockImplementation(async ({ subscriptionId, attempt: made }, signal) => {
        if (made === 0) return { result: 'failed', category: 'timeout', failures: 9 };
        if (subscriptionId === 'sub_back') return isRefreshed ? delivered : { result: 'waiting' };
        // It keeps the one slot the failing subscriptions share
        return new Promise((resolve) => signal?.addEventListener('abort', () => resolve({ result: 'waiting' })));
      });
      outbox.start();
      const backId = await outbox.enqueue(delivery({ subscriptionId: 'sub_back', principalKey: 'principal:back' }));
      await advance(settings.backoffMs);
      await outbox.enqueue(delivery({ subscriptionId: 'sub_dead', principalKey: 'principal:dead' }));
      await advance(settings.backoffMs);
      expect(attempt).toHaveBeenCalledTimes(4);

      isRefreshed = true;
      await advance(OUTBOX_SWEEP_INTERVAL_MS);

      await expect(outbox.isPending(backId)).resolves.toBe(false);
      await outbox.stop();
    });

    it.each([
      [
        'stay failing when one fails for a subscription that is no longer stored',
        { result: 'failed', category: 'timeout' },
        1,
      ],
      ['are failing no longer when one is dropped because they are gone', { result: 'dropped', reason: 'gone' }, 2],
      ['are failing no longer when one arrives', delivered, 2],
      [
        'are failing no longer when the callback refuses one for good, as it answers',
        { result: 'dropped', reason: 'refused' },
        2,
      ],
    ] as const)('%s', async (_case, outcome, attemptsAtOnce) => {
      const callbacks = hangingCallbacks(2, 'sub_dead', 9);
      const { attempt, queue, hanging } = await outboxTo(callbacks, { concurrencyPerSubscriber: 1, maxAttempts: 1 });
      for (const id of callbacks.keys()) await queue(id);
      await advance(settings.timeoutMs);

      attempt.mockResolvedValueOnce(outcome);
      await queue('sub_dead_0');
      for (const id of callbacks.keys()) await queue(id);

      // One is the slot the failing subscriptions share, a second the one of the owner
      expect(hanging()).toBe(attemptsAtOnce);
    });

    it.each([
      ['arrives', delivered],
      ['is refused for good', { result: 'dropped', reason: 'refused' }],
      ['is dropped', { result: 'dropped', reason: 'replaced' }],
    ] as const)('stay failing when a delivery of an ended one with their id %s', async (_case, outcome) => {
      const callbacks = hangingCallbacks(2, 'sub_dead', 9);
      const { attempt, queue, hanging } = await outboxTo(callbacks, { concurrencyPerSubscriber: 1, maxAttempts: 1 });
      const ended = { subscriptionCreatedAt: NOW - MINUTE };
      const stored = { subscriptionCreatedAt: NOW };
      // In flight when the newer one starts to fail
      attempt.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, settings.timeoutMs + 1_000));
        return outcome;
      });
      await queue('sub_dead_0', { ...ended, principalKey: 'principal:before' });
      for (const id of callbacks.keys()) await queue(id, stored);
      await advance(settings.timeoutMs + 1_000);

      for (const id of callbacks.keys()) await queue(id, stored);

      expect(hanging()).toBe(1);
    });

    it('leave neither their failures nor what waits of them to a newer subscription with their id', async () => {
      const callbacks = hangingCallbacks(1, 'sub_dead', 9);
      const { outbox, queue, hanging } = await outboxTo(callbacks, { concurrencyPerSubscriber: 1, maxAttempts: 1 });
      const ended = { subscriptionId: 'sub_dead_0', subscriptionCreatedAt: NOW - MINUTE };
      const stored = { subscriptionId: 'sub_dead_0', subscriptionCreatedAt: NOW };
      for (let index = 0; index < 4; index++) await queue('sub_dead_0', ended);
      await advance(settings.timeoutMs + 1_000);
      expect(outbox.waitingCount(ended)).toBe(2);
      expect(outbox.failingForMs(ended)).toBe(1_000);

      expect(outbox.waitingCount(stored)).toBe(0);
      expect(outbox.failingForMs(stored)).toBe(0);
      await queue('sub_dead_0', stored);
      expect(hanging()).toBe(2);
      outbox.noteRefresh(stored);
      await queue('sub_dead_0', stored);

      expect(outbox.waitingCount(stored)).toBe(1);
      expect(outbox.waitingCount(ended)).toBe(2);
    });

    it('leave the slots of their owner to its other subscriptions', async () => {
      const callbacks = hangingCallbacks(1, 'sub_dead', 9);
      const { queue, wasAttempted } = await outboxTo(callbacks, { concurrencyPerSubscriber: 1 });
      const ofAda = { principalKey: 'principal:ada' };
      await queue('sub_dead_0', ofAda);
      await advance(settings.timeoutMs);
      await queue('sub_dead_0', ofAda);

      expect(wasAttempted(await queue('sub_healthy', ofAda))).toBe(true);

      // Also when that slot was taken, and theirs wait for longer
      callbacks.set('sub_slow', { hangs: true, failures: 0 });
      await queue('sub_slow', ofAda);
      await advance(1_000);
      for (let index = 0; index < 3; index++) await queue('sub_dead_0', ofAda);
      const waiting = await queue('sub_healthy', ofAda);
      expect(wasAttempted(waiting)).toBe(false);
      await advance(settings.timeoutMs - 1_000);
      expect(wasAttempted(waiting)).toBe(true);
    });

    it.each([
      ['a quarter of the slots, where one subscriber may have them all', 8, 8, 2],
      ['a quarter of them rounded down', 7, 7, 1],
      ['one slot, where there are fewer than four', 3, 3, 1],
      ['the slots of one subscriber, where those are fewer', 16, 2, 2],
    ])('share no more than %s', async (_name, concurrency, concurrencyPerSubscriber, share) => {
      const callbacks = hangingCallbacks(4, 'sub_dead', 20);
      const { queue, hanging } = await outboxTo(callbacks, { concurrency, concurrencyPerSubscriber });
      for (const id of callbacks.keys()) await queue(id);
      await advance(3 * settings.timeoutMs);

      for (const id of callbacks.keys()) await queue(id);

      expect(hanging()).toBe(share);
    });

    it('take a slot kept for high-priority deliveries too, as they share it with nobody else', async () => {
      const callbacks = hangingCallbacks(4, 'sub_dead', 9);
      const { queue, hanging } = await outboxTo(callbacks, { reservedForHighPriority: 3 });
      for (const id of callbacks.keys()) await queue(id);
      await advance(settings.timeoutMs);

      for (const id of callbacks.keys()) await queue(id);

      expect(hanging()).toBe(4);
    });

    it.each([
      ['throws', new Error('store down')],
      ['waits for the check of its owner', { result: 'waiting', reason: 'owner-unchecked' } as const],
    ])('stay failing after an attempt that %s', async (_name, outcome) => {
      const callbacks = hangingCallbacks(3, 'sub_dead', 9);
      const { attempt, queue, hanging } = await outboxTo(callbacks, { concurrencyPerSubscriber: 1, maxAttempts: 1 });
      for (const id of callbacks.keys()) await queue(id);
      await advance(settings.timeoutMs);

      attempt.mockImplementationOnce(async () => {
        if (outcome instanceof Error) throw outcome;
        return outcome;
      });
      await queue('sub_dead_0');
      for (const id of callbacks.keys()) await queue(id);

      expect(hanging()).toBe(1);
    });

    it('do not hold up a stop, and the next process makes their attempts at once', async () => {
      const storage = await sharedStorage();
      const callbacks = hangingCallbacks(2, 'sub_dead', 9);
      const { attempt, outbox, queue, hanging } = await outboxTo(callbacks, { concurrencyPerSubscriber: 1 }, storage);
      for (const id of callbacks.keys()) await queue(id);
      await advance(settings.timeoutMs + settings.backoffMs);
      const queued: string[] = [];
      for (const id of callbacks.keys()) for (let index = 0; index < 5; index++) queued.push(await queue(id));
      expect(hanging()).toBe(1);
      const made = attempt.mock.calls.length;

      const stoppedAt = Date.now();
      await outbox.stop();
      expect(Date.now()).toBe(stoppedAt);
      expect(attempt).toHaveBeenCalledTimes(made);

      const next = await outboxOver(storage);
      await next.outbox.sweep(Date.now());
      await advance(0);
      const taken = next.attempt.mock.calls.map(([record]) => record);
      expect(taken.map(({ webhookId }) => webhookId)).toEqual(expect.arrayContaining(queued));
      // The attempt the stop ended counts for nothing
      const firstOnes = taken.filter(({ webhookId }) => !queued.includes(webhookId));
      expect(firstOnes.map((record) => record.attempt)).toEqual([1, 1]);
      await expect(next.outbox.depth()).resolves.toBe(0);
    });

    it.each([
      ['arrives', delivered, 500, 500],
      ['fails', { result: 'failed', category: 'timeout', failures: 11 }, 500, 500],
      ['hangs', delivered, settings.timeoutMs, 1_000],
    ] as const)(
      'get a moment from a stop when no other process can go on, and what waits gets no attempt: one %s',
      async (_case, outcome, takesMs, stopTakesMs) => {
        const callbacks = hangingCallbacks(1, 'sub_dead', 9);
        const { attempt, outbox, queue } = await outboxTo(callbacks, { concurrencyPerSubscriber: 2 }, undefined, false);
        await queue('sub_dead_0');
        await advance(settings.timeoutMs);
        attempt.mockClear();
        attempt.mockImplementation(
          (_record, signal) =>
            new Promise((resolve) => {
              setTimeout(() => resolve(outcome), takesMs);
              signal?.addEventListener('abort', () => resolve({ result: 'waiting' }));
            }),
        );
        for (let index = 0; index < 4; index++) await queue('sub_dead_0');

        const stoppedAt = Date.now();
        const stopped = outbox.stop().then(() => Date.now() - stoppedAt);
        await advance(settings.timeoutMs);

        await expect(stopped).resolves.toBe(stopTakesMs);
        expect(attempt).toHaveBeenCalledTimes(2);
      },
    );

    it('keep that their owner could not be checked, also when a stop comes meanwhile', async () => {
      const storage = await sharedStorage();
      const callbacks = hangingCallbacks(1, 'sub_dead', 9);
      const { attempt, outbox, queue } = await outboxTo(callbacks, { maxAttempts: 1 }, storage);
      await queue('sub_dead_0');
      await advance(settings.timeoutMs);
      attempt.mockImplementationOnce(
        (_record, signal) =>
          new Promise((resolve) => {
            signal?.addEventListener('abort', () => resolve({ result: 'waiting', reason: 'owner-unchecked' }));
          }),
      );
      const webhookId = await queue('sub_dead_0');
      await advance(1_000);

      const stoppedAt = Date.now();
      await outbox.stop();

      const next = await outboxOver(storage);
      next.outbox.start();
      await advance(2 * OUTBOX_SWEEP_INTERVAL_MS);
      expect(next.attempt.mock.calls.map(([record]) => record)).toEqual([
        expect.objectContaining({ webhookId, attempt: 0, ownerWaitSince: stoppedAt }),
      ]);
      await next.outbox.stop();
    });

    it('do not start their minute with a delivery the callback refused for good', async () => {
      const callbacks = hangingCallbacks(1, 'sub_dead', 9);
      const { attempt, outbox, queue } = await outboxTo(callbacks, { concurrencyPerSubscriber: 1, maxAttempts: 1 });
      await queue('sub_dead_0');
      await advance(settings.timeoutMs);
      attempt.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return { result: 'dropped', reason: 'refused' };
      });

      for (let index = 0; index < 3; index++) await queue('sub_dead_0');
      await advance(2_000);

      expect(outbox.waitingCount({ subscriptionId: 'sub_dead_0' })).toBe(1);
      expect(outbox.failingForMs({ subscriptionId: 'sub_dead_0' })).toBe(0);
    });

    it('are counted by how many of their deliveries wait for a slot, and since when they fail meanwhile', async () => {
      const callbacks = hangingCallbacks(2, 'sub_dead', 9);
      const { outbox, queue } = await outboxTo(callbacks, { concurrencyPerSubscriber: 1, maxAttempts: 1 });
      for (const id of callbacks.keys()) await queue(id);
      await advance(settings.timeoutMs);

      for (let index = 0; index < 3; index++) await queue('sub_dead_0');
      await queue('sub_dead_1');

      // One of the first subscription's has the slot
      expect(outbox.waitingCount({ subscriptionId: 'sub_dead_0' })).toBe(2);
      expect(outbox.waitingCount({ subscriptionId: 'sub_dead_1' })).toBe(1);
      expect(outbox.waitingCount({ subscriptionId: 'sub_healthy' })).toBe(0);
      await advance(1_500);
      await queue('sub_dead_0');
      // The first is still in flight
      expect(outbox.failingForMs({ subscriptionId: 'sub_dead_0' })).toBe(0);
      await advance(3 * settings.timeoutMs);
      expect(outbox.waitingCount({ subscriptionId: 'sub_dead_0' })).toBe(1);
      expect(outbox.failingForMs({ subscriptionId: 'sub_dead_0' })).toBe(2 * settings.timeoutMs + 1_500);
      // Its only one failed while none waited
      expect(outbox.failingForMs({ subscriptionId: 'sub_dead_1' })).toBe(0);
      await advance(2 * settings.timeoutMs);
      expect(outbox.waitingCount({ subscriptionId: 'sub_dead_0' })).toBe(0);
      expect(outbox.failingForMs({ subscriptionId: 'sub_dead_0' })).toBe(0);
    });

    it('are known to another process after one attempt, as the count is the stored one', async () => {
      const storage = await sharedStorage();
      const callbacks = hangingCallbacks(8, 'sub_dead', 9);
      const { queue, hanging } = await outboxTo(callbacks, {}, storage);

      for (const id of callbacks.keys()) await queue(id);
      expect(hanging()).toBe(8);
      await advance(settings.timeoutMs);
      for (const id of callbacks.keys()) await queue(id);

      expect(hanging()).toBe(4);
    });

    it('get each attempt once from two processes that take over what waits long in the other', async () => {
      const storage = await sharedStorage();
      const callbacks = hangingCallbacks(12);
      const [one, two] = [await outboxTo(callbacks, {}, storage), await outboxTo(callbacks, {}, storage)];
      for (const { outbox } of [one, two]) outbox.start();

      for (let second = 0; second < 5 * 60; second += 30) {
        for (const id of callbacks.keys()) await one.queue(id);
        await advance(30_000);
      }
      const made = [one, two].map(({ attempt }) =>
        attempt.mock.calls.map(([record]) => `${record.webhookId} ${record.attempt}`),
      );
      await Promise.all([one.outbox.stop(), two.outbox.stop(), advance(30 * MINUTE)]);

      expect(made[1].length).toBeGreaterThan(0);
      expect(new Set(made.flat()).size).toBe(made.flat().length);
    }, 60_000);

    it('are forgotten beyond the 10,000 last, and an owner once nothing of it is left', async () => {
      const callbacks = hangingCallbacks(10_010, 'sub_dead', 9);
      const { outbox } = await outboxTo(callbacks, {
        concurrency: 20_000,
        concurrencyPerSubscriber: 1,
        maxAttempts: 1,
      });
      const kept = outbox as unknown as { failing: Set<string>; owners: Map<string, unknown> };

      for (const id of callbacks.keys()) await outbox.enqueue(delivery({ subscriptionId: id, principalKey: id }));
      await advance(0);
      expect(kept.owners.size).toBe(10_010);
      await advance(settings.timeoutMs);

      expect(kept.owners.size).toBe(0);
      expect(kept.failing.size).toBe(10_000);
      expect(kept.failing.has('sub_dead_0')).toBe(false);
    }, 60_000);

    it('share nothing where no process is long-lived, as a publish waits for its deliveries there', async () => {
      jest.mocked(getRuntimeContext).mockReturnValue({ runtime: 'node', deployment: 'serverless' } as never);
      const callbacks = hangingCallbacks(8, 'sub_dead', 9);
      const { outbox, hanging } = await outboxTo(callbacks);
      const publishTo = (id: string) => outbox.enqueue(delivery({ subscriptionId: id, principalKey: id }));
      const first = Promise.all([...callbacks.keys()].map(publishTo));
      await advance(settings.timeoutMs);
      await first;

      void Promise.all([...callbacks.keys()].map(publishTo));
      await advance(0);

      expect(hanging()).toBe(8);
      await advance(settings.timeoutMs);
    });
  });

  describe('priority', () => {
    /** An outbox, over `storage` when it is given one, whose callbacks answer only when told to. */
    async function heldOutbox(slots: Partial<EventOutboxOptions['settings']>, storage?: NamespacedStorage) {
      const harness = await outboxOver(storage ?? (await sharedStorage()), { settings: { ...settings, ...slots } });
      const inFlight = new Map<string, (outcome: EventDeliveryOutcome) => void>();
      harness.attempt.mockImplementation(
        ({ webhookId }) => new Promise((resolve) => inFlight.set(webhookId, (outcome) => resolve(outcome))),
      );
      /** Queue deliveries to one owner in this order; those whose name starts with an `h` are high priority. */
      const queue = async (owner: string, ...names: string[]) => {
        for (const name of names) {
          const ids = { webhookId: name, subscriptionId: `sub_${name}`, principalKey: `principal:${owner}` };
          await harness.outbox.enqueue(delivery({ ...ids, ...(name.startsWith('h') && { priority: 'high' }) }));
          await advance(0);
        }
      };
      /** Answer the callback of one delivery in flight, and let what waits for its slot start. */
      const answer = async (name: string, outcome = delivered) => {
        inFlight.get(name)?.(outcome);
        inFlight.delete(name);
        await advance(0);
      };
      /** Answer the deliveries in flight, the oldest first, until none is left. */
      const answerAll = async () => {
        for (const name of inFlight.keys()) await answer(name);
      };
      /** The deliveries attempted so far, in the order their attempts started. */
      const started = () => harness.attempt.mock.calls.map(([record]) => record.webhookId);
      return { ...harness, queue, answer, answerAll, started };
    }

    it('starts the waiting high-priority deliveries of a subscriber first, each priority in the order it came', async () => {
      const { queue, answerAll, started } = await heldOutbox({ concurrencyPerSubscriber: 1 });

      await queue('ada', 'n1', 'n2', 'n3', 'h1', 'h2');
      await answerAll();

      expect(started()).toEqual(['n1', 'h1', 'h2', 'n2', 'n3']);
    });

    it('starts a waiting normal delivery after four high-priority ones in a row', async () => {
      const { queue, answerAll, started } = await heldOutbox({ concurrencyPerSubscriber: 1 });

      await queue('ada', 'n1', 'n2', 'n3', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6');
      await answerAll();

      expect(started()).toEqual(['n1', 'h1', 'h2', 'h3', 'h4', 'n2', 'h5', 'h6', 'n3']);
    });

    it('counts only the high-priority ones started while a normal one waited', async () => {
      const { queue, answer, started } = await heldOutbox({ concurrencyPerSubscriber: 1 });

      await queue('ada', 'n1', 'h1', 'h2', 'h3', 'h4', 'h5');
      for (const name of ['n1', 'h1', 'h2', 'h3']) await answer(name);
      await queue('ada', 'n2');
      await answer('h4');

      expect(started()).toEqual(['n1', 'h1', 'h2', 'h3', 'h4', 'h5']);
    });

    it('goes past the turn of a subscriber without a free slot, to the next one that has room', async () => {
      const { queue, answer, started } = await heldOutbox({ concurrency: 2, concurrencyPerSubscriber: 1 });

      await queue('ada', 'n1');
      await queue('bob', 'n_bob');
      await queue('ada', 'n2');
      await queue('cyd', 'n_cyd');
      await answer('n_bob');

      expect(started()).toEqual(['n1', 'n_bob', 'n_cyd']);
    });

    it("starts a high-priority delivery before its own subscriber's deliveries only", async () => {
      const { queue, answerAll, started } = await heldOutbox({ concurrency: 1 });

      await queue('ada', 'n1', 'n2');
      await queue('bob', 'n_bob');
      await queue('ada', 'h1', 'h2');
      await answerAll();

      // One waiting delivery to ada came before bob's, and still only one starts before it
      expect(started()).toEqual(['n1', 'h1', 'n_bob', 'h2', 'n2']);
    });

    it('is kept for a retry', async () => {
      const { queue, answer, answerAll, started } = await heldOutbox({ concurrencyPerSubscriber: 1 });

      await queue('ada', 'h1');
      await answer('h1', failed);
      await queue('ada', 'n1', 'n2');
      await advance(settings.backoffMs);
      await answerAll();

      expect(started()).toEqual(['h1', 'n1', 'h1', 'n2']);
    });

    it('is kept for the process that takes the deliveries over, whose first free slot is for a high-priority one', async () => {
      const storage = await sharedStorage();
      const dead = await heldOutbox({ concurrencyPerSubscriber: 1 }, storage);
      await dead.queue('ada', 'n1', 'n2', 'n3', 'h1');
      const survivor = await heldOutbox({ concurrencyPerSubscriber: 1 }, storage);

      jest.setSystemTime(NOW + settings.timeoutMs + 30_001);
      await survivor.outbox.sweep(Date.now());
      await advance(0);
      await survivor.answerAll();

      expect(survivor.started()).toEqual(['h1', 'n1', 'n2', 'n3']);
    });

    it('goes first in that process also when the store answers its reads last', async () => {
      const storage = await sharedStorage();
      const dead = await heldOutbox({ concurrencyPerSubscriber: 1 }, storage);
      await dead.queue('ada', 'n1', 'n2', 'h1');
      const read = storage.get.bind(storage);
      jest.spyOn(storage, 'get').mockImplementation(async (key) => {
        const raw = await read(key);
        if (raw?.includes('"webhookId":"h1"')) await new Promise((resolve) => setTimeout(resolve, 50));
        return raw;
      });
      const survivor = await heldOutbox({ concurrencyPerSubscriber: 1 }, storage);

      jest.setSystemTime(NOW + settings.timeoutMs + 30_001);
      void survivor.outbox.sweep(Date.now());
      await advance(200);
      await survivor.answerAll();

      expect(survivor.started()).toEqual(['h1', 'n1', 'n2']);
    });

    it("takes no turn from another subscriber's deliveries that are taken over with it", async () => {
      const storage = await sharedStorage();
      const dead = await heldOutbox({ concurrency: 1 }, storage);
      await dead.queue('ada', 'n1');
      await dead.queue('bob', 'n_bob');
      await dead.queue('ada', 'h1', 'h2', 'h3');
      const survivor = await heldOutbox({ concurrency: 1 }, storage);

      jest.setSystemTime(NOW + settings.timeoutMs + 30_001);
      await survivor.outbox.sweep(Date.now());
      await advance(0);
      await survivor.answerAll();

      expect(survivor.started()).toEqual(['h1', 'n_bob', 'h2', 'h3', 'n1']);
    });

    it('counts a stored delivery without a priority, or with one it does not know, as normal', async () => {
      const storage = await sharedStorage();
      const dead = await heldOutbox({ concurrencyPerSubscriber: 1 }, storage);
      await dead.queue('ada', 'n1', 'n_older', 'n_newer', 'h1');
      const records = new Map<string, EventDeliveryRecord>();
      for (const key of await storage.keys('outbox:*')) {
        const record = JSON.parse((await storage.get(key)) as string) as EventDeliveryRecord;
        records.set(record.webhookId, record);
      }
      expect(records.get('n_older')).not.toHaveProperty('priority');
      const newer = { ...records.get('n_newer'), priority: 'urgent' };
      await storage.set(`outbox:${newer.id}`, JSON.stringify(newer));
      const survivor = await heldOutbox({ concurrencyPerSubscriber: 1 }, storage);

      jest.setSystemTime(NOW + settings.timeoutMs + 30_001);
      await survivor.outbox.sweep(Date.now());
      await advance(0);
      await survivor.answerAll();

      expect(survivor.started()).toEqual(['h1', 'n1', 'n_older', 'n_newer']);
    });

    describe('with reservedForHighPriority', () => {
      it('starts a high-priority delivery while normal ones hold the slots left to them, within the share', async () => {
        const slots = { concurrencyPerSubscriber: 3, reservedForHighPriority: 1 };
        const { queue, answer, started } = await heldOutbox(slots);

        await queue('ada', 'n1', 'n2', 'n3');
        expect(started()).toEqual(['n1', 'n2']);
        await queue('ada', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6');
        expect(started()).toEqual(['n1', 'n2', 'h1']);

        for (const name of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']) await answer(name);
        expect(started()).toEqual(['n1', 'n2', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
        await answer('n1');
        expect(started().slice(8)).toEqual(['n3']);
      });

      it('keeps no slot from another subscriber, nor beyond `concurrency`', async () => {
        const slots = { concurrency: 2, concurrencyPerSubscriber: 2, reservedForHighPriority: 1 };
        const { queue, answer, started } = await heldOutbox(slots);

        await queue('ada', 'n1', 'n2');
        await queue('bob', 'n_bob');
        expect(started()).toEqual(['n1', 'n_bob']);

        await queue('ada', 'h1');
        expect(started()).toEqual(['n1', 'n_bob']);
        await answer('n_bob');
        expect(started()).toEqual(['n1', 'n_bob', 'h1']);
      });

      it('keeps the slot from the envelope of an ended subscription, which is a normal delivery', async () => {
        const slots = { concurrencyPerSubscriber: 2, reservedForHighPriority: 1 };
        const { outbox, queue, started } = await heldOutbox(slots);

        await queue('ada', 'n1');
        await outbox.enqueue(delivery({ kind: 'terminated', webhookId: 'msg_end', principalKey: 'principal:ada' }));
        await advance(0);
        expect(started()).toEqual(['n1']);

        await queue('ada', 'h1');
        expect(started()).toEqual(['n1', 'h1']);
      });
    });
  });

  describe('an attempt that queues deliveries, where no process is long-lived', () => {
    const ofAda = { principalKey: 'principal:ada' };
    const queued = { ...ofAda, webhookId: 'msg_queued' };
    const dropped: EventDeliveryOutcome = { result: 'dropped', reason: 'gone' };

    beforeEach(() => {
      jest.mocked(getRuntimeContext).mockReturnValue({ runtime: 'node', deployment: 'serverless' } as never);
    });

    it.each([
      ['one slot for each owner', { concurrencyPerSubscriber: 1 }],
      ['one slot in all', { concurrency: 1 }],
      ['a slot reserved for high-priority deliveries', { concurrencyPerSubscriber: 2, reservedForHighPriority: 1 }],
    ])('has them attempted once it is over, with %s', async (_label, slots) => {
      const { outbox, attempt } = await newOutbox({ settings: { ...settings, ...slots } });
      const order: string[] = [];
      attempt.mockImplementation(async ({ webhookId }) => {
        order.push(webhookId);
        if (webhookId === 'msg_queued') return delivered;
        await outbox.enqueue(delivery(queued));
        order.push(`${webhookId} is over`);
        return dropped;
      });

      await outbox.enqueue(delivery({ ...ofAda, webhookId: 'msg_1' }));

      expect(order).toEqual(['msg_1', 'msg_1 is over', 'msg_queued']);
      await expect(outbox.depth()).resolves.toBe(0);
    });

    it.each<[string, (queueOne: () => Promise<unknown>) => Promise<EventDeliveryOutcome>]>([
      [
        'throws after it queued one',
        async (queueOne) => {
          await queueOne();
          throw new Error('the hook failed');
        },
      ],
      [
        'queues one after its lease ran out',
        async (queueOne) => {
          await new Promise((resolve) => setTimeout(resolve, settings.timeoutMs + 60_000));
          await queueOne();
          return dropped;
        },
      ],
      [
        'leaves work running that queues one later',
        async (queueOne) => {
          void new Promise((resolve) => setTimeout(resolve, 1_000)).then(queueOne);
          return dropped;
        },
      ],
    ])('has its slot counted once, and the queued one attempted, when it %s', async (_label, end) => {
      const slots = { concurrency: 3, concurrencyPerSubscriber: 3 };
      const request = {};
      const { outbox, attempt } = await newOutbox({
        settings: { ...settings, ...slots },
        runningRequest: () => request,
      });
      attempt.mockImplementation(async ({ webhookId }) =>
        webhookId === 'msg_queued' ? delivered : end(() => outbox.enqueue(delivery(queued))),
      );
      void outbox.enqueue(delivery(ofAda));
      await advance(settings.timeoutMs + 60_000);
      expect(attempt.mock.calls.filter(([{ webhookId }]) => webhookId === 'msg_queued')).toHaveLength(1);

      attempt.mockReset();
      attempt.mockImplementation(() => new Promise(() => undefined));
      for (const principalKey of ['ada', 'ben', 'cara', 'dan']) void outbox.enqueue(delivery({ principalKey }));
      await advance(0);

      expect(attempt).toHaveBeenCalledTimes(slots.concurrency);
    });

    it('makes no look for retries inside', async () => {
      const { outbox, attempt, storage } = await newOutbox();
      const keys = jest.spyOn(storage, 'keys');
      attempt.mockImplementation(async () => {
        await outbox.sweepIfDue();
        return delivered;
      });

      await outbox.enqueue(delivery());
      expect(keys).not.toHaveBeenCalled();
      await outbox.sweepIfDue();
      expect(keys).toHaveBeenCalledTimes(1);
    });

    it('leaves no more of them under way in one look than it makes retries at a time', async () => {
      const storage = await sharedStorage();
      const first = await outboxOver(storage);
      first.attempt.mockResolvedValue(failed);
      for (let index = 0; index < 40; index++) {
        const ids = { subscriptionId: `sub_${index}`, principalKey: `principal:${index}` };
        await first.outbox.enqueue(delivery(ids));
      }
      jest.setSystemTime(NOW + 60_000);
      const { outbox, attempt } = await outboxOver(storage);
      const ending: Array<() => void> = [];
      attempt.mockImplementation(async () => {
        await new Promise<void>((resolve) => ending.push(resolve));
        return dropped;
      });

      const look = outbox.sweep();
      const underWay: number[] = [];
      for (await advance(0); ending.length > 0; await advance(0)) {
        underWay.push(ending.length);
        ending.splice(0).forEach((end) => end());
      }
      await look;

      expect(underWay).toEqual([4, 4, 4, 4]);
    });
  });

  describe('two processes over one store', () => {
    it('lets a second process finish a delivery whose holder died, once its lease expired', async () => {
      const storage = await sharedStorage();
      const dead = await outboxOver(storage);
      dead.attempt.mockImplementation(() => new Promise(() => undefined));
      const survivor = await outboxOver(storage);

      await dead.outbox.enqueue(delivery());
      await advance(0);
      expect(dead.attempt).toHaveBeenCalledTimes(1);

      await survivor.outbox.sweep(Date.now());
      await advance(0);
      expect(survivor.attempt).not.toHaveBeenCalled();

      jest.setSystemTime(NOW + settings.timeoutMs + 30_001);
      await survivor.outbox.sweep(Date.now());
      await advance(0);

      expect(survivor.attempt).toHaveBeenCalledTimes(1);
      expect(survivor.attempt.mock.calls[0][0]).toMatchObject({ webhookId: 'msg_1', firstAttemptAt: NOW });
      await expect(survivor.outbox.depth()).resolves.toBe(0);
    });

    it('does not attempt a delivery another process took over', async () => {
      const storage = await sharedStorage();
      const first = await outboxOver(storage, {}, [failed]);
      const second = await outboxOver(storage);

      await first.outbox.enqueue(delivery());
      await advance(0);
      jest.setSystemTime(NOW + settings.timeoutMs + 31_001);
      await second.outbox.sweep(Date.now());
      await advance(0);
      await advance(5_000);

      expect(first.attempt).toHaveBeenCalledTimes(1);
      expect(second.attempt).toHaveBeenCalledTimes(1);
    });

    it('takes a delivery only once when two processes sweep at the same time', async () => {
      const storage = await sharedStorage();
      const dead = await outboxOver(storage);
      dead.attempt.mockImplementation(() => new Promise(() => undefined));
      const one = await outboxOver(storage);
      const other = await outboxOver(storage);
      await dead.outbox.enqueue(delivery());
      await advance(0);
      jest.setSystemTime(NOW + settings.timeoutMs + 30_001);

      await Promise.all([one.outbox.sweep(Date.now()), other.outbox.sweep(Date.now())]);
      await advance(0);

      expect(one.attempt.mock.calls.length + other.attempt.mock.calls.length).toBe(1);
    });

    it('starts the deliveries it takes from a long list before it has read all of it', async () => {
      const storage = await sharedStorage();
      const dead = await outboxOver(storage);
      dead.attempt.mockImplementation(() => new Promise(() => undefined));
      for (let index = 0; index <= 200; index++) await dead.outbox.enqueue(delivery({ webhookId: `msg_${index}` }));
      await advance(0);
      const keys = await storage.keys('outbox:*');
      const read = storage.get.bind(storage);
      jest
        .spyOn(storage, 'get')
        .mockImplementation((key) => (key === keys[200] ? new Promise(() => undefined) : read(key)));
      const survivor = await outboxOver(storage);

      jest.setSystemTime(NOW + settings.timeoutMs + 30_001);
      void survivor.outbox.sweep(Date.now());
      await advance(0);

      expect(survivor.attempt).toHaveBeenCalled();
    });

    it('starts what it took within a second or so when the store is slow', async () => {
      const storage = await sharedStorage();
      const dead = await outboxOver(storage);
      dead.attempt.mockImplementation(() => new Promise(() => undefined));
      for (let index = 0; index < 20; index++) await dead.outbox.enqueue(delivery({ webhookId: `msg_${index}` }));
      await advance(0);
      const read = storage.get.bind(storage);
      let reads = 0;
      jest.spyOn(storage, 'get').mockImplementation((key) => {
        jest.setSystemTime(Date.now() + 300);
        // Never answers the tenth read, so only what was started before it can be attempted
        return (reads += 1) > 9 ? new Promise(() => undefined) : read(key);
      });
      const survivor = await outboxOver(storage);

      jest.setSystemTime(NOW + settings.timeoutMs + 30_001);
      void survivor.outbox.sweep(Date.now());
      await advance(0);

      expect(survivor.attempt).toHaveBeenCalled();
      expect(survivor.attempt.mock.calls[0][0].webhookId).toBe('msg_0');
    });

    it('starts what it took when the store fails before the end of the list', async () => {
      const storage = await sharedStorage();
      const dead = await outboxOver(storage);
      dead.attempt.mockImplementation(() => new Promise(() => undefined));
      for (const webhookId of ['msg_1', 'msg_2', 'msg_3']) await dead.outbox.enqueue(delivery({ webhookId }));
      await advance(0);
      const keys = await storage.keys('outbox:*');
      const read = storage.get.bind(storage);
      jest.spyOn(storage, 'get').mockImplementation(async (key) => {
        if (key === keys[2]) throw new Error('the store is away');
        return read(key);
      });
      const survivor = await outboxOver(storage);

      jest.setSystemTime(NOW + settings.timeoutMs + 30_001);
      await expect(survivor.outbox.sweep(Date.now())).rejects.toThrow('the store is away');
      await advance(0);

      expect(survivor.attempt.mock.calls.map(([record]) => record.webhookId)).toEqual(['msg_1', 'msg_2']);
    });

    it('sweeps on start and every 30 seconds after', async () => {
      const storage = await sharedStorage();
      const dead = await outboxOver(storage);
      dead.attempt.mockImplementation(() => new Promise(() => undefined));
      await dead.outbox.enqueue(delivery());
      await advance(0);
      jest.clearAllTimers();
      const survivor = await outboxOver(storage);

      survivor.outbox.start();
      await advance(0);
      expect(survivor.attempt).not.toHaveBeenCalled();

      await advance(settings.timeoutMs + 30_000 + OUTBOX_SWEEP_INTERVAL_MS);
      expect(survivor.attempt).toHaveBeenCalledTimes(1);
      await survivor.outbox.stop();
    });

    it('logs a sweep that fails', async () => {
      const { outbox, storage, warn } = await newOutbox();
      const failure = new Error('store down');
      jest.spyOn(storage, 'keys').mockRejectedValue(failure);

      outbox.start();
      await advance(0);

      expect(warn).toHaveBeenCalledWith('The outbox sweep failed', failure);
      await outbox.stop();
    });
  });

  describe('with a store that ends with the process', () => {
    it('sweeps too, for the deliveries whose suspended subscription is refreshed', async () => {
      const isSuspended = jest.fn().mockResolvedValue(true);
      const waiting: EventDeliveryOutcome = { result: 'waiting', suspendedSince: NOW };
      const { outbox, attempt } = await newOutbox({ durable: false, isSuspended }, [waiting]);
      outbox.start();
      await outbox.enqueue(delivery());
      await advance(OUTBOX_SWEEP_INTERVAL_MS * 2);
      expect(attempt).toHaveBeenCalledTimes(1);

      isSuspended.mockResolvedValue(false);
      await advance(OUTBOX_SWEEP_INTERVAL_MS);

      expect(attempt).toHaveBeenCalledTimes(2);
      await expect(outbox.depth()).resolves.toBe(0);
      await outbox.stop();
    });
  });

  describe('on shutdown', () => {
    it('waits for the attempt in flight and leaves the deliveries that did not start in the store', async () => {
      const { outbox, attempt } = await newOutbox({}, [failed]);
      let finish: (outcome: EventDeliveryOutcome) => void = () => undefined;
      attempt.mockReset();
      attempt.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));

      await outbox.enqueue(delivery());
      await advance(0);
      const stopped = outbox.stop();
      let isStopped = false;
      void stopped.then(() => (isStopped = true));
      await advance(0);
      expect(isStopped).toBe(false);
      // Only those to failing callbacks are ended
      expect(attempt.mock.calls[0][1]?.aborted ?? false).toBe(false);

      finish(failed);
      await stopped;
      await advance(settings.retryWindowMs);

      expect(attempt).toHaveBeenCalledTimes(1);
      await expect(outbox.depth()).resolves.toBe(1);
    });

    it('releases its leases, so another process takes its deliveries at once', async () => {
      const storage = await sharedStorage();
      const stopping = await outboxOver(storage, {}, [failed]);
      const next = await outboxOver(storage);
      await stopping.outbox.enqueue(delivery());
      await advance(0);

      await stopping.outbox.stop();
      await next.outbox.sweep(Date.now());
      await advance(1000);

      expect(stopping.attempt).toHaveBeenCalledTimes(1);
      expect(next.attempt).toHaveBeenCalledTimes(1);
      expect(next.attempt.mock.calls[0][0]).toMatchObject({ attempt: 1, webhookId: 'msg_1' });
    });

    it('keeps the leases of other processes, and logs a release that fails', async () => {
      const storage = await sharedStorage();
      const other = await outboxOver(storage);
      other.attempt.mockImplementation(() => new Promise(() => undefined));
      await other.outbox.enqueue(delivery());
      await advance(0);
      const stopping = await outboxOver(storage);

      await stopping.outbox.stop();
      const bystander = await outboxOver(storage);
      await bystander.outbox.sweep(Date.now());
      await advance(0);
      expect(bystander.attempt).not.toHaveBeenCalled();

      const failure = new Error('store down');
      jest.spyOn(storage, 'keys').mockRejectedValueOnce(failure);
      await stopping.outbox.stop();
      expect(stopping.warn).toHaveBeenCalledWith('The outbox leases were not released', failure);
    });

    it('starts no attempt for a delivery queued after it stopped', async () => {
      const { outbox, attempt } = await newOutbox();
      await outbox.stop();

      await outbox.enqueue(delivery());
      await advance(1000);

      expect(attempt).not.toHaveBeenCalled();
      await expect(outbox.depth()).resolves.toBe(1);
    });
  });

  describe('on an edge runtime, where the platform ends a request with all it awaits', () => {
    const LEASE_MS = settings.timeoutMs + 30_000;
    const neverEnds = () => new Promise<EventDeliveryOutcome>(() => undefined);
    let request: object | undefined;

    beforeEach(() => {
      jest.mocked(getRuntimeContext).mockReturnValue({ runtime: 'edge', deployment: 'serverless' } as never);
      request = {};
    });

    const edgeOutbox = (storage: NamespacedStorage, outcomes: EventDeliveryOutcome[] = [], overrides = {}) =>
      outboxOver(storage, { runningRequest: () => request, ...overrides }, outcomes);

    it('delivers for the next request in time after several were ended during their attempts', async () => {
      const { outbox, attempt } = await edgeOutbox(await sharedStorage());
      attempt.mockImplementation(neverEnds);
      for (let ended = 0; ended < settings.concurrency; ended++) {
        request = {};
        void outbox.forRequest().enqueue(delivery({ principalKey: `owner_${ended % 4}` }));
        await advance(0);
      }
      attempt.mockClear();
      attempt.mockResolvedValue(delivered);

      request = {};
      await outbox.forRequest().enqueue(delivery({ principalKey: 'owner_0', webhookId: 'msg_next' }));

      expect(attempt.mock.calls.map(([record]) => record.webhookId)).toEqual(['msg_next']);
    });

    it('counts what an attempt queues to the request that makes it, also from a request of the owner', async () => {
      const { outbox, attempt } = await edgeOutbox(await sharedStorage());
      const publisher = request;
      attempt.mockImplementation(async ({ webhookId }) => {
        if (webhookId !== 'msg_1') return new Promise(() => undefined);
        request = {};
        for (let index = 0; index < 2 * settings.concurrency; index++) {
          await outbox.forRequest().enqueue(delivery({ principalKey: `owner_${index}`, webhookId: 'msg_queued' }));
        }
        request = publisher;
        return delivered;
      });

      void outbox.forRequest().enqueue(delivery());
      await advance(0);
      void outbox.forRequest().enqueue(delivery({ principalKey: 'owner_next' }));
      await advance(0);

      expect(attempt).toHaveBeenCalledTimes(1 + settings.concurrency);
    });

    it('limits the attempts of one request together, however many publishes it makes', async () => {
      const { outbox, attempt } = await edgeOutbox(await sharedStorage());
      attempt.mockImplementation(neverEnds);

      for (let index = 0; index < 2 * settings.concurrency; index++) {
        void outbox.forRequest().enqueue(delivery({ principalKey: `owner_${index}` }));
      }
      await advance(0);

      expect(attempt).toHaveBeenCalledTimes(settings.concurrency);
    });

    it('takes the slot back from an attempt that outlasts its lease', async () => {
      const { outbox, attempt, warn } = await edgeOutbox(await sharedStorage(), [], {
        settings: { ...settings, concurrency: 1 },
      });
      attempt.mockImplementationOnce(neverEnds);
      const own = outbox.forRequest();

      const publishing = Promise.all([
        own.enqueue(delivery({ webhookId: 'msg_1' })),
        own.enqueue(delivery({ webhookId: 'msg_2' })),
      ]);
      await advance(LEASE_MS - 1);
      expect(attempt).toHaveBeenCalledTimes(1);
      await advance(1);
      await publishing;

      expect(attempt).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('did not end within its lease'));
    });

    it('lets whichever isolate publishes next retry a failed delivery, once it is due', async () => {
      const storage = await sharedStorage();
      const first = await edgeOutbox(storage, [failed]);
      await first.outbox.forRequest().enqueue(delivery());
      const sweepInNewIsolate = async () => {
        const next = await edgeOutbox(storage);
        await next.outbox.forRequest().sweepIfDue();
        return next.attempt.mock.calls.length;
      };

      jest.setSystemTime(NOW + settings.backoffMs - 1);
      await expect(sweepInNewIsolate()).resolves.toBe(0);
      jest.setSystemTime(NOW + settings.backoffMs);
      await expect(sweepInNewIsolate()).resolves.toBe(1);
      await expect(storage.count('outbox:*')).resolves.toBe(0);
    });

    it('makes an attempt that was ended again once its lease is over, once among two isolates', async () => {
      const storage = await sharedStorage();
      const ended = await edgeOutbox(storage);
      ended.attempt.mockImplementation(neverEnds);
      void ended.outbox.forRequest().enqueue(delivery());
      await advance(0);
      const [one, other] = [await edgeOutbox(storage), await edgeOutbox(storage)];

      jest.setSystemTime(NOW + LEASE_MS - 1);
      await one.outbox.forRequest().sweep();
      expect(one.attempt).not.toHaveBeenCalled();
      jest.setSystemTime(NOW + LEASE_MS);
      await Promise.all([one.outbox.forRequest().sweep(), other.outbox.forRequest().sweep()]);

      expect(one.attempt.mock.calls.length + other.attempt.mock.calls.length).toBe(1);
    });

    it('looks for left-behind deliveries once in 30 seconds, whichever request asks', async () => {
      const { outbox, storage } = await edgeOutbox(await sharedStorage());
      const keys = jest.spyOn(storage, 'keys');

      await outbox.forRequest().sweepIfDue();
      request = {};
      await outbox.forRequest().sweepIfDue();
      expect(keys).toHaveBeenCalledTimes(1);
      jest.setSystemTime(NOW + OUTBOX_SWEEP_INTERVAL_MS);
      await outbox.forRequest().sweepIfDue();
      expect(keys).toHaveBeenCalledTimes(2);
    });

    it('leaves slots beside retries that hang to what the request publishes next, never more together', async () => {
      const six = { settings: { ...settings, concurrency: 6 } };
      const { outbox, attempt } = await edgeOutbox(await sharedStorage(), [], six);
      attempt.mockResolvedValue(failed);
      for (let index = 0; index < 6; index++) {
        await outbox.forRequest().enqueue(delivery({ principalKey: `failing_${index}` }));
      }
      jest.setSystemTime(NOW + OUTBOX_SWEEP_INTERVAL_MS);
      attempt.mockReset().mockImplementation(neverEnds);

      request = {};
      void outbox.forRequest().sweepIfDue();
      await advance(0);
      expect(attempt).toHaveBeenCalledTimes(1);
      for (let index = 0; index < 6; index++) {
        void outbox.forRequest().enqueue(delivery({ principalKey: `owner_${index}`, webhookId: 'msg_next' }));
      }
      await advance(0);

      expect(attempt).toHaveBeenCalledTimes(6);
      expect(attempt.mock.calls.slice(1).every(([record]) => record.webhookId === 'msg_next')).toBe(true);
    });

    describe('when every request reaches a new isolate', () => {
      const six = { settings: { ...settings, concurrency: 6 } };
      /** Enough that only a fixed order leaves an owner out in all of them. */
      const ISOLATES = 60;

      it('makes the retry of an owner beside a backlog of another whose callbacks hang', async () => {
        const storage = await sharedStorage();
        const { outbox, attempt } = await edgeOutbox(storage, [], six);
        attempt.mockResolvedValue(failed);
        for (let index = 0; index < 2 * ISOLATES; index++) {
          await outbox.forRequest().enqueue(delivery({ principalKey: 'hangs', subscriptionId: 'sub_hangs' }));
        }
        jest.setSystemTime(NOW + 1);
        await outbox.forRequest().enqueue(delivery({ principalKey: 'ben', webhookId: 'msg_ben' }));
        jest.setSystemTime(NOW + 1 + OUTBOX_SWEEP_INTERVAL_MS);
        const attempted: string[] = [];

        for (let isolate = 0; isolate < ISOLATES && !attempted.includes('msg_ben'); isolate++) {
          const next = await edgeOutbox(storage, [], { ...six, random: Math.random });
          next.attempt.mockImplementation(({ webhookId }) => {
            attempted.push(webhookId);
            return neverEnds();
          });
          void next.outbox.forRequest().sweepIfDue();
          await advance(0);
        }

        expect(attempted).toContain('msg_ben');
      });

      it('goes on with the deliveries of a refreshed subscription beside more suspended ones than it asks about', async () => {
        const storage = await sharedStorage();
        const { outbox, attempt } = await edgeOutbox(storage, [], six);
        attempt.mockResolvedValue({ result: 'waiting', suspendedSince: NOW });
        for (const owner of [...Array.from({ length: 12 }, (_, index) => `owner_${index}`), 'ben']) {
          await outbox.forRequest().enqueue(delivery({ principalKey: owner, subscriptionId: `sub_${owner}` }));
        }
        const isSuspended = async ({ subscriptionId }: { subscriptionId: string }) => subscriptionId !== 'sub_ben';
        let resumed = 0;

        for (let isolate = 0; isolate < ISOLATES && resumed === 0; isolate++) {
          const next = await edgeOutbox(storage, [], { ...six, random: Math.random, isSuspended });
          await next.outbox.forRequest().sweepIfDue();
          resumed = next.attempt.mock.calls.length;
        }

        expect(resumed).toBe(1);
      });
    });

    it('is one outbox for the publishes of a request, and elsewhere one for the process', async () => {
      const { outbox } = await edgeOutbox(await sharedStorage());
      const ofFirst = outbox.forRequest();
      expect(outbox.forRequest()).toBe(ofFirst);
      request = {};
      expect(outbox.forRequest()).not.toBe(ofFirst);
      request = undefined;
      expect(outbox.forRequest()).not.toBe(outbox.forRequest());

      const process = await newOutbox();
      expect(process.outbox.forRequest()).toBe(process.outbox);
    });
  });

  describe('where no process is long-lived', () => {
    beforeEach(() => {
      jest.mocked(getRuntimeContext).mockReturnValue({ runtime: 'node', deployment: 'serverless' } as never);
    });

    it('leaves the whole owner wait off the retry window when the next sweep comes late', async () => {
      const unchecked: EventDeliveryOutcome = { result: 'waiting', reason: 'owner-unchecked' };
      const { outbox, attempt, count } = await newOutbox({}, [unchecked, failed]);

      await outbox.enqueue(delivery());
      jest.setSystemTime(NOW + settings.retryWindowMs * 2);
      await outbox.sweep();

      expect(attempt).toHaveBeenCalledTimes(2);
      expect(count).not.toHaveBeenCalledWith('abandoned', expect.anything());
      await expect(outbox.depth()).resolves.toBe(1);
    });

    it('makes the first attempt before enqueue returns, and starts no timer', async () => {
      const { outbox, attempt } = await newOutbox({}, [failed]);
      const timersBefore = jest.getTimerCount();

      await outbox.enqueue(delivery());

      expect(attempt).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(timersBefore);
      outbox.start();
      expect(jest.getTimerCount()).toBe(timersBefore);
    });

    it('never has more than `concurrency` attempts in flight, whenever a new one arrives as a slot is freed', async () => {
      const narrow = { ...settings, concurrency: 2 };
      const mostInFlight: number[] = [];

      for (let microtasksBeforeNewcomer = 0; microtasksBeforeNewcomer < 40; microtasksBeforeNewcomer++) {
        const { outbox, attempt } = await newOutbox({ settings: narrow });
        const finish: Array<(outcome: EventDeliveryOutcome) => void> = [];
        let finished = 0;
        let most = 0;
        attempt.mockImplementation(() => {
          most = Math.max(most, attempt.mock.calls.length - finished);
          return new Promise((resolve) => finish.push(resolve));
        });
        const finishAttempt = (index: number) => {
          finished += 1;
          finish[index](delivered);
        };

        const queued = [0, 1, 2].map((index) =>
          outbox.enqueue(delivery({ webhookId: `msg_${index}`, subscriptionId: `sub_${index}` })),
        );
        await advance(0);
        finishAttempt(0);
        for (let hop = 0; hop < microtasksBeforeNewcomer; hop++) await Promise.resolve();
        queued.push(outbox.enqueue(delivery({ webhookId: 'msg_newcomer', subscriptionId: 'sub_newcomer' })));
        await advance(0);

        for (let index = 1; index < 4; index++) {
          finishAttempt(index);
          await advance(0);
        }
        await Promise.all(queued);
        mostInFlight.push(most);
      }

      expect(Math.max(...mostInFlight)).toBe(2);
    });

    it('leaves a retry to a later sweep, which runs it once it is due', async () => {
      const { outbox, attempt } = await newOutbox({}, [failed]);

      await outbox.enqueue(delivery());
      await outbox.sweepIfDue(NOW);
      await outbox.sweepIfDue(NOW + OUTBOX_SWEEP_INTERVAL_MS - 1);
      expect(attempt).toHaveBeenCalledTimes(1);

      jest.setSystemTime(NOW + OUTBOX_SWEEP_INTERVAL_MS);
      await outbox.sweepIfDue();
      await outbox.sweepIfDue();

      expect(attempt).toHaveBeenCalledTimes(2);
      await expect(outbox.depth()).resolves.toBe(0);
    });

    it('starts every due retry of a sweep together', async () => {
      const { outbox, attempt } = await newOutbox();
      attempt.mockResolvedValueOnce(failed).mockResolvedValueOnce(failed);
      await outbox.enqueue(delivery({ webhookId: 'msg_a' }));
      await outbox.enqueue(delivery({ webhookId: 'msg_b' }));
      const release: Array<() => void> = [];
      attempt.mockImplementation(
        () => new Promise<EventDeliveryOutcome>((resolve) => release.push(() => resolve(delivered))),
      );

      jest.setSystemTime(NOW + OUTBOX_SWEEP_INTERVAL_MS);
      const sweeping = outbox.sweepIfDue();
      for (let tick = 0; tick < 5 && release.length < 2; tick++) await jest.advanceTimersByTimeAsync(0);

      expect(release).toHaveLength(2);
      for (const done of release) done();
      await sweeping;
      await expect(outbox.depth()).resolves.toBe(0);
    });

    describe('with more retries due than one sweep makes', () => {
      const { concurrency } = settings;
      const AT_ONCE = concurrency / 4;

      /** An outbox with failed deliveries to these owners, in this order, all due. */
      async function backlogOf(owners: string[], overrides: Partial<EventOutboxOptions> = {}): Promise<Harness> {
        const harness = await newOutbox(overrides);
        harness.attempt.mockResolvedValue(failed);
        for (const [index, principalKey] of owners.entries()) {
          jest.setSystemTime(NOW + index);
          await harness.outbox.enqueue(
            delivery({ principalKey, webhookId: `msg_${index}`, subscriptionId: principalKey }),
          );
        }
        jest.setSystemTime(NOW + OUTBOX_SWEEP_INTERVAL_MS);
        harness.attempt.mockReset().mockResolvedValue(delivered);
        return harness;
      }

      const attempted = ({ attempt }: Harness) => attempt.mock.calls.map(([record]) => record.webhookId);

      it('makes as many as there are slots, and the rest with the next request at once', async () => {
        const harness = await backlogOf(Array.from({ length: concurrency + 3 }, () => 'owner'));

        await harness.outbox.sweepIfDue();
        expect(harness.attempt).toHaveBeenCalledTimes(concurrency);
        await harness.outbox.sweepIfDue();
        expect(harness.attempt).toHaveBeenCalledTimes(concurrency + 3);

        await harness.outbox.enqueue(delivery({ webhookId: 'msg_later' }));
        const keys = jest.spyOn(harness.storage, 'keys');
        await harness.outbox.sweepIfDue();
        expect(keys).not.toHaveBeenCalled();
      });

      it('takes the owners in turns, so the long list of one leaves room for the others', async () => {
        const harness = await backlogOf([...Array.from({ length: 2 * concurrency }, () => 'busy'), 'ben', 'cleo']);

        await harness.outbox.sweepIfDue();

        expect(attempted(harness).slice(0, 4)).toEqual([
          'msg_0',
          `msg_${2 * concurrency}`,
          `msg_${2 * concurrency + 1}`,
          'msg_1',
        ]);
        expect(harness.attempt).toHaveBeenCalledTimes(concurrency);
      });

      it('begins with the owner whose last turn was longest ago, so hanging callbacks keep nobody waiting', async () => {
        const slots = { settings: { ...settings, concurrency: 6 } };
        const harness = await backlogOf(['hangs', 'hangs', 'hangs', 'ben'], slots);
        const release: Array<() => void> = [];
        harness.attempt.mockImplementation(({ principalKey }) =>
          principalKey === 'hangs'
            ? new Promise((resolve) => release.push(() => resolve(failed)))
            : Promise.resolve(delivered),
        );

        const first = harness.outbox.sweepIfDue();
        await advance(1_000);
        release.forEach((answer) => answer());
        await first;
        expect(attempted(harness)).toEqual(['msg_0']);
        void harness.outbox.sweepIfDue();
        await advance(0);

        expect(attempted(harness)).toEqual(['msg_0', 'msg_3', 'msg_1']);
      });

      it('makes a quarter of them at a time, and starts no more after a second', async () => {
        const harness = await backlogOf(Array.from({ length: concurrency }, (_, index) => `owner_${index}`));
        const release: Array<() => void> = [];
        harness.attempt.mockImplementation(() => new Promise((resolve) => release.push(() => resolve(failed))));

        const sweeping = harness.outbox.sweepIfDue();
        await advance(0);
        expect(release).toHaveLength(AT_ONCE);
        await advance(1_000);
        for (const answer of release) answer();
        await sweeping;

        expect(harness.attempt).toHaveBeenCalledTimes(AT_ONCE);
        harness.attempt.mockResolvedValue(delivered);
        await harness.outbox.sweepIfDue();
        expect(attempted(harness)[AT_ONCE]).toBe(`msg_${AT_ONCE}`);
      });

      it('reads the records together', async () => {
        const harness = await backlogOf(Array.from({ length: 60 }, (_, index) => `owner_${index}`));
        harness.attempt.mockResolvedValue(failed);
        const read = jest.spyOn(harness.storage, 'mget');

        await harness.outbox.sweepIfDue();

        const toFindTheDueOnes = read.mock.calls.filter(([keys]) => keys.length > AT_ONCE);
        expect(toFindTheDueOnes.map(([keys]) => keys.length)).toEqual([25, 25, 10]);
      });

      it('reads a part of a long backlog, and other parts with the next requests until it finds the due one', async () => {
        const random = jest.fn(Math.random);
        const harness = await backlogOf(['ben'], { random });
        harness.attempt.mockResolvedValue(failed);
        for (let index = 0; index < 500; index++) {
          await harness.outbox.enqueue(delivery({ principalKey: 'busy', webhookId: 'msg_later' }));
        }
        harness.attempt.mockClear();
        const read = jest.spyOn(harness.storage, 'mget');
        const recordsRead: number[] = [];
        // The due one is stored first, and comes last in the first look
        random.mockReturnValueOnce(1);

        // Enough that only a fixed part leaves the due one out in all of them
        for (let request = 0; request < 80 && attempted(harness).length === 0; request++) {
          read.mockClear();
          await harness.outbox.sweepIfDue();
          const toFindTheDueOnes = read.mock.calls.filter(([keys]) => keys.length > 1);
          recordsRead.push(toFindTheDueOnes.flatMap(([keys]) => keys).length);
        }

        expect(attempted(harness)).toEqual(['msg_0']);
        expect(recordsRead.length).toBeGreaterThan(1);
        expect(Math.max(...recordsRead)).toBe(200);
      });

      it('asks about as many suspended subscriptions as there are slots, and next time about the others', async () => {
        const isSuspended = jest.fn(async (_subscription: { subscriptionId: string }) => true);
        const harness = await newOutbox({ isSuspended });
        harness.attempt.mockResolvedValue({ result: 'waiting', suspendedSince: NOW });
        for (let index = 0; index < concurrency + 5; index++) {
          await harness.outbox.enqueue(delivery({ subscriptionId: `sub_${index}` }));
        }

        await harness.outbox.sweep();
        expect(isSuspended).toHaveBeenCalledTimes(concurrency);
        await harness.outbox.sweep();

        const asked = isSuspended.mock.calls.map(([{ subscriptionId }]) => subscriptionId);
        expect(asked).toHaveLength(2 * concurrency);
        expect(new Set(asked).size).toBe(concurrency + 5);
      });

      describe('in a tick of a clock', () => {
        it('makes many of them, the longest due of each owner in turns, and leaves the rest', async () => {
          const busy = Array.from({ length: MAX_RETRIES_IN_TICK }, () => 'busy');
          const harness = await backlogOf([...busy, 'ben', 'cleo']);

          await harness.outbox.sweepInTick();

          const made = attempted(harness);
          expect(made).toHaveLength(MAX_RETRIES_IN_TICK);
          expect(made.slice(0, 4)).toEqual(['msg_0', 'msg_300', 'msg_301', 'msg_1']);
          expect(made).not.toContain('msg_299');
          await harness.outbox.sweepInTick();
          expect(attempted(harness).slice(MAX_RETRIES_IN_TICK)).toEqual(['msg_298', 'msg_299']);
        });

        it('leaves half of the slots free, and starts no more after 45 seconds', async () => {
          const harness = await backlogOf(Array.from({ length: 10 * concurrency }, (_, index) => `owner_${index}`));
          const startedAt: number[] = [];
          harness.attempt.mockImplementation(async () => {
            startedAt.push(Date.now() - NOW - OUTBOX_SWEEP_INTERVAL_MS);
            await new Promise((resolve) => setTimeout(resolve, 9_000));
            return delivered;
          });

          const sweeping = harness.outbox.sweepInTick();
          await advance(0);
          expect(startedAt).toHaveLength(concurrency / 2);
          await advance(60_000);
          await sweeping;

          expect([...new Set(startedAt)]).toEqual([0, 9_000, 18_000, 27_000, 36_000]);
          expect(startedAt).toHaveLength((5 * concurrency) / 2);
        });

        it('reads a long backlog once when none of it is due, and no more than 5,000 of a longer one', async () => {
          const harness = await newOutbox();
          harness.attempt.mockResolvedValue(failed);
          const id = await harness.outbox.enqueue(delivery());
          const record = JSON.parse((await harness.storage.get(`outbox:${id}`)) ?? '{}');
          const store = async (from: number, to: number) => {
            for (let index = from; index < to; index++) {
              await harness.storage.set(`outbox:dlv_${index}`, JSON.stringify({ ...record, id: `dlv_${index}` }));
            }
          };
          await store(1, 500);
          harness.attempt.mockClear();
          const list = jest.spyOn(harness.storage, 'keys');
          const read = jest.spyOn(harness.storage, 'mget');

          await harness.outbox.sweepInTick();
          expect(list).toHaveBeenCalledTimes(1);
          expect(read.mock.calls.flatMap(([keys]) => keys)).toHaveLength(500);
          read.mockClear();
          await store(500, 5_100);
          await harness.outbox.sweepInTick();

          expect(read.mock.calls.flatMap(([keys]) => keys)).toHaveLength(5_000);
          expect(harness.attempt).not.toHaveBeenCalled();
        });
      });
    });

    it('logs a sweep that fails, and does not fail the request that makes it', async () => {
      const { outbox, storage, warn } = await newOutbox();
      const failure = new Error('store down');
      jest.spyOn(storage, 'keys').mockRejectedValueOnce(failure);

      await expect(outbox.sweepIfDue()).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledWith('The outbox sweep failed', failure);
    });

    it('does not run a retry that is not due yet', async () => {
      const slow = { ...settings, backoffMs: 60_000, maxBackoffMs: 60_000 };
      const { outbox, attempt } = await newOutbox({ settings: slow }, [failed]);

      await outbox.enqueue(delivery());
      jest.setSystemTime(NOW + OUTBOX_SWEEP_INTERVAL_MS);
      await outbox.sweepIfDue();

      expect(attempt).toHaveBeenCalledTimes(1);
    });
  });

  describe('at rest', () => {
    it('stores nothing readable when it has a secret, and reads it back', async () => {
      const { outbox, attempt, storage } = await newOutbox({ secret: 'outbox-secret-for-specs' });
      const target = { url: 'https://hooks.example.com/mcp', secret: 'whsec_c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0' };

      await outbox.enqueue(delivery({ kind: 'terminated', target }));
      const stored = (await storage.mget(await storage.keys('outbox:*'))).join('\n');
      await advance(0);

      expect(stored).not.toContain(target.secret);
      expect(stored).not.toContain('hooks.example.com');
      expect(stored).not.toContain('evt_1');
      expect(attempt.mock.calls[0][0]).toMatchObject({ kind: 'terminated', target });
    });

    it('skips a record it cannot read', async () => {
      const { outbox, attempt, storage } = await newOutbox();
      await storage.set('outbox:dlv_broken', 'not a record');
      await storage.set('outbox:dlv_other', JSON.stringify({ id: 'dlv_another' }));

      await outbox.sweep();
      await advance(0);

      expect(attempt).not.toHaveBeenCalled();
    });

    it('logs a delivery it cannot attempt because the store failed', async () => {
      const { outbox, storage, warn } = await newOutbox();
      const failure = new Error('store down');
      await outbox.enqueue(delivery());
      jest.spyOn(storage, 'get').mockRejectedValue(failure);

      await advance(0);

      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^Delivery dlv_\S+ could not be attempted$/), failure);
    });
  });
});
