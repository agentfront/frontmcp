import { createMemoryStorage, getRuntimeContext, type NamespacedStorage } from '@frontmcp/utils';

import { eventsConfigSchema } from '../../common/metadata/event.metadata';
import {
  EventOutbox,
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
const settings = eventsConfigSchema.parse({}).webhook.delivery;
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
  attempt: jest.Mock<Promise<EventDeliveryOutcome>, [EventDeliveryRecord]>;
  count: jest.Mock;
  warn: jest.Mock;
  storage: NamespacedStorage;
}

async function outboxOver(
  storage: NamespacedStorage,
  overrides: Partial<EventOutboxOptions> = {},
  outcomes: EventDeliveryOutcome[] = [],
): Promise<Harness> {
  const attempt = jest.fn<Promise<EventDeliveryOutcome>, [EventDeliveryRecord]>();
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
    it('waits and looks again every 30 seconds, without using its attempts', async () => {
      const { outbox, attempt } = await newOutbox({}, [{ result: 'waiting' }, { result: 'waiting' }]);

      await outbox.enqueue(delivery());
      await advance(60_000);

      expect(attempt).toHaveBeenCalledTimes(3);
      expect(attempt.mock.calls.map(([record]) => record.attempt)).toEqual([0, 0, 0]);
    });

    it('is abandoned when the subscription is still suspended at the end of the retry window', async () => {
      const { outbox, attempt, warn } = await newOutbox();
      attempt.mockResolvedValue({ result: 'waiting' });

      await outbox.enqueue(delivery());
      await advance(settings.retryWindowMs + 30_000);

      await expect(outbox.depth()).resolves.toBe(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('the subscription is suspended'));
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

      it('finishes an attempt that ends its subscription where no process is long-lived', async () => {
        const slots = { concurrencyPerSubscriber: 2, reservedForHighPriority: 1 };
        jest.mocked(getRuntimeContext).mockReturnValue({ runtime: 'node', deployment: 'serverless' } as never);
        const { outbox, attempt } = await newOutbox({ settings: { ...settings, ...slots } });
        const ofAda = { principalKey: 'principal:ada' };
        // As `events:deliver` does: the attempt queues the envelope while it holds its slot
        attempt.mockImplementation(async ({ kind }) => {
          if (kind === 'terminated') return delivered;
          await outbox.enqueue(delivery({ ...ofAda, kind: 'terminated', webhookId: 'msg_end' }));
          return { result: 'dropped', reason: 'gone' };
        });

        const settledIds: string[] = [];
        for (const webhookId of ['msg_1', 'msg_2']) {
          void outbox.enqueue(delivery({ ...ofAda, webhookId })).then(() => settledIds.push(webhookId));
          await advance(0);
        }

        expect(settledIds).toEqual(['msg_1', 'msg_2']);
        await expect(outbox.depth()).resolves.toBe(0);
      });
    });
  });

  describe('the slots of a request', () => {
    const neverEnds = () => new Promise<EventDeliveryOutcome>(() => undefined);
    const many = 2 * settings.concurrency;
    let request: object;

    beforeEach(() => {
      request = {};
      jest.mocked(getRuntimeContext).mockReturnValue({ runtime: 'edge', deployment: 'serverless' } as never);
    });

    const edgeOutbox = (storage: NamespacedStorage, outcomes: EventDeliveryOutcome[] = []) =>
      outboxOver(storage, { runningRequest: () => request }, outcomes);

    it('limit its attempts together on an edge runtime, however many publishes it makes', async () => {
      const { outbox, attempt } = await edgeOutbox(await sharedStorage());
      attempt.mockImplementation(neverEnds);

      for (let index = 0; index < many; index++) {
        void outbox.forRequest().enqueue(delivery({ principalKey: `owner_${index}` }));
      }
      await advance(0);

      expect(attempt).toHaveBeenCalledTimes(settings.concurrency);
    });

    it('hold what its attempts queue too, also from a request of the owner', async () => {
      const { outbox, attempt } = await edgeOutbox(await sharedStorage());
      const publisher = request;
      attempt.mockImplementation(async ({ webhookId }) => {
        if (webhookId !== 'msg_1') return neverEnds();
        request = {};
        for (let index = 0; index < many; index++) {
          await outbox.forRequest().enqueue(delivery({ principalKey: `owner_${index}`, webhookId: 'msg_queued' }));
        }
        request = publisher;
        return delivered;
      });

      void outbox.forRequest().enqueue(delivery());
      await advance(0);
      void outbox.forRequest().enqueue(delivery({ principalKey: 'owner_next', webhookId: 'msg_next' }));
      await advance(0);

      expect(attempt).toHaveBeenCalledTimes(1 + settings.concurrency);
    });

    it('are those of the process on every other runtime', async () => {
      jest.mocked(getRuntimeContext).mockImplementation(jest.requireActual('@frontmcp/utils').getRuntimeContext);
      const { outbox, attempt } = await newOutbox();
      attempt.mockImplementation(neverEnds);

      for (let index = 0; index < many; index++) {
        await outbox.forRequest().enqueue(delivery({ principalKey: `owner_${index}` }));
      }
      await advance(0);

      expect(attempt).toHaveBeenCalledTimes(settings.concurrency);
    });

    it('do not keep the next request from a failed delivery that is due, nor make each request look for one', async () => {
      const storage = await sharedStorage();
      const { outbox, attempt } = await edgeOutbox(storage, [failed]);
      const keys = jest.spyOn(storage, 'keys');
      await outbox.forRequest().enqueue(delivery());
      const nextRequestLooksAt = async (now: number) => {
        jest.setSystemTime(now);
        request = {};
        await outbox.forRequest().sweepIfDue();
      };

      await nextRequestLooksAt(NOW + settings.backoffMs - 1);
      await nextRequestLooksAt(NOW + settings.backoffMs);
      expect(keys).toHaveBeenCalledTimes(1);
      expect(attempt).toHaveBeenCalledTimes(1);
      await nextRequestLooksAt(NOW + settings.backoffMs + OUTBOX_SWEEP_INTERVAL_MS);

      expect(attempt).toHaveBeenCalledTimes(2);
      await expect(storage.count('outbox:*')).resolves.toBe(0);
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
    it('does not sweep: nobody else can hold its deliveries', async () => {
      const { outbox, storage } = await newOutbox({ durable: false });
      const keys = jest.spyOn(storage, 'keys');

      outbox.start();
      await outbox.sweep();
      await advance(OUTBOX_SWEEP_INTERVAL_MS * 2);

      expect(keys).not.toHaveBeenCalled();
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

      finish(failed);
      await stopped;
      await advance(settings.retryWindowMs);

      expect(attempt).toHaveBeenCalledTimes(1);
      await expect(outbox.depth()).resolves.toBe(1);
    });

    it.each([
      { durable: true, attempts: 1, left: 1 },
      { durable: false, attempts: 2, left: 0 },
    ])('with durable: $durable, makes $attempts of an attempt under way and one that waits', async (expected) => {
      const { outbox, attempt } = await newOutbox({
        durable: expected.durable,
        settings: { ...settings, concurrency: 1 },
      });
      let finish: (outcome: EventDeliveryOutcome) => void = () => undefined;
      attempt.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
      attempt.mockResolvedValue({ result: 'delivered' });
      await outbox.enqueue(delivery());
      const second = delivery();
      await outbox.enqueue(second);
      await advance(0);
      expect(outbox.waitingCount(second as never)).toBe(1);

      const stopped = outbox.stop();
      finish({ result: 'delivered' });
      await stopped;

      expect(attempt).toHaveBeenCalledTimes(expected.attempts);
      await expect(outbox.depth()).resolves.toBe(expected.left);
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

  describe('where no process is long-lived', () => {
    beforeEach(() => {
      jest.mocked(getRuntimeContext).mockReturnValue({ runtime: 'node', deployment: 'serverless' } as never);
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

    it('logs a look for retries that fails', async () => {
      const { outbox, storage, warn } = await newOutbox();
      const failure = new Error('store down');
      jest.spyOn(storage, 'keys').mockRejectedValue(failure);

      await expect(outbox.sweepIfDue()).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledWith('The outbox sweep failed', failure);
    });

    it('makes no look for retries inside an attempt', async () => {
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

    it('attempts what the code of an attempt queues after it ended', async () => {
      const { outbox, attempt } = await newOutbox();
      attempt.mockImplementationOnce(async () => {
        const later = new Promise((resolve) => setTimeout(resolve, 1_000));
        void later.then(() => outbox.enqueue(delivery({ webhookId: 'msg_later' })));
        return delivered;
      });

      await outbox.enqueue(delivery());
      await advance(1_000);

      expect(attempt.mock.calls.map(([{ webhookId }]) => webhookId)).toEqual(['msg_1', 'msg_later']);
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
