/**
 * E2E: a server that dies while it runs an idempotent call (#1942). Servers share one SQLite `idempotency.store`. The
 * server running the call is killed with SIGKILL and its lease row dropped, as its lease ends once nobody renews it.
 * Another server takes the call over: it goes on from the output execute() returned, or answers
 * IDEMPOTENCY_OUTCOME_UNKNOWN when execute() had not returned. The card is never charged twice.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

interface Charge {
  chargeId: string;
  server: string;
  receipt: boolean;
}

describe('Idempotency when the server running a call dies E2E', () => {
  let mockOAuth: MockOAuthServer;
  let oauth: { baseUrl: string; issuer: string };
  let tokenFactory: TestTokenFactory;
  let storeDir: string;
  let storeFile: string;
  const servers = new Map<string, TestServer>();

  beforeAll(async () => {
    storeDir = mkdtempSync(join(tmpdir(), 'frontmcp-idempotency-loss-'));
    storeFile = join(storeDir, 'idempotency.sqlite');
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const probe = await mockOAuth.start();
    await mockOAuth.stop();
    tokenFactory = new TestTokenFactory({ issuer: probe.issuer, audience: probe.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: probe.port });
    oauth = await mockOAuth.start();
  }, 60_000);

  afterAll(async () => {
    await Promise.all([...servers.values()].map((server) => server.stop()));
    await mockOAuth?.stop();
    rmSync(storeDir, { recursive: true, force: true });
  });

  async function startServer(name: string, stopAt?: 'execute' | 'after-execute'): Promise<TestServer> {
    const server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-idempotency/src/main.ts',
      project: 'demo-e2e-idempotency',
      env: {
        SERVER_NAME: name,
        IDP_PROVIDER_URL: oauth.baseUrl,
        IDP_EXPECTED_AUDIENCE: oauth.issuer,
        IDEMPOTENCY_SQLITE: storeFile,
        ...(stopAt && { STOP_AT: stopAt }),
      },
      startupTimeout: 60_000,
    });
    servers.set(name, server);
    return server;
  }

  async function clientFor(server: TestServer, sub: string): Promise<McpTestClient> {
    const token = await tokenFactory.createTestToken({ sub, claims: { sub } });
    return McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
  }

  /** The running records in the store, as JSON. */
  function runningRecords(): Array<{ state: string; checkpoint?: unknown }> {
    // The store opens on the first call that needs it
    if (!existsSync(storeFile)) return [];
    const db = new Database(storeFile, { readonly: true, fileMustExist: true });
    try {
      const rows = db.prepare("SELECT value FROM kv WHERE key NOT LIKE '%:lease'").all() as Array<{ value: string }>;
      return rows.map((row) => JSON.parse(row.value)).filter((record) => record.state === 'running');
    } finally {
      db.close();
    }
  }

  async function waitFor(check: () => boolean): Promise<void> {
    const deadline = Date.now() + 20_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error('timed out waiting for the store');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Kill the server as a crash would, then drop the lease rows nobody renews any more. */
  async function kill(server: TestServer): Promise<void> {
    const pid = server.info.pid;
    if (pid === undefined) throw new Error('the server pid is unknown');
    process.kill(pid, 'SIGKILL');
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
    const db = new Database(storeFile);
    try {
      db.prepare("DELETE FROM kv WHERE key LIKE '%:lease'").run();
    } finally {
      db.close();
    }
  }

  async function chargesOn(client: McpTestClient): Promise<number> {
    return (await client.tools.call('charge_count', {})).json<{ count: number }>().count;
  }

  it('goes on from the output execute() returned on another server, once, and keeps the answer', async () => {
    const [dying, b, c] = await Promise.all([
      startServer('server-a', 'after-execute'),
      startServer('server-b'),
      startServer('server-c'),
    ]);
    // One at a time: a token factory makes its signing key on first use
    const onDying = await clientFor(dying, 'erin');
    const onB = await clientFor(b, 'erin');
    const onC = await clientFor(c, 'erin');
    const args = { amount: 21 };
    const lost = onDying.tools.call('charge_then_stop', args, { idempotencyKey: 'loss-1' }).catch(() => undefined);
    try {
      // execute() returned: the running record keeps its output as a checkpoint
      await waitFor(() => runningRecords().some((record) => record.checkpoint !== undefined));
      await kill(dying);
      await lost;

      // Two servers take the call over at once: one goes on from the checkpoint, the other finds it held
      const [onBAnswer, onCAnswer] = await Promise.all([
        onB.tools.call('charge_then_stop', args, { idempotencyKey: 'loss-1' }),
        onC.tools.call('charge_then_stop', args, { idempotencyKey: 'loss-1' }),
      ]);
      const answers = [onBAnswer, onCAnswer];
      const resumed = answers.filter((answer) => !answer.raw.isError && !answer.raw._meta?.['frontmcp/idempotency']);
      expect(resumed).toHaveLength(1);
      for (const answer of answers.filter((other) => other !== resumed[0])) {
        if (answer.raw.isError) expect(answer.raw._meta).toMatchObject({ code: 'IDEMPOTENCY_KEY_IN_PROGRESS' });
        else expect(answer.json<Charge>()).toEqual(resumed[0].json<Charge>());
      }
      const charge = resumed[0].json<Charge>();
      expect(charge).toMatchObject({ server: 'server-a', receipt: true });

      const repeat = await onB.tools.call('charge_then_stop', args, { idempotencyKey: 'loss-1' });
      expect(repeat.json<Charge>()).toEqual(charge);
      expect(repeat.raw._meta).toMatchObject({ 'frontmcp/idempotency': { replayed: true } });
      expect(await chargesOn(onB)).toBe(0);
      expect(await chargesOn(onC)).toBe(0);
    } finally {
      await onDying.disconnect().catch(() => undefined);
      await onB.disconnect();
      await onC.disconnect();
    }
  });

  it('answers IDEMPOTENCY_OUTCOME_UNKNOWN when the server died before execute() returned, and never charges', async () => {
    const dying = await startServer('server-d', 'execute');
    const onDying = await clientFor(dying, 'frank');
    const onB = await clientFor(servers.get('server-b') as TestServer, 'frank');
    const args = { amount: 22 };
    const running = runningRecords().length;
    const lost = onDying.tools.call('charge_then_stop', args, { idempotencyKey: 'loss-2' }).catch(() => undefined);
    try {
      await waitFor(() => runningRecords().length > running);
      await kill(dying);
      await lost;

      const taken = await onB.tools.call('charge_then_stop', args, { idempotencyKey: 'loss-2' });
      const repeat = await onB.tools.call('charge_then_stop', args, { idempotencyKey: 'loss-2' });

      expect(taken.raw).toMatchObject({ isError: true, _meta: { code: 'IDEMPOTENCY_OUTCOME_UNKNOWN' } });
      expect(repeat.raw).toMatchObject({ isError: true, _meta: { code: 'IDEMPOTENCY_OUTCOME_UNKNOWN' } });
      expect(await chargesOn(onB)).toBe(0);
    } finally {
      await onDying.disconnect().catch(() => undefined);
      await onB.disconnect();
    }
  });
});
