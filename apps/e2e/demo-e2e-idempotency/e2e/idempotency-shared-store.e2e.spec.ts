/**
 * E2E: an idempotent result is replayed by another server instance that shares the store (#1638). Two servers open
 * one SQLite file through `idempotency.store`; the same signed-in user sends the same key to each.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

interface Charge {
  chargeId: string;
  server: string;
}

describe('Idempotency across server instances E2E', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let servers: TestServer[] = [];
  let storeDir: string;

  beforeAll(async () => {
    storeDir = mkdtempSync(join(tmpdir(), 'frontmcp-idempotency-'));
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const probe = await mockOAuth.start();
    await mockOAuth.stop();
    tokenFactory = new TestTokenFactory({ issuer: probe.issuer, audience: probe.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: probe.port });
    const oauth = await mockOAuth.start();

    servers = await Promise.all(
      ['server-a', 'server-b'].map((name) =>
        TestServer.start({
          command: 'npx tsx apps/e2e/demo-e2e-idempotency/src/main.ts',
          project: 'demo-e2e-idempotency',
          env: {
            SERVER_NAME: name,
            IDP_PROVIDER_URL: oauth.baseUrl,
            IDP_EXPECTED_AUDIENCE: oauth.issuer,
            IDEMPOTENCY_SQLITE: join(storeDir, 'idempotency.sqlite'),
          },
          startupTimeout: 60_000,
        }),
      ),
    );
  }, 120_000);

  afterAll(async () => {
    await Promise.all(servers.map((server) => server.stop()));
    await mockOAuth?.stop();
    rmSync(storeDir, { recursive: true, force: true });
  });

  async function clientFor(server: TestServer, sub: string, org?: string): Promise<McpTestClient> {
    const token = await tokenFactory.createTestToken({ sub, claims: { sub, ...(org ? { org } : {}) } });
    return McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
  }

  it('replays on server B the result server A stored for the same user and key', async () => {
    const onA = await clientFor(servers[0], 'alice');
    const onB = await clientFor(servers[1], 'alice');
    try {
      const first = await onA.tools.call('charge_card', { amount: 25, currency: 'USD' }, { idempotencyKey: 'cart-9' });
      const repeat = await onB.tools.call('charge_card', { amount: 25, currency: 'USD' }, { idempotencyKey: 'cart-9' });

      expect(first.json<Charge>().server).toBe('server-a');
      expect(repeat.json<Charge>()).toEqual(first.json<Charge>());
      expect(repeat.raw._meta).toMatchObject({ 'frontmcp/idempotency': { replayed: true } });
      expect((await onB.tools.call('charge_count', {})).json<{ count: number }>().count).toBe(0);
    } finally {
      await onA.disconnect();
      await onB.disconnect();
    }
  });

  it("runs another user's call with the same key", async () => {
    const alice = await clientFor(servers[0], 'alice');
    const bob = await clientFor(servers[1], 'bob');
    try {
      const mine = await alice.tools.call('charge_card', { amount: 3, currency: 'USD' }, { idempotencyKey: 'cart-10' });
      const theirs = await bob.tools.call('charge_card', { amount: 3, currency: 'USD' }, { idempotencyKey: 'cart-10' });

      expect(theirs.json<Charge>().chargeId).not.toBe(mine.json<Charge>().chargeId);
      expect(theirs.json<Charge>().server).toBe('server-b');
    } finally {
      await alice.disconnect();
      await bob.disconnect();
    }
  });

  it('runs the call again for the same subject in another tenant, and replays it in the same tenant', async () => {
    const acme = await clientFor(servers[0], 'carol', 'acme');
    const acmeAgain = await clientFor(servers[1], 'carol', 'acme');
    const globex = await clientFor(servers[1], 'carol', 'globex');
    try {
      const args = { amount: 7, currency: 'USD' };
      const first = await acme.tools.call('charge_card', args, { idempotencyKey: 'cart-11' });
      const sameTenant = await acmeAgain.tools.call('charge_card', args, { idempotencyKey: 'cart-11' });
      const otherTenant = await globex.tools.call('charge_card', args, { idempotencyKey: 'cart-11' });

      expect(sameTenant.json<Charge>().chargeId).toBe(first.json<Charge>().chargeId);
      expect(sameTenant.raw._meta).toMatchObject({ 'frontmcp/idempotency': { replayed: true } });
      expect(otherTenant.json<Charge>().chargeId).not.toBe(first.json<Charge>().chargeId);
      expect(otherTenant.raw._meta?.['frontmcp/idempotency']).toBeUndefined();
    } finally {
      await acme.disconnect();
      await acmeAgain.disconnect();
      await globex.disconnect();
    }
  });
});
