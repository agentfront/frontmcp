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

/** A remote server of another make: it announces changes of its event types, and gives an event no cursor. */
class ForeignRemote {
  readonly types: Array<{ name: string; inputSchema: Record<string, unknown> }> = [
    { name: 'order.created', inputSchema: {} },
  ];
  /** Every request but `server/discover`, as it came. */
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  refusesListen = false;
  private readonly open = new Map<string, http.ServerResponse>();
  private readonly server = http.createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const { id, method, params } = JSON.parse(text);
    if (method !== 'server/discover') this.requests.push({ method, params });
    const answer = (status: number, body: object) =>
      response
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
    if (method === 'subscriptions/listen' && this.refusesListen) {
      return answer(404, { error: { code: -32601, message: 'Method not found' } });
    }
    if (method === 'subscriptions/listen' || method === 'events/stream') {
      this.open.set(method, response.writeHead(200, { 'content-type': 'text/event-stream' }));
      if (method === 'events/stream')
        return this.send(method, 'notifications/events/active', { cursor: params.cursor });
      return this.send(method, 'notifications/subscriptions/acknowledged', { notifications: params.notifications });
    }
    const events = this.types.map((type) => ({ ...type, delivery: ['push'], payloadSchema: {} }));
    const capabilities = { extensions: { 'io.modelcontextprotocol/events': { listChanged: true } } };
    const result = method === 'events/list' ? { events } : { supportedVersions: ['2026-07-28'], capabilities };
    return answer(200, { result });
  });

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as net.AddressInfo).port}/`;
  }

  of(method: string): Array<Record<string, unknown>> {
    return this.requests.filter((request) => request.method === method).map(({ params }) => params);
  }

  /** Send a notification on the open answer of `request`. */
  send(request: string, method: string, params: Record<string, unknown> = {}): void {
    this.open.get(request)?.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method, params })}\n\n`);
  }

  /** Break the connection that answers `request`. */
  cut(request: string): void {
    this.open.get(request)?.destroy();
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
      const second = await client.subscribe('conformance.routed', { region: 'hook' });
      const delivery = { mode: 'webhook', url: receiver.url };
      const direct = await conformance.connect('ada');
      const key = { name: 'conformance.routed', arguments: { region: 'hook' }, delivery };
      await conformance.rpc(direct, 'events/unsubscribe', key);

      expect(subscription.mode).toBe('webhook');
      expect(receiver.deliveries()).toHaveLength(1);
      // The subscription is gone already, which the server answers with NotFound
      await expect(second.cancel()).resolves.toBeUndefined();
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

  describe('with a server of another make', () => {
    let remote: ForeignRemote;
    let address: string;

    beforeEach(async () => {
      remote = new ForeignRemote();
      address = await remote.start();
    });

    afterEach(async () => {
      await Promise.all(opened.splice(0).map((client) => client.close()));
      await remote.stop();
    });

    const LISTEN = 'subscriptions/listen';

    /** A client, and the names of the event types it was told of. */
    async function toldClient() {
      const told: string[][] = [];
      const onListChanged: EventsClientOptions['onListChanged'] = (types) => told.push(types.map(({ name }) => name));
      return { client: await clientOf('ada', { onListChanged }, address), told };
    }

    it('is told of new event types, also of those that came while the connection was broken', async () => {
      const { client, told } = await toldClient();
      await client.list();
      await waitUntil(() => remote.of('events/list').length === 2);

      remote.types.push({ name: 'order.shipped', inputSchema: {} });
      remote.send(LISTEN, 'notifications/events/list_changed');
      await waitUntil(() => told.length === 1);
      remote.types.push({ name: 'order.returned', inputSchema: {} });
      remote.cut(LISTEN);
      await waitUntil(() => told.length === 2);

      expect(told).toEqual([
        ['order.created', 'order.shipped'],
        ['order.created', 'order.shipped', 'order.returned'],
      ]);
      expect(remote.of(LISTEN)[0]['notifications']).toEqual({ eventsListChanged: true });
    });

    it('asks once to be told of changes where the server refuses it', async () => {
      remote.refusesListen = true;
      const { client, told } = await toldClient();

      await client.list();
      await delay(600);

      expect([remote.of(LISTEN).length, remote.of('events/list').length, told]).toEqual([1, 1, []]);
    });

    it('listens to nothing after close()', async () => {
      const { client } = await toldClient();

      const listing = client.list();
      await client.close();
      await listing;
      await delay(300);

      expect(remote.of(LISTEN)).toEqual([]);
      await expect(client.subscribe('order.created')).rejects.toMatchObject({ code: 'EVENTS_CLIENT_CLOSED' });
    });

    it('goes on from its cursor after an event that came without one', async () => {
      const client = await clientOf('ada', {}, address);
      const subscription = await client.subscribe('order.created', {}, { cursor: '10' });
      const seqs = collect(subscription);

      const occurrence = {
        eventId: 'e1',
        name: 'order.created',
        timestamp: new Date().toISOString(),
        data: { seq: 11 },
      };
      remote.send('events/stream', 'notifications/events/event', occurrence);
      await waitUntil(() => seqs.length === 1);
      remote.cut('events/stream');
      await waitUntil(() => remote.of('events/stream').length === 2);

      expect(remote.of('events/stream').map(({ cursor }) => cursor)).toEqual(['10', '10']);
    });

    it('does not subscribe to an event whose x-mcp-header marks are invalid', async () => {
      const region = { type: 'array', items: { type: 'string', 'x-mcp-header': 'Region' } };
      remote.types.push({ name: 'order.marked', inputSchema: { type: 'object', properties: { region } } });
      const client = await clientOf('ada', {}, address);

      const refusal = await client.subscribe('order.marked', { region: ['eu'] }).catch((error: unknown) => error);

      expect(refusal).toMatchObject({ code: 'EVENT_DEFINITION_INVALID' });
      expect(remote.of('events/stream')).toEqual([]);
    });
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
