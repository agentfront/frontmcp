/**
 * E2E: work a WAG principal leaves behind stops with its Workload Identity Provider entry. Two instances share the
 * registry on Redis: the entry changes on one, and the agent's subscription and job run on the other. Needs Docker
 * for the testcontainers Redis, and is skipped with SKIP_REDIS_TESTS=1.
 */
import { expect, McpTestClient, TestServer, WebhookReceiver } from '@frontmcp/testing';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

import {
  shouldSkipDistributedTests,
  startRedisContainer,
  type RedisContainerInfo,
} from '../../../../libs/testing/src/containers/redis-container';
import {
  afterStaleness,
  callTool,
  grant,
  JWT_SECRET,
  personToken,
  platformKey,
  PUBLIC_URL,
  redeemAt,
  registry,
  WIP,
  type PlatformKey,
} from './wag-registry.fixture';

const describeWithRedis = shouldSkipDistributedTests() ? describe.skip : describe;

function startWorkServer(redisUrl: string): Promise<TestServer> {
  return TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-redis/src/main.wag-work.ts',
    project: 'demo-e2e-redis',
    env: { FRONTMCP_PUBLIC_URL: PUBLIC_URL, JWT_SECRET, REDIS_URL: redisUrl },
    startupTimeout: 60000,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describeWithRedis('Work of a WAG entry that is disabled or removed', () => {
  let redis: RedisContainerInfo | undefined;
  let first: TestServer | undefined;
  let second: TestServer | undefined;
  let receiver: WebhookReceiver;
  let key: PlatformKey;
  let rootToken: string;
  const secret = generateStandardWebhookSecret();

  beforeAll(async () => {
    key = await platformKey();
    receiver = new WebhookReceiver({ secrets: [secret] });
    await receiver.start();
    redis = await startRedisContainer();
    first = await startWorkServer(redis.url);
    second = await startWorkServer(redis.url);
    rootToken = await personToken('root', { roles: ['registry-admin'] });
    const added = await registry(first, rootToken, {
      op: 'add',
      entry: { id: 'platform', issuer: WIP, jwks: { keys: [key.jwk] }, scopes: ['chat.read'], tenant: 'acme' },
    });
    expect(added.result).toMatchObject({ entry: { id: 'platform', status: 'active' } });
  }, 180000);

  afterAll(async () => {
    await first?.stop();
    await second?.stop();
    await redis?.stop();
    await receiver?.stop();
  });

  async function agentToken(): Promise<string> {
    const redeemed = await redeemAt(second, await grant(key, { scope: 'chat.read' }));
    expect(redeemed.status).toBe(200);
    return String(redeemed.body['access_token']);
  }

  it('refuses the next event delivery of an agent subscription within maxStalenessSeconds of a disable', async () => {
    const agent = await McpTestClient.create({
      baseUrl: String(second?.info.baseUrl),
      transport: 'streamable-http',
      auth: { token: await agentToken() },
    }).buildAndConnect();
    try {
      const reply = (await agent.raw.request({
        jsonrpc: '2.0',
        id: 'subscribe-1',
        method: 'events/subscribe',
        params: { name: 'report.ready', arguments: {}, delivery: { url: receiver.url, secret } },
      })) as { result?: { id?: string }; error?: { message: string } };
      expect(reply.error).toBeUndefined();
      const subscriptionId = reply.result?.id;

      expect((await callTool(second, rootToken, 'publish-report', { reportId: 'r-1' })).json()).toMatchObject({
        matched: 1,
      });
      const [delivered] = await receiver.waitForDeliveries(1);
      expect(delivered.json).toMatchObject({ name: 'report.ready', data: { reportId: 'r-1' } });

      expect((await registry(first, rootToken, { op: 'disable', id: 'platform' })).result).toMatchObject({
        status: 'disabled',
      });
      await afterStaleness();

      expect((await callTool(second, rootToken, 'publish-report', { reportId: 'r-2' })).json()).toMatchObject({
        matched: 0,
      });
      // The subscription was ended, not skipped: it gets nothing once the entry is approved again
      expect((await registry(first, rootToken, { op: 'approve', id: 'platform' })).result).toMatchObject({
        status: 'active',
      });
      await afterStaleness();
      expect((await callTool(second, rootToken, 'publish-report', { reportId: 'r-3' })).json()).toMatchObject({
        matched: 0,
      });
      await sleep(500);
      const reports = receiver.deliveries().filter((delivery) => delivery.json['name'] === 'report.ready');
      expect(reports.map((delivery) => delivery.subscriptionId)).toEqual([subscriptionId]);
    } finally {
      await agent.disconnect();
    }
  });

  it('does not start the next run of an agent job once its entry is removed', async () => {
    const started = (
      await callTool(second, await agentToken(), 'execute_job', {
        name: 'nightly-report',
        background: true,
      })
    ).json() as { runId: string; state: string };
    expect(started.state).toBe('pending');

    const deadline = Date.now() + 10_000;
    let attempts: number[] = [];
    while (attempts.length === 0 && Date.now() < deadline) {
      await sleep(100);
      attempts = ((await callTool(second, rootToken, 'report-attempts')).json() as { attempts: number[] }).attempts;
    }
    expect(attempts).toEqual([1]);

    await registry(first, rootToken, { op: 'remove', id: 'platform' });
    // The retry starts 4 s after the first attempt failed, after the instance read the removal
    await sleep(5_000);

    expect(((await callTool(second, rootToken, 'report-attempts')).json() as { attempts: number[] }).attempts).toEqual([
      1,
    ]);
    const status = (await callTool(second, rootToken, 'get_job_status', { runId: started.runId })).json();
    expect(status).toMatchObject({
      state: 'failed',
      attempt: 2,
      error: { name: 'WorkloadEntryDisabledError', message: expect.stringContaining('entry_disabled') },
    });
  });
});
