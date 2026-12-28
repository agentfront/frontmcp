/**
 * The sweep of a browser build without native `AsyncContext` (`#async-context` → the browser implementation), where no
 * timer runs: the request that finds it due makes the attempts, one after another.
 */
import { createMemoryStorage } from '@frontmcp/utils';

import { eventsConfigSchema } from '../../common/metadata/event.metadata';
import { EventOutbox, OUTBOX_SWEEP_INTERVAL_MS, type EventDeliveryOutcome } from '../delivery/event-outbox';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));
jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  const browser = { ...actual.getRuntimeContext(), runtime: 'browser', deployment: 'browser' };
  return { ...actual, getRuntimeContext: () => browser };
});

/** More than one sweep attempts. */
const DELIVERIES = 230;

describe('EventOutbox on the browser async context', () => {
  it('makes the attempts of a sweep one at a time, and goes on with the next where the list is too long for one', async () => {
    const storage = createMemoryStorage({ prefix: 'spec:events:' });
    await storage.connect();
    const overlap = { now: 0, most: 0 };
    let outcome: EventDeliveryOutcome = { result: 'failed', category: 'http_5xx' };
    const attempt = jest.fn(async () => {
      overlap.most = Math.max(overlap.most, ++overlap.now);
      await new Promise((resolve) => setImmediate(resolve));
      overlap.now--;
      return outcome;
    });
    const outbox = new EventOutbox({
      storage,
      durable: false,
      settings: eventsConfigSchema.parse({}).webhook.delivery,
      attempt,
      metrics: { count: jest.fn() },
      logger: { child: () => ({ warn: jest.fn() }) } as never,
    });
    for (let index = 0; index < DELIVERIES; index++) {
      const subscriptionId = `sub_${String(index % 3)}`;
      await outbox.enqueue({
        kind: 'event',
        subscriptionId,
        eventName: 'order.created',
        body: '{}',
        webhookId: `msg_${index}`,
      });
    }
    attempt.mockClear();
    outcome = { result: 'delivered' };

    while ((await outbox.depth()) > 0 && attempt.mock.calls.length < DELIVERIES) {
      await outbox.sweepIfDue(Date.now() + 10 * OUTBOX_SWEEP_INTERVAL_MS);
    }

    expect(attempt).toHaveBeenCalledTimes(DELIVERIES);
    expect(overlap.most).toBe(1);
    expect(await outbox.depth()).toBe(0);
  });
});
