/**
 * E2E: event subscriptions of a Worker in D1 and in a Durable Object (`events.store`), in workerd.
 *
 * The fixture is built by the CLI with `deployments[].storage` and run as two isolates that share the stores. A restart
 * stops both and starts two with empty memory, so what they know afterwards comes from the store.
 */
import { rm } from '@frontmcp/utils';

import {
  bundleEventsWorker,
  EventsWorker,
  OutsideWorld,
  toolsOfManifest,
  type EventsStore,
  type Isolate,
} from './helpers/events-worker';

const SIGNING_SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;

let bundleDir: string;

beforeAll(async () => {
  bundleDir = await bundleEventsWorker();
}, 170_000);

afterAll(async () => {
  await rm(bundleDir, { recursive: true, force: true });
});

it('builds with a manifest and --strict-lint, where subscriptions without expiry need the store', async () => {
  expect(await toolsOfManifest()).toEqual(['place_order']);
});

describe.each<EventsStore>(['d1', 'durable-object'])('events.store of a Worker on %s (workerd)', (store) => {
  let outside: OutsideWorld;
  let worker: EventsWorker;
  let nour: string;

  beforeEach(async () => {
    outside = await OutsideWorld.create();
    worker = await EventsWorker.start(bundleDir, store, outside);
    nour = await outside.sign('nour', 'acme');
  });

  afterEach(() => worker.dispose());

  const subscribe = (isolate: Isolate, token: string, path: string, name = 'order.created') =>
    worker.request(isolate, token, 'events/subscribe', {
      name,
      arguments: {},
      delivery: { mode: 'webhook', url: `https://hooks.example.com${path}`, secret: SIGNING_SECRET },
    });

  const orderCall = (orderId: string, wait = true) => ({ name: 'place_order', arguments: { orderId, wait } });

  async function placeOrder(isolate: Isolate, orderId: string, wait = true): Promise<number | null | undefined> {
    const answer = await worker.request(isolate, nour, 'tools/call', orderCall(orderId, wait));
    if (!answer.result) throw new Error(`place_order failed: ${JSON.stringify(answer.error)}\n${worker.log}`);
    return answer.result.structuredContent?.matched;
  }

  const ordersReceived = () => outside.deliveries.map(({ orderId }) => orderId);

  async function until(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`waited 10 s in vain\n${worker.log}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it('delivers to a subscription made on another isolate, also after both restarted', async () => {
    const subscribed = await subscribe('ISOLATE_1', nour, '/orders');
    expect(subscribed.result?.['id']).toMatch(/^sub_[0-9a-f]{32}$/);

    await expect(placeOrder('ISOLATE_2', 'o-1')).resolves.toBe(1);
    await worker.restart();
    await expect(placeOrder('ISOLATE_2', 'o-2')).resolves.toBe(1);

    expect(ordersReceived()).toEqual(['o-1', 'o-2']);
    const refreshed = await subscribe('ISOLATE_1', nour, '/orders');
    expect(refreshed.result).toMatchObject({ id: subscribed.result?.['id'], deliveryStatus: { active: true } });
  });

  it("counts a caller's subscriptions over all isolates and a restart, and other tenants' apart", async () => {
    await subscribe('ISOLATE_1', nour, '/first');
    await subscribe('ISOLATE_2', nour, '/second');
    await worker.restart();

    const third = await subscribe('ISOLATE_1', nour, '/third');
    const ofOtherTenant = await subscribe('ISOLATE_1', await outside.sign('nour', 'globex'), '/third');

    expect(third.error?.data).toMatchObject({ limit: 'subscriptions', max: 2 });
    expect(ofOtherTenant.error).toBeUndefined();
  });

  it('ends the delivery of a publish that nobody waits for, or whose caller is gone', async () => {
    await subscribe('ISOLATE_1', nour, '/orders');
    const acknowledged: string[] = [];
    outside.answerDelivery = async ({ orderId }) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      acknowledged.push(orderId);
      return new Response(null, { status: 200 });
    };

    await expect(placeOrder('ISOLATE_1', 'o-not-awaited', false)).resolves.toBeNull();
    await worker.requestThatEnds('ISOLATE_1', nour, 'tools/call', orderCall('o-caller-gone'), 300);
    await until(() => acknowledged.length === 2);
    await worker.restart();
    outside.answerDelivery = async () => new Response(null, { status: 200 });
    await placeOrder('ISOLATE_1', 'o-next');

    expect(ordersReceived().sort()).toEqual(['o-caller-gone', 'o-next', 'o-not-awaited']);
  });

  it('answers the next publish in time while the callbacks of ended requests still hang', async () => {
    await subscribe('ISOLATE_1', nour, '/orders');
    outside.answerDelivery = ({ orderId }) =>
      orderId === 'o-next' ? Promise.resolve(new Response(null, { status: 200 })) : new Promise(() => undefined);
    for (let index = 0; index < 5; index++) {
      await worker.requestThatEnds('ISOLATE_1', nour, 'tools/call', orderCall(`o-${index}`), 200);
    }

    const startedAt = Date.now();
    await expect(placeOrder('ISOLATE_1', 'o-next')).resolves.toBe(1);

    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(ordersReceived()).toContain('o-next');
  });

  it('delivers to the seventh of seven receivers while the other six hang', async () => {
    for (let index = 0; index < 7; index++) {
      await subscribe('ISOLATE_1', await outside.sign(`user-${index}`, 'acme'), `/receiver-${index}`);
    }
    let answered = 0;
    outside.answerDelivery = async () => {
      if (outside.deliveries.length <= 6) return new Promise(() => undefined);
      answered += 1;
      return new Response(null, { status: 200 });
    };

    await expect(placeOrder('ISOLATE_1', 'o-1')).resolves.toBe(7);

    expect(new Set(outside.deliveries.map(({ path }) => path)).size).toBe(7);
    expect(answered).toBe(1);
  });

  it('reads an event with check() when the clock calls, from where the subscription stands, and delivers it once', async () => {
    const subscribed = await subscribe('ISOLATE_1', nour, '/shipped', 'order.shipped');
    expect(subscribed.error).toBeUndefined();
    await worker.restart();

    const outcomes = await Promise.all([worker.tick('ISOLATE_1'), worker.tick('ISOLATE_2')]);

    expect(outcomes).toEqual(['ok', 'ok']);
    expect(outside.deliveries.map(({ path, orderId }) => [path, orderId])).toEqual([['/shipped', 'o-shipped']]);
  });

  it('makes a failed delivery again with the next publish, on any isolate, under the same webhook-id', async () => {
    await subscribe('ISOLATE_1', nour, '/orders');
    outside.answerDelivery = async () => new Response(null, { status: 503 });
    await placeOrder('ISOLATE_1', 'o-failed');
    outside.answerDelivery = async () => new Response(null, { status: 200 });
    await new Promise((resolve) => setTimeout(resolve, 150));

    await placeOrder('ISOLATE_2', 'o-next');

    await until(() => outside.deliveries.length === 3);
    expect(ordersReceived()).toEqual(['o-failed', 'o-next', 'o-failed']);
    expect(outside.deliveries[2].webhookId).toBe(outside.deliveries[0].webhookId);
  });

  it('answers a publish in time while the retries of failed deliveries hang', async () => {
    await subscribe('ISOLATE_1', nour, '/hangs');
    await subscribe('ISOLATE_1', await outside.sign('ada', 'acme'), '/orders');
    outside.answerDelivery = async ({ path }) => new Response(null, { status: path === '/hangs' ? 503 : 200 });
    for (let index = 0; index < 5; index++) await placeOrder('ISOLATE_1', `o-${index}`);
    outside.answerDelivery = ({ path, orderId }) =>
      path === '/hangs' && orderId !== 'o-next'
        ? new Promise(() => undefined)
        : Promise.resolve(new Response(null, { status: 200 }));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const startedAt = Date.now();

    await expect(placeOrder('ISOLATE_2', 'o-next')).resolves.toBe(2);

    expect(Date.now() - startedAt).toBeLessThan(3_000);
    await until(() => outside.deliveries.filter(({ path }) => path === '/hangs').length > 6);
  });
});
