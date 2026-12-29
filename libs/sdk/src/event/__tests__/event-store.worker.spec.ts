/**
 * Events on a Cloudflare Worker, with `events.store` on D1 or a Durable Object: each server here is one isolate, and all
 * share the Worker's bindings. The platform stops a request once it is answered, but for what `ctx.waitUntil` has.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret, setWorkerBindings, type NamespacedStorage } from '@frontmcp/utils';

import { TestRunHost } from '../../__test-utils__/helpers/background-run-host.helpers';
import { createTestWorkerBindings } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { ServerClock } from '../../clock/server-clock';
import {
  App,
  event,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../common';
import { type Scope } from '../../scope/scope.instance';
import { TASKS_CLIENT_CAPABILITY } from '../../transport/mcp-20260728';
import { signWorkflowWebhook } from '../../workflow/trigger/workflow-webhook.signature';
import { EventOutbox } from '../delivery/event-outbox';
import { ScopeEventPublisher } from '../event-publisher';
import { EventPublishIdempotency } from '../publish-endpoint/event-publish-idempotency';
import { EventReplays, READING_IN_TICK_MS } from '../replay/event-replays';
import { SUBSCRIPTION_SWEEP_INTERVAL_MS } from '../subscription/event-subscriptions';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  const getRuntimeContext = () => ({ ...actual.getRuntimeContext(), runtime: 'edge', deployment: 'serverless' });
  return { ...actual, getRuntimeContext, isEdgeRuntime: () => true };
});

jest.setTimeout(30_000);

const PUBLISH_SECRET = 'publish-endpoint-secret-of-32-chars!';
const onUnsubscribe = jest.fn();
const orderCreated = event({ name: 'order.created', payloadSchema: { orderId: z.string() }, onUnsubscribe });

@Tool({ name: 'place_order', inputSchema: { orderId: z.string(), wait: z.boolean() } })
class PlaceOrderTool extends ToolContext {
  async execute({ orderId, wait }: { orderId: string; wait: boolean }) {
    const publishing = this.events.publish(orderCreated, { orderId });
    return { matched: wait ? (await publishing).matched : null };
  }
}

@Tool({ name: 'import_order', inputSchema: { orderId: z.string() }, execution: { taskSupport: 'optional' } })
class ImportOrderTool extends ToolContext {
  async execute({ orderId }: { orderId: string }) {
    const { matched } = await this.events.publish(orderCreated, { orderId });
    return { matched };
  }
}

@App({ id: 'shop', name: 'Shop', tools: [PlaceOrderTool, ImportOrderTool], events: [orderCreated] })
class ShopApp {}

const shipped: string[] = [];
let shipping: () => Promise<void> = async () => undefined;
const orderShipped = event({
  name: 'order.shipped',
  payloadSchema: { orderId: z.string() },
  async check(_args, cursor) {
    await shipping();
    const events = shipped
      .slice(cursor === null ? shipped.length : Number(cursor))
      .map((orderId) => ({ data: { orderId } }));
    return { events, cursor: String(shipped.length) };
  },
});

@App({ id: 'shipping', name: 'Shipping', events: [orderShipped] })
class ShippingApp {}

/** A Worker's `ctx` for one request: what it was asked to wait for. */
class WorkerContext {
  readonly kept: Array<Promise<unknown>> = [];

  waitUntil(work: Promise<unknown>): void {
    this.kept.push(work);
  }

  /** Whether the platform still waits for some of it. */
  async isWaiting(): Promise<boolean> {
    const soon = new Promise((resolve) => setTimeout(() => resolve('waiting'), 50));
    return (await Promise.race([Promise.all(this.kept), soon])) === 'waiting';
  }
}

describe.each(['cloudflare-d1', 'cloudflare-durable-object'] as const)('events of a Worker on %s', (type) => {
  const savedSecret = process.env['MCP_EVENTS_SECRET'];
  const savedSessionSecret = process.env['MCP_SESSION_SECRET'];
  const isolates: TestFetchServer[] = [];
  const received: string[] = [];
  let issuer: TestJwtIssuer;
  let receiver: http.Server;
  let callback: string;
  let answerDelivery: (response: http.ServerResponse) => void;

  const acknowledge = (response: http.ServerResponse) => void response.writeHead(200).end();

  beforeAll(async () => {
    process.env['MCP_EVENTS_SECRET'] = 'an-events-secret-for-specs';
    process.env['MCP_SESSION_SECRET'] = 'a-session-secret-for-specs-0123456789';
    issuer = await createTestJwtIssuer();
    receiver = http.createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString()));
      request.on('end', () => {
        received.push((JSON.parse(body) as { data: { orderId: string } }).data.orderId);
        answerDelivery(response);
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    callback = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
  });

  beforeEach(() => {
    setWorkerBindings(createTestWorkerBindings());
    received.length = 0;
    answerDelivery = acknowledge;
    onUnsubscribe.mockReset();
  });

  afterEach(async () => {
    for (const { instance } of isolates.splice(0)) await instance.shutdown();
    setWorkerBindings({});
  });

  afterAll(async () => {
    if (savedSecret === undefined) delete process.env['MCP_EVENTS_SECRET'];
    else process.env['MCP_EVENTS_SECRET'] = savedSecret;
    if (savedSessionSecret === undefined) delete process.env['MCP_SESSION_SECRET'];
    else process.env['MCP_SESSION_SECRET'] = savedSessionSecret;
    receiver.closeAllConnections();
    await new Promise((resolve) => receiver.close(resolve));
  });

  async function startIsolate(
    events: FrontMcpConfigInput['events'] = {},
    extra: Partial<FrontMcpConfigInput> = {},
    host?: { clock?: ServerClock; backgroundRuns?: TestRunHost },
  ): Promise<TestFetchServer> {
    const config = {
      info: { name: 'worker-events', version: '1.0.0' },
      apps: [ShopApp],
      auth: {
        mode: 'transparent',
        provider: issuer.issuer,
        providerConfig: { jwks: issuer.jwks },
        requireAudience: false,
      },
      events: {
        store: { type },
        webhook: { unsafeAllowLocalCallbacks: true, allowedCallbacks: [callback], delivery: { backoffMs: 1 } },
        ...events,
      },
      ...extra,
    } as FrontMcpConfigInput;
    const server = await createTestFetchServer(config, host);
    isolates.push(server);
    return server;
  }

  async function call(
    server: TestFetchServer,
    ctx: WorkerContext,
    method: string,
    params: Record<string, unknown>,
    capabilities?: Record<string, unknown>,
  ) {
    const headers = { authorization: `Bearer ${await issuer.sign({}, 'ada')}` };
    const { message } = await rpc20260728((request) => server.handler(request, ctx), method, params, {
      headers,
      capabilities,
    });
    if (message.error) throw new Error(JSON.stringify(message.error));
    return message.result as Record<string, unknown>;
  }

  const subscribe = (server: TestFetchServer, ctx = new WorkerContext(), ttlMs?: number, name = 'order.created') =>
    call(server, ctx, 'events/subscribe', {
      name,
      arguments: {},
      delivery: { mode: 'webhook', url: callback, secret: generateStandardWebhookSecret() },
      ttlMs,
    });

  const placeOrder = (server: TestFetchServer, ctx: WorkerContext, orderId: string, wait = true) =>
    call(server, ctx, 'tools/call', { name: 'place_order', arguments: { orderId, wait } });

  it('delivers what one isolate publishes to a subscription made on another', async () => {
    await subscribe(await startIsolate());

    const placed = await placeOrder(await startIsolate(), new WorkerContext(), 'o-1');

    expect(placed['structuredContent']).toEqual({ matched: 1 });
    expect(received).toEqual(['o-1']);
  });

  it('delivers what a task publishes in the Durable Object of its run', async () => {
    const tasks = { tasks: { storage: { type } } } as Partial<FrontMcpConfigInput>;
    const objectScopes: Scope[] = [];
    const runs = new TestRunHost(() => objectScopes);
    const worker = await startIsolate({}, tasks, { backgroundRuns: runs });
    objectScopes.push(...((await startIsolate({}, tasks, { backgroundRuns: runs })).instance.getScopes() as Scope[]));
    await subscribe(worker);
    const importOrder = { name: 'import_order', arguments: { orderId: 'o-import' } };
    const started = await call(worker, new WorkerContext(), 'tools/call', importOrder, TASKS_CLIENT_CAPABILITY);
    expect(received).toEqual([]);

    await runs.start();

    const { taskId } = started['task'] as { taskId: string };
    const task = await call(worker, new WorkerContext(), 'tasks/get', { taskId }, TASKS_CLIENT_CAPABILITY);
    expect(task).toMatchObject({ status: 'completed', result: { structuredContent: { matched: 1 } } });
    expect(received).toEqual(['o-import']);
  });

  it('hands a publish that nobody waits for to waitUntil, until its delivery is answered', async () => {
    const server = await startIsolate();
    await subscribe(server);
    const pending: http.ServerResponse[] = [];
    answerDelivery = (response) => void pending.push(response);
    const ctx = new WorkerContext();

    await placeOrder(server, ctx, 'o-late', false);

    await expect(ctx.isWaiting()).resolves.toBe(true);
    pending.forEach(acknowledge);
    await Promise.all(ctx.kept);
    expect(received).toEqual(['o-late']);
    await expect((server.instance.getScopes()[0] as Scope).events?.outbox?.depth()).resolves.toBe(0);
  });

  it('sends its own event first, and does not wait for a retry that hangs', async () => {
    const first = await startIsolate();
    await subscribe(first);
    // Its look for retries is made with this one, so it makes none of the next itself
    await placeOrder(first, new WorkerContext(), 'o-first');
    answerDelivery = (response) => void response.writeHead(503).end();
    await placeOrder(first, new WorkerContext(), 'o-failed');
    received.length = 0;
    const pending: http.ServerResponse[] = [];
    answerDelivery = (response) =>
      received.at(-1) === 'o-failed' ? void pending.push(response) : acknowledge(response);
    const ctx = new WorkerContext();

    const placed = await placeOrder(await startIsolate(), ctx, 'o-next');

    expect(placed['structuredContent']).toEqual({ matched: 1 });
    while (pending.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(ctx.isWaiting()).resolves.toBe(true);
    expect(received).toEqual(['o-next', 'o-failed']);
    pending.forEach(acknowledge);
    await Promise.all(ctx.kept);
  });

  it('publishes although the pending deliveries cannot be looked for', async () => {
    const server = await startIsolate();
    await subscribe(server);
    const outbox = (server.instance.getScopes()[0] as Scope).events?.storage as NamespacedStorage;
    const { keys } = outbox;
    jest
      .spyOn(outbox, 'keys')
      .mockImplementation((pattern) =>
        pattern?.startsWith('outbox:') ? Promise.reject(new Error('store down')) : keys.call(outbox, pattern),
      );

    const placed = await placeOrder(server, new WorkerContext(), 'o-1');

    expect(placed['structuredContent']).toEqual({ matched: 1 });
    expect(received).toEqual(['o-1']);
  });

  it('hands the look for ended subscriptions to waitUntil, until their event is told', async () => {
    const server = await startIsolate({ subscriptions: { minTtlMs: 1, defaultTtlMs: 1 } });
    await subscribe(server, new WorkerContext(), 1);
    let endTelling: () => void = () => undefined;
    onUnsubscribe.mockReturnValue(new Promise<void>((resolve) => (endTelling = resolve)));
    const ctx = new WorkerContext();
    const later = Date.now() + SUBSCRIPTION_SWEEP_INTERVAL_MS + 1;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => later);

    await placeOrder(await startIsolate(), ctx, 'o-2');
    clock.mockRestore();

    await expect(ctx.isWaiting()).resolves.toBe(true);
    expect(onUnsubscribe).toHaveBeenCalledWith({}, expect.objectContaining({ name: 'order.created' }), 'expired');
    endTelling();
    await Promise.all(ctx.kept);
  });

  describe('with a clock', () => {
    const failing = (response: http.ServerResponse) => void response.writeHead(503).end();
    let clock: ServerClock;

    /** Place an order, and wait for what the platform keeps going after its answer. */
    async function placeOrderAndSettle(server: TestFetchServer, orderId: string): Promise<void> {
      const ctx = new WorkerContext();
      await placeOrder(server, ctx, orderId);
      await Promise.all(ctx.kept);
    }

    beforeEach(() => {
      clock = new ServerClock({ store: { type } });
    });

    afterEach(() => {
      jest.restoreAllMocks();
      shipping = async () => undefined;
    });

    it('delivers all that is due again at one tick, also more than fit into one look, and no request comes', async () => {
      const delivery = { backoffMs: 1, concurrency: 2 };
      const webhook = { unsafeAllowLocalCallbacks: true, allowedCallbacks: [callback], delivery };
      const server = await startIsolate({ webhook }, {}, { clock });
      await subscribe(server);
      answerDelivery = failing;
      const orders = Array.from({ length: 9 }, (_, index) => `o-${index}`);
      await Promise.all(orders.map((orderId) => placeOrderAndSettle(server, orderId)));
      const { outbox } = (server.instance.getScopes()[0] as Scope).events ?? {};
      await expect(outbox?.depth()).resolves.toBe(orders.length);
      received.length = 0;
      answerDelivery = acknowledge;
      const later = Date.now() + 60_000;
      jest.spyOn(Date, 'now').mockImplementation(() => later);

      await clock.tick({});

      expect([...received].sort()).toEqual(orders);
      await expect(outbox?.depth()).resolves.toBe(0);
    });

    it('sends each of them once when two isolates tick at once', async () => {
      const other = new ServerClock({ store: { type } });
      const server = await startIsolate({}, {}, { clock });
      await startIsolate({}, {}, { clock: other });
      await subscribe(server);
      answerDelivery = failing;
      await placeOrderAndSettle(server, 'o-1');
      received.length = 0;
      answerDelivery = acknowledge;
      const later = Date.now() + 60_000;
      jest.spyOn(Date, 'now').mockImplementation(() => later);

      await Promise.all([clock.tick({}), other.tick({})]);

      expect(received).toEqual(['o-1']);
    });

    it.each([
      ['says that a tick reaches only one isolate when the events are kept in memory', { store: undefined }, 1],
      ['has nothing to say when the isolates share them', {}, 0],
    ])('%s', async (_label, events, expected) => {
      const warnings: string[] = [];

      @LogTransport({ name: 'clock-warnings', description: 'Keeps the warnings about the store of the events' })
      class WarningsTransport extends LogTransportInterface {
        log({ level, message }: LogRecord): void {
          if (level === LogLevel.Warn && message.startsWith('events.store is in memory')) warnings.push(message);
        }
      }

      const logging = { level: LogLevel.Warn, enableConsole: false, transports: [WarningsTransport] };
      await startIsolate(events, { logging }, { clock });

      expect(warnings).toHaveLength(expected);
    });

    it('reads an event with check() for its subscriptions, and delivers what it finds in the same tick', async () => {
      const other = new ServerClock({ store: { type } });
      const apps = { apps: [ShippingApp] };
      const server = await startIsolate({}, apps, { clock });
      await startIsolate({}, apps, { clock: other });
      await subscribe(server, new WorkerContext(), undefined, 'order.shipped');
      let now = Date.now();
      jest.spyOn(Date, 'now').mockImplementation(() => now);

      shipped.push('s-1', 's-2');
      now += 60_000;
      await Promise.all([clock.tick({}), other.tick({})]);
      expect([...received].sort()).toEqual(['s-1', 's-2']);

      shipped.push('s-3');
      now += 60_000;
      await other.tick({});
      now += 60_000;
      await clock.tick({});
      expect([...received].sort()).toEqual(['s-1', 's-2', 's-3']);
    });

    /** Subscribes to an event whose check() takes longer than a tick waits before it delivers, a minute ago. */
    async function subscribeToSlowCheck(onRead: () => void = () => undefined): Promise<void> {
      const server = await startIsolate({}, { apps: [ShippingApp] }, { clock });
      await subscribe(server, new WorkerContext(), undefined, 'order.shipped');
      const { setTimeout: later } = globalThis;
      const sooner = (run: () => void, ms?: number) => later(run, ms === READING_IN_TICK_MS ? 10 : ms);
      jest.spyOn(globalThis, 'setTimeout').mockImplementation(sooner as typeof setTimeout);
      shipping = async () => {
        await new Promise((resolve) => later(resolve, 300));
        onRead();
      };
      const minuteLater = Date.now() + 60_000;
      jest.spyOn(Date, 'now').mockReturnValue(minuteLater);
    }

    it('delivers what a slow check() finds in the same tick too', async () => {
      await subscribeToSlowCheck();
      shipped.push('s-slow');

      await clock.tick({});

      expect(received).toEqual(['s-slow']);
    });

    it('delivers what a slow check() finds also when another event could not be read, and fails the tick', async () => {
      await subscribeToSlowCheck();
      shipped.push('s-slow');
      const { readInTick } = EventReplays.prototype;
      jest.spyOn(EventReplays.prototype, 'readInTick').mockImplementationOnce(async function (this: EventReplays, all) {
        await readInTick.call(this, all);
        throw new Error('the database is locked');
      });

      await expect(clock.tick({})).rejects.toThrow('The delivery of events by webhook');

      expect(received).toEqual(['s-slow']);
    });

    it('waits for a slow check() also when the deliveries failed, and fails the tick then', async () => {
      const onRead = jest.fn();
      await subscribeToSlowCheck(onRead);
      jest.spyOn(EventOutbox.prototype, 'sweepInTick').mockRejectedValueOnce(new Error('the database is locked'));

      await expect(clock.tick({})).rejects.toThrow('The delivery of events by webhook');

      expect(onRead).toHaveBeenCalledTimes(1);
    });

    it('is what an event with check() needs to be offered by webhook', async () => {
      const server = await startIsolate({}, { apps: [ShippingApp] });

      await expect(subscribe(server, new WorkerContext(), undefined, 'order.shipped')).rejects.toThrow('nsupported');
      // Kept in memory, a subscription is one that a tick on another isolate does not find
      const alone = await startIsolate({ store: undefined }, { apps: [ShippingApp] }, { clock });
      await expect(subscribe(alone, new WorkerContext(), undefined, 'order.shipped')).rejects.toThrow('nsupported');
    });

    it('ends the subscriptions whose time is over, a hundred at a tick', async () => {
      const server = await startIsolate({ subscriptions: { minTtlMs: 1, defaultTtlMs: 1 } }, {}, { clock });
      await subscribe(server, new WorkerContext(), 1);
      const { store } = (server.instance.getScopes()[0] as Scope).events?.subscriptions ?? {};
      const [subscription] = (await store?.listExpired(Date.now() + 1_000)) ?? [];
      for (let index = 1; index < 102; index++) {
        await store?.upsert({ ...subscription, id: `sub_${index}`, principalKey: `principal:${index}` });
      }
      const later = Date.now() + 1_000;
      jest.spyOn(Date, 'now').mockImplementation(() => later);

      await clock.tick({});
      expect(onUnsubscribe).toHaveBeenCalledTimes(100);
      await clock.tick({});

      expect(onUnsubscribe).toHaveBeenCalledTimes(102);
      expect(onUnsubscribe).toHaveBeenCalledWith({}, expect.objectContaining({ name: 'order.created' }), 'expired');
    });
  });

  describe('the publish endpoint', () => {
    const publishEndpoint = { enabled: true, secret: PUBLISH_SECRET };
    let signedAt = Math.floor(Date.now() / 1000) - 60;

    afterEach(() => jest.restoreAllMocks());

    const publish = (server: TestFetchServer, ctx = new WorkerContext()) => {
      const body = JSON.stringify({ name: 'order.created', data: { orderId: 'o-3' }, eventId: 'upstream-3' });
      const timestamp = String(++signedAt);
      const signature = signWorkflowWebhook(PUBLISH_SECRET, timestamp, new TextEncoder().encode(body));
      const headers = {
        'content-type': 'application/json',
        'x-frontmcp-timestamp': timestamp,
        'x-frontmcp-signature': signature,
      };
      return server.handler(new Request('http://localhost/events/publish', { method: 'POST', headers, body }), ctx);
    };

    it('hands a publish with an eventId to waitUntil until its answer is kept for a repeat', async () => {
      const server = await startIsolate({ publishEndpoint });
      const { complete } = EventPublishIdempotency.prototype;
      let isKept = false;
      jest.spyOn(EventPublishIdempotency.prototype, 'complete').mockImplementation(async function (
        this: EventPublishIdempotency,
        ...args
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        await complete.apply(this, args);
        isKept = true;
      });
      const ctx = new WorkerContext();

      void publish(server, ctx);
      while (ctx.kept.length < 2) await new Promise((resolve) => setImmediate(resolve));
      await Promise.all(ctx.kept);

      expect(isKept).toBe(true);
    });

    it.each([
      ['with webhook delivery', {}],
      ['without it, in public auth mode', { auth: { mode: 'public' } }],
    ])('publishes an eventId once among the isolates %s', async (_label, extra) => {
      const publishes = jest.spyOn(ScopeEventPublisher.prototype, 'publish');
      const [first, second] = [
        await startIsolate({ publishEndpoint }, extra as Partial<FrontMcpConfigInput>),
        await startIsolate({ publishEndpoint }, extra as Partial<FrontMcpConfigInput>),
      ];

      const answers = [await publish(first), await publish(second)];

      expect(answers.map(({ status }) => status)).toEqual([202, 202]);
      expect(publishes).toHaveBeenCalledTimes(1);
    });
  });

  it('does not start without the binding of its store', async () => {
    setWorkerBindings({});

    await expect(startIsolate()).rejects.toThrow(
      `events.store.type is '${type}', but the Worker has no binding "${type === 'cloudflare-d1' ? 'FRONTMCP_DB' : 'FRONTMCP_STORE'}"`,
    );
  });
});
