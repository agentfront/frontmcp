/**
 * E2E tests for the priority of an event's webhook deliveries: with a callback that answers slowly, the high-priority
 * deliveries a subscriber waits for start before its normal ones, also after a restart and in a slot kept for them.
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
import {
  base64urlEncode,
  bytesToHex,
  generateStandardWebhookSecret,
  hmacSha256,
  mkdtemp,
  randomBytes,
  rm,
} from '@frontmcp/utils';

import { startCallbackProxy, type CallbackProxy } from './callback-proxy.helpers';

interface RpcReply {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

const encoder = new TextEncoder();
const PUBLISH_SECRET = bytesToHex(randomBytes(32));
const BACKOFF_MS = 2_000;

/** A callback that takes each delivery and answers it only when told to, or fails it at once. */
class SlowCallback {
  /** The orders whose deliveries arrived, in the order they came. */
  readonly arrived: string[] = [];
  failing = false;
  private readonly held: Array<() => void> = [];
  private proxy: CallbackProxy | undefined;

  /** Listen in front of `receiverUrl`, which answers the verification challenges. */
  async start(receiverUrl: string): Promise<string> {
    this.proxy = await startCallbackProxy(receiverUrl, async (_request, body, response) => {
      const orderId = /"orderId":"([^"]{1,64})"/.exec(body)?.[1];
      if (orderId === undefined) return false;
      this.arrived.push(orderId);
      if (!this.failing) await new Promise<void>((release) => this.held.push(release));
      response.writeHead(this.failing ? 503 : 200).end();
      return true;
    });
    return this.proxy.url;
  }

  /** Resolve once `count` deliveries arrived. */
  async waitFor(count: number, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.arrived.length < count) {
      if (Date.now() > deadline) throw new Error(`${this.arrived.length} of ${count} deliveries arrived`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /** Answer the oldest delivery held, then each that arrives next, until `count` arrived in all. */
  async answerUntil(count: number): Promise<void> {
    while (this.arrived.length < count) {
      const arrivedBefore = this.arrived.length;
      this.held.shift()?.();
      await this.waitFor(arrivedBefore + 1);
    }
  }

  /** Answer whatever is held and stop listening. */
  async stop(): Promise<void> {
    for (const release of this.held.splice(0)) release();
    await this.proxy?.close();
  }
}

describe('Events priority E2E', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let oauthEnv: Record<string, string>;
  let receiver: WebhookReceiver;
  let callback: SlowCallback;
  let callbackUrl: string;
  let server: TestServer | undefined;
  let directory: string | undefined;
  const clients: McpTestClient[] = [];
  const secret = generateStandardWebhookSecret();
  let nextRequestId = 1;

  beforeAll(async () => {
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const oauthInfo = await mockOAuth.start();
    await mockOAuth.stop();

    tokenFactory = new TestTokenFactory({ issuer: oauthInfo.issuer, audience: oauthInfo.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: oauthInfo.port });
    const finalOauthInfo = await mockOAuth.start();
    oauthEnv = { IDP_PROVIDER_URL: finalOauthInfo.baseUrl, IDP_EXPECTED_AUDIENCE: finalOauthInfo.issuer };

    receiver = new WebhookReceiver({ secrets: [secret] });
    await receiver.start();
  }, 60000);

  beforeEach(async () => {
    callback = new SlowCallback();
    callbackUrl = await callback.start(receiver.url);
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.disconnect()));
    await callback.stop();
    if (server) await server.stop();
    server = undefined;
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  afterAll(async () => {
    if (receiver) await receiver.stop();
    if (mockOAuth) await mockOAuth.stop();
  });

  function startServer(env: Record<string, string>): Promise<TestServer> {
    return TestServer.start({
      project: 'demo-e2e-events',
      command: 'npx tsx apps/e2e/demo-e2e-events/src/main.ts',
      env: { ...oauthEnv, ...env },
      startupTimeout: 30000,
      debug: false,
    });
  }

  /**
   * A client of `ada`, subscribed to the orders, once for each of `orderFilters`, and to the approvals, which one
   * owner's slots are shared by.
   */
  async function subscribedClient(
    to: TestServer,
    orderFilters: Array<{ status?: string }> = [{}],
  ): Promise<McpTestClient> {
    const token = await tokenFactory.createTestToken({ sub: 'ada', claims: { roles: [] } });
    const client = await McpTestClient.create({
      baseUrl: to.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
    clients.push(client);
    const toOrders = orderFilters.map((filter) => ({ name: 'order.created', arguments: filter }));
    for (const subscription of [...toOrders, { name: 'approval.needed' }]) {
      const reply = (await client.raw.request({
        jsonrpc: '2.0',
        id: `events-${nextRequestId++}`,
        method: 'events/subscribe',
        params: { ...subscription, delivery: { url: callbackUrl, secret } },
      })) as RpcReply;
      if (reply.error) throw new Error(`events/subscribe failed: ${reply.error.message}`);
    }
    return client;
  }

  /** Publish over the server's HTTP endpoint, with a signed request. */
  async function publishOverHttp(to: TestServer, publication: Record<string, unknown>): Promise<Response> {
    const body = JSON.stringify(publication);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const digest = bytesToHex(hmacSha256(encoder.encode(PUBLISH_SECRET), encoder.encode(`${timestamp}.${body}`)));
    return fetch(`${to.info.baseUrl}/events/publish`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-frontmcp-timestamp': timestamp,
        'x-frontmcp-signature': `v1=${digest}`,
      },
      body,
    });
  }

  it("delivers a high-priority event, and one publish with priority: 'high', before the orders that wait", async () => {
    server = await startServer({ EVENTS_SLOTS_PER_SUBSCRIBER: '1', EVENTS_PUBLISH_SECRET: PUBLISH_SECRET });
    const client = await subscribedClient(server);

    await client.tools.call('place-order', { orderId: 'o-1' });
    await callback.waitFor(1);
    await client.tools.call('place-order', { orderId: 'o-2' });
    await client.tools.call('place-order', { orderId: 'o-3' });
    await client.tools.call('request-approval', { orderId: 'a-1' });
    await client.tools.call('place-order', { orderId: 'o-urgent', priority: 'high' });
    const overHttp = await publishOverHttp(server, { name: 'approval.needed', data: { orderId: 'a-http' } });
    const withPriority = await publishOverHttp(server, {
      name: 'order.created',
      data: { orderId: 'o-http', status: 'paid', total: 1 },
      priority: 'high',
    });
    await callback.answerUntil(6);

    expect(overHttp.status).toBe(202);
    expect(withPriority.status).toBe(400);
    expect(callback.arrived).toEqual(['o-1', 'a-1', 'o-urgent', 'a-http', 'o-2', 'o-3']);
  }, 60_000);

  it('delivers a high-priority event while slow orders hold every other slot, with a slot reserved for it', async () => {
    server = await startServer({ EVENTS_SLOTS_PER_SUBSCRIBER: '2', EVENTS_RESERVED_FOR_HIGH_PRIORITY: '1' });
    const client = await subscribedClient(server);

    await client.tools.call('place-order', { orderId: 'o-1' });
    await client.tools.call('place-order', { orderId: 'o-2' });
    await callback.waitFor(1);
    await client.tools.call('request-approval', { orderId: 'a-1' });
    await callback.waitFor(2);

    expect(callback.arrived).toEqual(['o-1', 'a-1']);
  }, 60_000);

  it('delivers the high-priority events a restart left pending first', async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'demo-e2e-events-priority-'));
    const env = {
      EVENTS_SLOTS_PER_SUBSCRIBER: '1',
      EVENTS_SQLITE_PATH: path.join(directory, 'events.sqlite'),
      EVENTS_BACKOFF_MS: String(BACKOFF_MS),
      // A value made for this run: the store refuses to keep webhook secrets without one
      MCP_EVENTS_SECRET: base64urlEncode(randomBytes(32)),
    };
    const orders = ['o-1', 'o-2', 'o-3', 'o-4', 'o-5', 'o-6', 'o-7', 'o-8'];
    const approvals = ['a-1', 'a-2', 'a-3', 'a-4'];
    const pending = orders.length + approvals.length;
    // The server goes on retrying while it stops, for some seconds when a connection holds it up, and 20 failures in a
    // row suspend a subscription. With four deliveries each, none gets there before a fifth attempt, 15 s after the first
    const halves = [{ status: 'paid' }, { status: 'shipped' }];

    server = await startServer(env);
    const before = await subscribedClient(server, halves);
    callback.failing = true;
    await Promise.all(
      orders.map((orderId, index) => before.tools.call('place-order', { orderId, ...halves[index % 2] })),
    );
    await Promise.all(approvals.map((orderId) => before.tools.call('request-approval', { orderId })));
    await callback.waitFor(pending);
    await before.disconnect();
    clients.splice(0);
    await server.stop();
    const attemptsOf = (orderId: string) => callback.arrived.filter((arrived) => arrived === orderId).length;
    const mostAttempts = Math.max(...[...orders, ...approvals].map(attemptsOf));
    callback.failing = false;
    callback.arrived.length = 0;
    // The longest wait before a next attempt, so the restarted server finds every delivery due
    await new Promise((resolve) => setTimeout(resolve, BACKOFF_MS * 2 ** (mostAttempts - 1)));

    server = await startServer(env);
    await callback.waitFor(1, 30_000);
    await callback.answerUntil(pending);

    expect([...callback.arrived.slice(0, approvals.length)].sort()).toEqual(approvals);
    expect([...callback.arrived.slice(approvals.length)].sort()).toEqual(orders);
  }, 120_000);
});
