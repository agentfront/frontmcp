/**
 * E2E tests for the subscription `check()` is given (MCP Events, SEP-3415): in every delivery mode, and after a restart,
 * an event reads its upstream for the owner and the subscription the server names, on a server with `auth.tenant`.
 */
import * as os from 'node:os';
import * as path from 'node:path';

import {
  expect,
  McpTestClient,
  MockOAuthServer,
  TestServer,
  TestTokenFactory,
  WebhookReceiver,
} from '@frontmcp/testing';
import { base64urlEncode, generateStandardWebhookSecret, mkdtemp, randomBytes, rm } from '@frontmcp/utils';

import { PROTOCOL_20260728, readStream, type OpenStream, type RpcReply } from './conformance.helpers';

/** What `ticket.assigned` answers: the ticket, and the subscription its check() was given. */
interface AssignedTicket {
  ticketId: string;
  readFor: { id: string; name: string; mode: string; subscriber: Record<string, unknown> };
}

interface Caller {
  sub: string;
  token: string;
  client: McpTestClient;
}

const EVENT = 'ticket.assigned';

describe('The subscription check() is given E2E', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let issuer: string;
  let receiver: WebhookReceiver;
  let directory: string;
  let serverEnv: Record<string, string>;
  let server: TestServer;
  const secret = generateStandardWebhookSecret();
  const clients: McpTestClient[] = [];
  const streams: OpenStream[] = [];
  let nextRequestId = 1;

  beforeAll(async () => {
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const probe = await mockOAuth.start();
    await mockOAuth.stop();
    tokenFactory = new TestTokenFactory({ issuer: probe.issuer, audience: probe.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: probe.port });
    const idp = await mockOAuth.start();
    issuer = idp.issuer;

    receiver = new WebhookReceiver({ secrets: [secret] });
    await receiver.start();

    directory = await mkdtemp(path.join(os.tmpdir(), 'demo-e2e-events-check-'));
    serverEnv = {
      IDP_PROVIDER_URL: idp.baseUrl,
      IDP_EXPECTED_AUDIENCE: idp.issuer,
      EVENTS_E2E_TENANT_CLAIM: 'org_id',
      EVENTS_NEXT_POLL_MS: '200',
      EVENTS_SQLITE_PATH: path.join(directory, 'events.sqlite'),
      EVENTS_TICKETS_FILE: path.join(directory, 'tickets.json'),
      // A value made for this run: the store refuses to keep webhook secrets without one
      MCP_EVENTS_SECRET: base64urlEncode(randomBytes(32)),
    };
    server = await startServer();
  }, 60000);

  afterEach(async () => {
    await closeConnections();
  });

  afterAll(async () => {
    if (server) await server.stop();
    if (receiver) await receiver.stop();
    if (mockOAuth) await mockOAuth.stop();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  function startServer(): Promise<TestServer> {
    return TestServer.start({
      project: 'demo-e2e-events',
      command: 'npx tsx apps/e2e/demo-e2e-events/src/main.ts',
      env: serverEnv,
      startupTimeout: 30000,
      debug: false,
    });
  }

  async function closeConnections(): Promise<void> {
    await Promise.all(streams.splice(0).map((stream) => stream.close()));
    await Promise.all(clients.splice(0).map((client) => client.disconnect()));
  }

  async function connectWith(sub: string, token: string): Promise<Caller> {
    const client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
    clients.push(client);
    return { sub, token, client };
  }

  async function connectAs(sub: string, tenant = 'acme'): Promise<Caller> {
    const claims = { roles: ['member'], org_id: tenant };
    return connectWith(sub, await tokenFactory.createTestToken({ sub, claims }));
  }

  async function rpc({ client }: Caller, method: string, params: Record<string, unknown>) {
    const reply = (await client.raw.request({
      jsonrpc: '2.0',
      id: `check-${nextRequestId++}`,
      method,
      params: { name: EVENT, ...params },
    })) as RpcReply;
    if (!reply.result) throw new Error(`${method} failed: ${reply.error?.message}`);
    return reply.result;
  }

  async function subscribe(
    caller: Caller,
    queue: string,
    callback = '/hooks/mcp?key=in-the-callback',
  ): Promise<string> {
    const url = new URL(callback, receiver.url).toString();
    const result = await rpc(caller, 'events/subscribe', { arguments: { queue }, delivery: { url, secret } });
    return String(result['id']);
  }

  async function poll(caller: Caller, queue: string, cursor: unknown = null) {
    const result = await rpc(caller, 'events/poll', { arguments: { queue }, cursor });
    const events = result['events'] as Array<{ data: AssignedTicket }>;
    return { cursor: result['cursor'], tickets: events.map((occurrence) => occurrence.data) };
  }

  /** Opens `events/stream` and waits until it is confirmed. */
  async function openStream(caller: Caller, queue: string, cursor: unknown = null): Promise<OpenStream> {
    const controller = new AbortController();
    const response = await fetch(server.info.baseUrl, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${caller.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_20260728,
        'mcp-method': 'events/stream',
        'mcp-name': EVENT,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: nextRequestId++,
        method: 'events/stream',
        params: {
          name: EVENT,
          arguments: { queue },
          cursor,
          _meta: { 'io.modelcontextprotocol/protocolVersion': PROTOCOL_20260728 },
        },
      }),
    });
    const stream = readStream(response, controller);
    streams.push(stream);
    await stream.waitFor((message) => message.method === 'notifications/events/active');
    return stream;
  }

  /** The first `count` tickets `read` finds, and what else it finds in the poll interval after them. */
  async function ticketsOf(read: () => unknown[], count: number): Promise<AssignedTicket[]> {
    const deadline = Date.now() + 15_000;
    while (read().length < count) {
      if (Date.now() > deadline) throw new Error(`${read().length} of ${count} tickets arrived`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    return read() as AssignedTicket[];
  }

  function deliveredTo(subscriptionId: string, count: number): Promise<AssignedTicket[]> {
    const mine = () => receiver.deliveries().filter((delivery) => delivery.subscriptionId === subscriptionId);
    return ticketsOf(() => mine().map((delivery) => delivery.json?.['data']), count);
  }

  function streamedOn(stream: OpenStream, count: number): Promise<AssignedTicket[]> {
    const mine = () => stream.messages.filter((message) => message.method === 'notifications/events/event');
    return ticketsOf(() => mine().map((message) => message.params?.['data']), count);
  }

  function assign(caller: Caller, queue: string, ticketId: string, to: { assignee?: string; subscriptionId?: string }) {
    return caller.client.tools.call('update-ticket', { ticketId, queue, ...to });
  }

  function ticketIdsOf(tickets: AssignedTicket[]): string[] {
    return tickets.map((ticket) => ticket.ticketId);
  }

  /** The subscription check() is given for a caller: exactly these four fields. */
  function subscriptionOf({ sub }: Caller, mode: string, tenantId = 'acme') {
    return {
      id: expect.stringMatching(/^sub_[0-9a-f]{32}$/),
      name: EVENT,
      mode,
      subscriber: {
        sub,
        iss: issuer,
        tenantId,
        roles: ['member'],
        permissions: [],
        scopes: expect.any(Array),
        claims: expect.objectContaining({ sub, org_id: tenantId }),
      },
    };
  }

  it('reads for each owner by webhook, with the id events/subscribe answered', async () => {
    const [ada, bob] = [await connectAs('ada'), await connectAs('bob')];
    const adas = await subscribe(ada, 'webhook');
    const bobs = await subscribe(bob, 'webhook');

    await assign(ada, 'webhook', 'w-1', { assignee: 'ada' });
    await assign(ada, 'webhook', 'w-2', { assignee: 'bob' });
    const [toAda] = await deliveredTo(adas, 1);
    const toBob = await deliveredTo(bobs, 1);

    expect(ticketIdsOf(await deliveredTo(adas, 1))).toEqual(['w-1']);
    expect(ticketIdsOf(toBob)).toEqual(['w-2']);
    expect(toAda.readFor).toEqual({ ...subscriptionOf(ada, 'webhook'), id: adas });
    expect(toBob[0].readFor).toEqual({ ...subscriptionOf(bob, 'webhook'), id: bobs });
    expect(JSON.stringify(toAda)).not.toContain('in-the-callback');
    expect(JSON.stringify(toAda)).not.toContain(secret);
  });

  it('gives a test occurrence to one of two webhook subscriptions the same owner has with the same arguments', async () => {
    const ada = await connectAs('ada');
    const first = await subscribe(ada, 'test-occurrence', '/hooks/first');
    const second = await subscribe(ada, 'test-occurrence', '/hooks/second');

    await assign(ada, 'test-occurrence', 'only-second', { subscriptionId: second });
    await assign(ada, 'test-occurrence', 'both', { assignee: 'ada' });

    expect(ticketIdsOf(await deliveredTo(second, 2))).toEqual(['only-second', 'both']);
    expect(ticketIdsOf(await deliveredTo(first, 1))).toEqual(['both']);
  });

  it('reads for each caller by poll', async () => {
    const [ada, bob] = [await connectAs('ada'), await connectAs('bob')];
    const { cursor } = await poll(ada, 'poll');
    await assign(ada, 'poll', 'p-1', { assignee: 'ada' });
    await assign(ada, 'poll', 'p-2', { assignee: 'bob' });

    const adas = await poll(ada, 'poll', cursor);
    const bobs = await poll(bob, 'poll', cursor);

    expect(ticketIdsOf(adas.tickets)).toEqual(['p-1']);
    expect(ticketIdsOf(bobs.tickets)).toEqual(['p-2']);
    expect(adas.tickets[0].readFor).toEqual(subscriptionOf(ada, 'poll'));
    expect(bobs.tickets[0].readFor).toEqual(subscriptionOf(bob, 'poll'));
    expect(bobs.tickets[0].readFor.id).not.toBe(adas.tickets[0].readFor.id);
  });

  it('reads for each caller by push, when the stream opens and in its loop', async () => {
    const [ada, bob] = [await connectAs('ada'), await connectAs('bob')];
    const { cursor } = await poll(ada, 'push');
    await assign(ada, 'push', 's-1', { assignee: 'ada' });
    const adas = await openStream(ada, 'push', cursor);
    const bobs = await openStream(bob, 'push', cursor);
    await assign(ada, 'push', 's-2', { assignee: 'bob' });
    await assign(ada, 'push', 's-3', { assignee: 'ada' });

    const toAda = await streamedOn(adas, 2);
    const toBob = await streamedOn(bobs, 1);

    expect(ticketIdsOf(toAda)).toEqual(['s-1', 's-3']);
    expect(ticketIdsOf(toBob)).toEqual(['s-2']);
    expect(toAda[0].readFor).toEqual(subscriptionOf(ada, 'push'));
    expect(toAda[1].readFor).toEqual(toAda[0].readFor);
    expect(toBob[0].readFor).toEqual(subscriptionOf(bob, 'push'));
  });

  it('names the tenant of the owner, with one subscription for each tenant of the same user', async () => {
    const [acme, globex] = [await connectAs('nour'), await connectAs('nour', 'globex')];
    const atAcme = await subscribe(acme, 'tenants');
    const atGlobex = await subscribe(globex, 'tenants');

    await assign(acme, 'tenants', 'for-globex', { subscriptionId: atGlobex });
    await assign(acme, 'tenants', 'for-acme', { subscriptionId: atAcme });
    const toAcme = await deliveredTo(atAcme, 1);
    const toGlobex = await deliveredTo(atGlobex, 1);

    expect(ticketIdsOf(toAcme)).toEqual(['for-acme']);
    expect(ticketIdsOf(toGlobex)).toEqual(['for-globex']);
    expect(toAcme[0].readFor).toEqual({ ...subscriptionOf(acme, 'webhook'), id: atAcme });
    expect(toGlobex[0].readFor).toEqual({ ...subscriptionOf(globex, 'webhook', 'globex'), id: atGlobex });
  });

  it('names the same subscription after a restart, in every mode', async () => {
    const ada = await connectAs('ada');
    const { cursor } = await poll(ada, 'restart');
    const subscriptionId = await subscribe(ada, 'restart');
    const stream = await openStream(ada, 'restart');
    await assign(ada, 'restart', 'r-1', { assignee: 'ada' });
    const [deliveredBefore] = await deliveredTo(subscriptionId, 1);
    const [streamedBefore] = await streamedOn(stream, 1);
    const polledBefore = await poll(ada, 'restart', cursor);
    await closeConnections();
    await server.stop();

    server = await startServer();
    const again = await connectWith('ada', ada.token);
    await assign(again, 'restart', 'r-2', { assignee: 'ada' });
    const delivered = await deliveredTo(subscriptionId, 2);
    const streamed = await streamedOn(await openStream(again, 'restart', polledBefore.cursor), 1);
    const polled = await poll(again, 'restart', polledBefore.cursor);

    expect(ticketIdsOf(delivered)).toEqual(['r-1', 'r-2']);
    expect(delivered[1].readFor).toEqual(deliveredBefore.readFor);
    expect(streamed).toEqual([{ ticketId: 'r-2', readFor: streamedBefore.readFor }]);
    expect(polled.tickets).toEqual([{ ticketId: 'r-2', readFor: polledBefore.tickets[0].readFor }]);
  }, 120_000);
});
