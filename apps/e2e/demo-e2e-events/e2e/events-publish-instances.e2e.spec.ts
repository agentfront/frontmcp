/**
 * E2E: two processes of one server on one `events.store`. A signed publish request publishes once in both of them
 * together, whether they get it one after the other or at the same moment, so a subscribed receiver gets one delivery;
 * requests signed apart each publish.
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
import { bytesToHex, generateStandardWebhookSecret, hmacSha256, mkdtemp, randomBytes, rm } from '@frontmcp/utils';

const encoder = new TextEncoder();
const PUBLISH_SECRET = bytesToHex(randomBytes(32));

interface SignedRequest {
  method: 'POST';
  headers: Record<string, string>;
  body: string;
}

/** A request that publishes `order.created` for `orderId`, signed now. */
function signedRequest(orderId: string): SignedRequest {
  const body = JSON.stringify({ name: 'order.created', data: { orderId, status: 'paid', total: 1 } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const digest = hmacSha256(encoder.encode(PUBLISH_SECRET), encoder.encode(`${timestamp}.${body}`));
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-frontmcp-timestamp': timestamp,
      'x-frontmcp-signature': `v1=${bytesToHex(digest)}`,
    },
    body,
  };
}

describe('Events publish endpoint of a server with two instances', () => {
  const webhookSecret = generateStandardWebhookSecret();
  const servers: TestServer[] = [];
  let directory: string;
  let mockOAuth: MockOAuthServer;
  let receiver: WebhookReceiver;
  let client: McpTestClient;

  beforeAll(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'events-publish-instances-'));
    receiver = new WebhookReceiver({ secrets: [webhookSecret] });
    await receiver.start();

    let tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const { issuer, port } = await mockOAuth.start();
    await mockOAuth.stop();
    tokenFactory = new TestTokenFactory({ issuer, audience: issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port });
    const oauth = await mockOAuth.start();

    // Both processes read the subscriptions of the store with one secret
    const eventsSecret = bytesToHex(randomBytes(32));
    for (let index = 0; index < 2; index++) {
      servers.push(
        await TestServer.start({
          command: 'npx tsx apps/e2e/demo-e2e-events/src/main.ts',
          project: 'demo-e2e-events',
          env: {
            IDP_PROVIDER_URL: oauth.baseUrl,
            IDP_EXPECTED_AUDIENCE: oauth.issuer,
            EVENTS_PUBLISH_SECRET: PUBLISH_SECRET,
            EVENTS_SQLITE_PATH: path.join(directory, 'events.sqlite'),
            MCP_EVENTS_SECRET: eventsSecret,
          },
          startupTimeout: 60_000,
        }),
      );
    }

    const token = await tokenFactory.createTestToken({ sub: 'ada', claims: { roles: [] } });
    client = await McpTestClient.create({
      baseUrl: servers[0].info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
    const reply = await client.raw.request({
      jsonrpc: '2.0',
      id: 'subscribe',
      method: 'events/subscribe',
      params: {
        name: 'order.created',
        arguments: { region: 'instances' },
        delivery: { url: receiver.url, secret: webhookSecret },
      },
    });
    if (reply.error) throw new Error(`events/subscribe failed: ${reply.error.message}`);
  }, 150_000);

  beforeEach(() => receiver.clear());

  afterAll(async () => {
    await client?.disconnect();
    for (const server of servers) await server.stop();
    await receiver?.stop();
    await mockOAuth?.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const send = (index: number, request: SignedRequest) =>
    fetch(`${servers[index].info.baseUrl}/events/publish`, request);

  /** The orders the receiver got, once `count` are there and no more came for a while. */
  async function deliveredOrders(count: number): Promise<string[]> {
    await receiver.waitForDeliveries(count);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return receiver
      .deliveries()
      .map(({ json }) => (json as { data: { orderId: string } }).data.orderId)
      .sort();
  }

  it('publishes a request once that the second instance gets after the first', async () => {
    const request = signedRequest('o-1');

    expect((await send(0, request)).status).toBe(202);
    const refused = await send(1, request);

    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ error: 'Unauthorized' });
    expect(await deliveredOrders(1)).toEqual(['o-1']);
  });

  it('publishes a request once that both instances get at the same moment', async () => {
    const orderIds = Array.from({ length: 10 }, (_, index) => `at-once-${index}`);

    for (const orderId of orderIds) {
      const request = signedRequest(orderId);
      const responses = await Promise.all([send(0, request), send(1, request), send(0, request), send(1, request)]);
      expect(responses.map(({ status }) => status).sort()).toEqual([202, 401, 401, 401]);
    }

    expect(await deliveredOrders(orderIds.length)).toEqual(orderIds);
  });

  it('publishes on each instance the requests signed apart', async () => {
    expect((await send(0, signedRequest('apart-0'))).status).toBe(202);
    expect((await send(1, signedRequest('apart-1'))).status).toBe(202);

    expect(await deliveredOrders(2)).toEqual(['apart-0', 'apart-1']);
  });
});
