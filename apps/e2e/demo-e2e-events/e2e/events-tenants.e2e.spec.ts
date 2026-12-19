/**
 * E2E: with `auth.tenant`, an events subscription belongs to the tenant of the caller who made it. The same user (same
 * issuer and `sub`) signed in under another tenant gets a subscription of its own and cannot end the first one.
 */
import {
  expect,
  McpTestClient,
  MockOAuthServer,
  TestServer,
  TestTokenFactory,
  WebhookReceiver,
} from '@frontmcp/testing';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

interface RpcReply {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

describe('Events subscriptions with auth.tenant E2E', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let server: TestServer;
  let receiver: WebhookReceiver;
  const secret = generateStandardWebhookSecret();
  const clients: McpTestClient[] = [];
  let nextRequestId = 1;

  beforeAll(async () => {
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const probe = await mockOAuth.start();
    await mockOAuth.stop();
    tokenFactory = new TestTokenFactory({ issuer: probe.issuer, audience: probe.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: probe.port });
    const idp = await mockOAuth.start();

    receiver = new WebhookReceiver({ secrets: [secret] });
    await receiver.start();

    server = await TestServer.start({
      project: 'demo-e2e-events',
      command: 'npx tsx apps/e2e/demo-e2e-events/src/main.ts',
      env: { IDP_PROVIDER_URL: idp.baseUrl, IDP_EXPECTED_AUDIENCE: idp.issuer, EVENTS_E2E_TENANT_CLAIM: 'org_id' },
      startupTimeout: 30000,
    });
  }, 60000);

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.disconnect()));
  });

  afterAll(async () => {
    if (server) await server.stop();
    if (receiver) await receiver.stop();
    if (mockOAuth) await mockOAuth.stop();
  });

  async function connectAt(tenant: string): Promise<McpTestClient> {
    const token = await tokenFactory.createTestToken({ sub: 'nour', claims: { org_id: tenant } });
    const client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
    clients.push(client);
    return client;
  }

  async function rpc(client: McpTestClient, method: string, params: Record<string, unknown>): Promise<RpcReply> {
    return (await client.raw.request({
      jsonrpc: '2.0',
      id: `events-tenants-${nextRequestId++}`,
      method,
      params,
    })) as RpcReply;
  }

  const subscription = (status: string) => ({
    name: 'order.created',
    arguments: { status },
    delivery: { url: receiver.url, secret },
  });

  it('gives the same user in another tenant a subscription of its own', async () => {
    const acme = await connectAt('acme');
    const globex = await connectAt('globex');

    const mine = await rpc(acme, 'events/subscribe', subscription('tenant-own'));
    const theirs = await rpc(globex, 'events/subscribe', subscription('tenant-own'));

    expect(mine.error).toBeUndefined();
    expect(theirs.error).toBeUndefined();
    expect(mine.result?.['id']).toEqual(expect.any(String));
    expect(theirs.result?.['id']).toEqual(expect.any(String));
    expect(theirs.result?.['id']).not.toBe(mine.result?.['id']);
  });

  it('does not let the same user in another tenant end the subscription', async () => {
    const acme = await connectAt('acme');
    const globex = await connectAt('globex');
    const created = await rpc(acme, 'events/subscribe', subscription('tenant-end'));
    expect(created.error).toBeUndefined();
    const id = created.result?.['id'];
    expect(id).toEqual(expect.any(String));

    await rpc(globex, 'events/unsubscribe', {
      name: 'order.created',
      arguments: { status: 'tenant-end' },
      delivery: { url: receiver.url },
    });

    const audit = await acme.tools.call('subscription-audit', {});
    const { ended } = audit.json<{ ended: Array<{ id: string }> }>();
    expect(ended.map((end) => end.id)).not.toContain(id);
  });
});
