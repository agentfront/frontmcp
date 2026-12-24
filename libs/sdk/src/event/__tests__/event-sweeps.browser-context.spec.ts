/**
 * The look for ended subscriptions in a browser build without native `AsyncContext` (`#async-context` → the browser
 * implementation): no timer runs there, so a request finds it due, and it takes a turn of its own after that request.
 */
import { createMemoryStorage, runRequestExclusive } from '@frontmcp/utils';

import { type EventContext, type EventSubscriptionRef } from '../../common';
import { eventsConfigSchema } from '../../common/metadata/event.metadata';
import { EventPollLeases, type PollLeaseRequest } from '../poll/event-poll-leases';
import { StorageEventSubscriptionStore } from '../subscription/event-subscription.store';
import { EventSubscriptions } from '../subscription/event-subscriptions';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));

const MINUTE_MS = 60_000;
const logger = { child: () => ({ warn: jest.fn() }) } as never;

/** Takes a turn: what was queued before it has run then. */
const afterTheQueue = () => runRequestExclusive(() => undefined);

describe('the look for ended subscriptions on the browser async context', () => {
  afterEach(() => jest.restoreAllMocks());

  it('of webhook subscriptions is made once, after the request that found it due', async () => {
    const storage = createMemoryStorage({ prefix: 'spec:events:' });
    await storage.connect();
    const store = new StorageEventSubscriptionStore({ storage });
    const listExpired = jest.spyOn(store, 'listExpired');
    const subscriptions = new EventSubscriptions({
      events: { findByName: () => undefined },
      store,
      durable: false,
      verifier: {} as never,
      settings: eventsConfigSchema.parse({}).subscriptions,
      rotationGraceMs: 0,
      logger,
    });

    await runRequestExclusive(async () => {
      subscriptions.sweepIfDue();
      subscriptions.sweepIfDue();
      await new Promise((resolve) => setImmediate(resolve));
      expect(listExpired).not.toHaveBeenCalled();
    });
    await afterTheQueue();

    expect(listExpired).toHaveBeenCalledTimes(1);
  });

  describe('of poll subscriptions', () => {
    const pollOf = (id: string, context: Partial<EventContext>): PollLeaseRequest => {
      const subscriber = { sub: id, roles: [], permissions: [], scopes: [], claims: {} };
      const subscription: EventSubscriptionRef = { id, name: 'order.created', mode: 'poll', subscriber };
      const leaseMs = 5 * MINUTE_MS;
      return { subscription, arguments: {}, principalKey: id, leaseMs, context: context as EventContext };
    };

    async function startLeases() {
      const events = { onSubscribe: jest.fn(), onUnsubscribe: jest.fn() };
      const leases = new EventPollLeases({ maxPerPrincipal: 100, logger });
      const sweep = jest.spyOn(leases, 'sweep');
      const poll = (id: string) => leases.renew(pollOf(id, events));
      await poll('ada');
      await afterTheQueue();
      sweep.mockClear();
      const later = Date.now() + 6 * MINUTE_MS;
      jest.spyOn(Date, 'now').mockImplementation(() => later);
      return { ...events, sweep, poll };
    }

    it('is made once, after the request that found it due', async () => {
      const { poll, sweep, onUnsubscribe } = await startLeases();

      await runRequestExclusive(async () => {
        await poll('ben');
        await poll('cleo');
        expect(sweep).not.toHaveBeenCalled();
      });
      await afterTheQueue();

      expect(sweep).toHaveBeenCalledTimes(1);
      expect(onUnsubscribe.mock.calls.map(([, { id }, reason]) => [id, reason])).toEqual([['ada', 'expired']]);
    });

    it('leaves a lapsed one to the poll of its caller, which ends it and starts it again', async () => {
      const { poll, onSubscribe, onUnsubscribe } = await startLeases();
      onSubscribe.mockClear();

      await runRequestExclusive(async () => {
        await Promise.all([poll('ada'), poll('ada')]);
        expect([onUnsubscribe.mock.calls.length, onSubscribe.mock.calls.length]).toEqual([1, 1]);
      });
      await afterTheQueue();

      expect(onUnsubscribe.mock.calls.map(([, { id }, reason]) => [id, reason])).toEqual([['ada', 'expired']]);
      expect(onSubscribe).toHaveBeenCalledTimes(1);
      expect(onUnsubscribe.mock.invocationCallOrder[0]).toBeLessThan(onSubscribe.mock.invocationCallOrder[0]);
    });
  });
});
