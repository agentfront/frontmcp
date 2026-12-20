/**
 * E2E: a server that turns on `auth.tenant` over a SQLite store kept from before ends the webhook subscriptions stored
 * there, whose owner key has no tenant, the first time it would serve them: no event reaches them, they end as
 * `terminated`, and a caller who subscribes again gets a new subscription, never the stored one.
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

interface RpcReply {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

describe('Events subscriptions stored before auth.tenant E2E', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let receiver: WebhookReceiver;
  let directory: string;
  let serverEnv: Record<string, string>;
  let server: TestServer | undefined;
  const clients: McpTestClient[] = [];
  const secret = generateStandardWebhookSecret();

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

    directory = await mkdtemp(path.join(os.tmpdir(), 'demo-e2e-events-tenant-'));
    serverEnv = {
      IDP_PROVIDER_URL: idp.baseUrl,
      IDP_EXPECTED_AUDIENCE: idp.issuer,
      EVENTS_SQLITE_PATH: path.join(directory, 'events.sqlite'),
      // A value made for this run: the store refuses to keep webhook secrets without one
      MCP_EVENTS_SECRET: base64urlEncode(randomBytes(32)),
    };
  }, 60000);

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.disconnect()));
  });

  afterAll(async () => {
    if (server) await server.stop();
    if (receiver) await receiver.stop();
    if (mockOAuth) await mockOAuth.stop();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  function startServer(env: Record<string, string> = {}): Promise<TestServer> {
    return TestServer.start({
      project: 'demo-e2e-events',
      command: 'npx tsx apps/e2e/demo-e2e-events/src/main.ts',
      env: { ...serverEnv, ...env },
      startupTimeout: 30000,
    });
  }

  async function connect(to: TestServer, tenant?: string): Promise<McpTestClient> {
    const claims = tenant ? { org_id: tenant } : {};
    const token = await tokenFactory.createTestToken({ sub: 'nour', claims });
    const client = await McpTestClient.create({
      baseUrl: to.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
    clients.push(client);
    return client;
  }

  async function subscribe(client: McpTestClient, region: string): Promise<RpcReply> {
    return (await client.raw.request({
      jsonrpc: '2.0',
      id: `events-subscribe-${region}`,
      method: 'events/subscribe',
      params: { name: 'order.created', arguments: { region }, delivery: { url: receiver.url, secret } },
    })) as RpcReply;
  }

  const sentTo = (id: unknown) => receiver.deliveries().filter((delivery) => delivery.subscriptionId === id);

  /** The subscriptions the server ended since it started, as the subscription-audit tool heard them. */
  async function endedOf(client: McpTestClient): Promise<Array<{ id: string; reason: string }>> {
    const audit = await client.tools.call('subscription-audit', {});
    const { ended } = audit.json<{ ended: Array<{ id: string; reason: string }> }>();
    return ended.map(({ id, reason }) => ({ id, reason }));
  }

  async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error('timed out');
      await new Promise((settle) => setTimeout(settle, 100));
    }
  }

  it('ends what it stored before, sends it nothing more, and gives a new subscription to whoever subscribes again', async () => {
    server = await startServer();
    const before = await connect(server, 'acme');
    const stored = await subscribe(before, 'upgrade');
    const storedPlain = await subscribe(await connect(server), 'upgrade-plain');
    expect(stored.error).toBeUndefined();
    expect(storedPlain.error).toBeUndefined();
    await before.tools.call('place-order', { orderId: 'o-before', status: 'paid', total: 1 });
    await waitFor(() => sentTo(stored.result?.['id']).length >= 1 && sentTo(storedPlain.result?.['id']).length >= 1);
    expect(sentTo(stored.result?.['id'])).toHaveLength(1);
    expect(sentTo(storedPlain.result?.['id'])).toHaveLength(1);
    await Promise.all(clients.splice(0).map((client) => client.disconnect()));
    await server.stop();

    server = await startServer({ EVENTS_E2E_TENANT_CLAIM: 'org_id', EVENTS_E2E_TENANT_OPTIONAL: '1' });
    const acme = await connect(server, 'acme');

    // A caller without a tenant has the stored key, yet gets a new subscription rather than the stored one
    const plain = await subscribe(await connect(server), 'upgrade-plain');
    expect(plain.error).toBeUndefined();
    expect(plain.result?.['id']).toBe(storedPlain.result?.['id']);
    expect(plain.result?.['deliveryStatus']).toBeUndefined();
    expect(await endedOf(acme)).toContainEqual({ id: storedPlain.result?.['id'], reason: 'terminated' });

    await acme.tools.call('place-order', { orderId: 'o-after', status: 'paid', total: 2 });
    await waitFor(async () =>
      (await endedOf(acme)).some((end) => end.id === stored.result?.['id'] && end.reason === 'terminated'),
    );
    await new Promise((settle) => setTimeout(settle, 1000));
    expect(sentTo(stored.result?.['id'])).toHaveLength(1);

    const renewed = await subscribe(acme, 'upgrade');
    expect(renewed.error).toBeUndefined();
    expect(renewed.result?.['id']).toEqual(expect.any(String));
    expect(renewed.result?.['id']).not.toBe(stored.result?.['id']);
  }, 150_000);
});
