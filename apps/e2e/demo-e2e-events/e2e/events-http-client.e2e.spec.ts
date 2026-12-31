/**
 * E2E of the events client over HTTP, as an application uses it for a remote server: `EventsClient` with
 * `httpEventsTransport()` against a server in another process, through a proxy that breaks and freezes connections.
 */
import * as http from 'node:http';
import * as net from 'node:net';

import {
  EventsClient,
  EventsNotSupportedError,
  httpEventsTransport,
  McpStatelessClient,
  type EventsClientOptions,
  type EventSubscription,
} from '@frontmcp/sdk';
import { expect, WebhookReceiver, type McpTestClient } from '@frontmcp/testing';

import { ConformanceServer, delay, PROTOCOL_20260728, waitUntil } from './conformance.helpers';

/** A TCP proxy in front of the server. */
class BreakableProxy {
  /** How many `events/stream` requests went through. */
  streams = 0;
  private readonly sockets = new Set<net.Socket>();
  private readonly server: net.Server;

  constructor(targetPort: number) {
    this.server = net.createServer((client) => {
      const upstream = net.connect(targetPort, '127.0.0.1');
      for (const socket of [client, upstream]) {
        this.sockets.add(socket);
        socket.on('error', () => undefined);
        socket.on('close', () => {
          this.sockets.delete(socket);
          client.destroy();
          upstream.destroy();
        });
      }
      client.on('data', (chunk) => {
        if (chunk.includes('"method":"events/stream"')) this.streams += 1;
        // The server answers for its own address only
        const text = chunk.toString('latin1').replace(/^host: .*$/im, `Host: 127.0.0.1:${targetPort}`);
        upstream.write(text, 'latin1');
      });
      upstream.on('data', (chunk) => client.write(chunk));
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as net.AddressInfo).port}/`;
  }

  /** Break every connection. */
  cut(): void {
    for (const socket of this.sockets) socket.destroy();
  }

  /** Let no more bytes of the open connections through, and leave them open. */
  freeze(): void {
    for (const socket of this.sockets) socket.pause();
  }

  async stop(): Promise<void> {
    this.cut();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

/** A remote server that announces changes of its event types, which a FrontMCP server does not. */
class ChangingRemote {
  readonly types = ['order.created'];
  /** The filter of each `subscriptions/listen` that is or was open. */
  readonly listened: unknown[] = [];
  private listener?: http.ServerResponse;
  private readonly server = http.createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const { id, method, params } = JSON.parse(text);
    if (method === 'subscriptions/listen') {
      this.listened.push(params.notifications);
      this.listener = response.writeHead(200, { 'content-type': 'text/event-stream' });
      return this.send('notifications/subscriptions/acknowledged', { notifications: params.notifications });
    }
    const events = this.types.map((name) => ({ name, delivery: ['poll'], inputSchema: {}, payloadSchema: {} }));
    const capabilities = { extensions: { 'io.modelcontextprotocol/events': { listChanged: true } } };
    const result = method === 'events/list' ? { events } : { supportedVersions: ['2026-07-28'], capabilities };
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as net.AddressInfo).port}/`;
  }

  send(method: string, params: Record<string, unknown> = {}): void {
    this.listener?.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method, params })}\n\n`);
  }

  /** Break the connection the client listens on. */
  cut(): void {
    this.listener?.destroy();
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

describe('The events client over HTTP', () => {
  let conformance: ConformanceServer;
  let operator: McpTestClient;
  let proxy: BreakableProxy;
  let url: string;
  const opened: EventsClient[] = [];

  beforeAll(async () => {
    conformance = await ConformanceServer.start();
  }, 60000);

  beforeEach(async () => {
    operator = await conformance.connect('operator');
    await conformance.control(operator, 'conformance_upstream', { action: 'reset' });
    proxy = new BreakableProxy(Number(new URL(conformance.baseUrl).port));
    url = await proxy.start();
  });

  afterEach(async () => {
    await Promise.all(opened.splice(0).map((client) => client.close()));
    await proxy.stop();
    await conformance.closeAll();
  });

  afterAll(async () => {
    if (conformance) await conformance.stop();
  });

  async function clientOf(sub: string, options: EventsClientOptions = {}, at = url): Promise<EventsClient> {
    const headers = { Authorization: `Bearer ${await conformance.token(sub)}` };
    const mcp = new McpStatelessClient({ url: at, headers, requestTimeoutMs: 2_000 });
    const client = new EventsClient(httpEventsTransport(mcp), { pollFloorMs: 50, ...options });
    opened.push(client);
    return client;
  }

  /** What a subscription yields, as it comes. */
  function collect(subscription: EventSubscription): unknown[] {
    const seqs: unknown[] = [];
    void (async () => {
      for await (const { data } of subscription) seqs.push(data['seq']);
    })();
    return seqs;
  }

  const append = (count: number) => conformance.control(operator, 'conformance_upstream', { action: 'append', count });

  it.each(['push', 'poll'] as const)('subscribes by %s to an event with an argument in a header', async (delivery) => {
    const client = await clientOf('ada');
    const region = `region-${delivery}`;

    const subscription = await client.subscribe('conformance.routed', { region }, { delivery });
    const seqs = collect(subscription);
    await conformance.control(operator, 'conformance_emit', { event: 'conformance.routed', topic: 'elsewhere' });
    await conformance.control(operator, 'conformance_emit', { event: 'conformance.routed', topic: region });
    await waitUntil(() => seqs.length > 0);

    expect(subscription.mode).toBe(delivery);
    expect(seqs).toHaveLength(1);
  });

  it('subscribes by webhook, refreshes and unsubscribes with the argument in a header', async () => {
    const receiver = new WebhookReceiver();
    await receiver.start();
    try {
      const webhook = { url: receiver.url, receiver: receiver.eventReceiver };
      const client = await clientOf('ada', { webhook });

      const subscription = await client.subscribe('conformance.routed', { region: 'hook' });
      const seqs = collect(subscription);
      await conformance.control(operator, 'conformance_emit', { event: 'conformance.routed', topic: 'hook' });
      await waitUntil(() => seqs.length === 1);
      await subscription.cancel();
      await conformance.control(operator, 'conformance_emit', { event: 'conformance.routed', topic: 'hook' });
      await delay(300);

      expect(subscription.mode).toBe('webhook');
      expect(receiver.deliveries()).toHaveLength(1);
    } finally {
      await receiver.stop();
    }
  });

  it('gives the test client of protocol 2026-07-28 the same headers', async () => {
    const client = await conformance.connect('ada', { path: PROTOCOL_20260728 });

    const subscription = await client.events.subscribe('conformance.routed', { region: 'tested' });
    const seqs = collect(subscription);
    await conformance.control(operator, 'conformance_emit', { event: 'conformance.routed', topic: 'tested' });
    await waitUntil(() => seqs.length === 1);

    expect(subscription.mode).toBe('push');
  });

  it('gets every event once over connections that break', async () => {
    const client = await clientOf('ada');
    const seqs = collect(await client.subscribe('conformance.replayed', {}, { cursor: '0' }));

    for (let round = 1; round <= 4; round++) {
      await append(5);
      if (round < 4) proxy.cut();
      await delay(150);
    }
    await waitUntil(() => seqs.length >= 20, 15_000);

    expect(seqs).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
    expect(proxy.streams).toBeGreaterThan(1);
  });

  it('gives up a frozen connection after three heartbeats, and goes on with a new one', async () => {
    const client = await clientOf('ada');
    const seqs = collect(await client.subscribe('conformance.replayed', {}, { cursor: '0' }));
    await append(1);
    await waitUntil(() => seqs.length === 1);

    const frozenAt = Date.now();
    proxy.freeze();
    await append(1);
    await waitUntil(() => seqs.length === 2, 10_000);

    // The server grants 400 ms; without the grant a stream is dead after 60 seconds
    expect(Date.now() - frozenAt).toBeGreaterThanOrEqual(700);
    expect(proxy.streams).toBe(2);
  });

  it('holds a quiet stream past the deadline of its requests', async () => {
    const client = await clientOf('ada');
    const seqs = collect(await client.subscribe('conformance.replayed', {}, { cursor: '0' }));

    await delay(2_500);
    await append(1);
    await waitUntil(() => seqs.length === 1);

    expect(proxy.streams).toBe(1);
  });

  it('is told of new event types, also of those that came while the connection was broken', async () => {
    const remote = new ChangingRemote();
    const told: string[][] = [];
    try {
      const onListChanged: EventsClientOptions['onListChanged'] = (types) => told.push(types.map(({ name }) => name));
      const client = await clientOf('ada', { onListChanged }, await remote.start());
      await client.list();
      await waitUntil(() => remote.listened.length === 1);

      remote.types.push('order.shipped');
      remote.send('notifications/events/list_changed');
      await waitUntil(() => told.length === 1);
      remote.types.push('order.returned');
      remote.cut();
      await waitUntil(() => told.length === 2);

      expect(told).toEqual([
        ['order.created', 'order.shipped'],
        ['order.created', 'order.shipped', 'order.returned'],
      ]);
      expect(remote.listened[0]).toEqual({ eventsListChanged: true });
      await client.close();
    } finally {
      await remote.stop();
    }
  });

  it('sends no events request to a server without the extension', async () => {
    const plain = await ConformanceServer.start({ EVENTS_ENABLED: 'false' });
    try {
      const headers = { Authorization: `Bearer ${await plain.token('ada')}` };
      const mcp = new McpStatelessClient({ url: plain.baseUrl, headers });

      await expect(new EventsClient(httpEventsTransport(mcp)).list()).rejects.toBeInstanceOf(EventsNotSupportedError);
    } finally {
      await plain.stop();
    }
  });
});
