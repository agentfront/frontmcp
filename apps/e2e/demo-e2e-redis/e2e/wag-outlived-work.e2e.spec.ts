/**
 * E2E: work a WAG principal leaves behind stops with its Workload Identity Provider entry. Two instances share the
 * registry and the job runs on Redis: the entry changes on one, and the agent's subscriptions, streams, job and workflow
 * runs (a detached one too) and runtime-registered job run on the other. Needs Docker for the testcontainers Redis, and
 * is skipped with SKIP_REDIS_TESTS=1.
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

const PROTOCOL = '2026-07-28';

interface StreamMessage {
  method?: string;
  params?: Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

/** An open `events/stream` request: its messages, heartbeats left out, as they arrive. */
interface OpenStream {
  next(): Promise<StreamMessage | undefined>;
  close(): Promise<void>;
}

async function openStream(server: TestServer | undefined, token: string, name: string): Promise<OpenStream> {
  const controller = new AbortController();
  const response = await fetch(String(server?.info.baseUrl), {
    method: 'POST',
    signal: controller.signal,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL,
      'mcp-method': 'events/stream',
      'mcp-name': name,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'stream-1',
      method: 'events/stream',
      params: { name, _meta: { 'io.modelcontextprotocol/protocolVersion': PROTOCOL } },
    }),
  });
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  const pending: StreamMessage[] = [];
  let text = '';
  return {
    async next() {
      while (reader) {
        const message = pending.shift();
        if (message && message.method !== 'notifications/events/heartbeat') return message;
        if (message) continue;
        const { value, done } = await reader.read();
        if (done) return undefined;
        text += decoder.decode(value, { stream: true });
        const frames = text.split('\n\n');
        text = frames.pop() ?? '';
        for (const frame of frames) {
          const data = frame.split('\n').find((line) => line.startsWith('data: '));
          if (data) pending.push(JSON.parse(data.slice('data: '.length)) as StreamMessage);
        }
      }
      return undefined;
    },
    async close() {
      controller.abort();
      await reader?.cancel().catch(() => undefined);
    },
  };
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

  // Each test starts with the entry active: a test before it may have disabled it; the last one removes it for good
  beforeEach(async () => {
    const current = (await registry(first, rootToken, { op: 'get', id: 'platform' })).result;
    if (current && current['status'] !== 'active') {
      await registry(first, rootToken, { op: 'approve', id: 'platform' });
      await afterStaleness();
    }
    receiver.clear();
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

  async function subscribeAgent(): Promise<string | undefined> {
    const agent = await McpTestClient.create({
      baseUrl: String(second?.info.baseUrl),
      transport: 'streamable-http',
      auth: { token: await agentToken() },
    }).buildAndConnect();
    try {
      const reply = (await agent.raw.request({
        jsonrpc: '2.0',
        id: 'subscribe-retry',
        method: 'events/subscribe',
        params: { name: 'report.ready', arguments: {}, delivery: { url: receiver.url, secret } },
      })) as { result?: { id?: string }; error?: { message: string } };
      expect(reply.error).toBeUndefined();
      return reply.result?.id;
    } finally {
      await agent.disconnect();
    }
  }

  it('does not send the retry of a queued delivery once the entry is disabled, and ends the subscription', async () => {
    const subscriptionId = await subscribeAgent();
    receiver.failNext(1);

    expect((await callTool(second, rootToken, 'publish-report', { reportId: 'r-retry' })).json()).toMatchObject({
      matched: 1,
    });
    const [failed] = await receiver.waitForDeliveries(1);
    expect(failed.answeredStatus).toBe(500);
    expect(failed.json).toMatchObject({ name: 'report.ready', data: { reportId: 'r-retry' } });

    await registry(first, rootToken, { op: 'disable', id: 'platform' });
    // The retry comes 3 to 6 s after the failed attempt; it finds the entry disabled and ends the subscription
    await sleep(8_000);
    const reports = receiver.deliveries().filter((delivery) => delivery.json?.['name'] === 'report.ready');
    expect(reports.map((delivery) => delivery.subscriptionId)).toEqual([subscriptionId]);

    // Ended, not skipped: nothing was published while the entry was disabled, and it gets nothing once approved
    await registry(first, rootToken, { op: 'approve', id: 'platform' });
    await afterStaleness();
    expect((await callTool(second, rootToken, 'publish-report', { reportId: 'r-after' })).json()).toMatchObject({
      matched: 0,
    });
  }, 30_000);

  it('stops a stream at its next event once the entry is disabled on the other instance', async () => {
    const stream = await openStream(second, await agentToken(), 'report.ready');
    try {
      expect((await stream.next())?.method).toBe('notifications/events/active');
      await callTool(second, rootToken, 'publish-report', { reportId: 's-1' });
      expect(await stream.next()).toMatchObject({
        method: 'notifications/events/event',
        params: { name: 'report.ready', data: { reportId: 's-1' } },
      });

      await registry(first, rootToken, { op: 'disable', id: 'platform' });
      await afterStaleness();
      await callTool(second, rootToken, 'publish-report', { reportId: 's-2' });

      expect(await stream.next()).toMatchObject({
        method: 'notifications/events/terminated',
        params: { error: { message: 'Forbidden', data: { reason: 'entry_disabled' } } },
      });
      // The final answer of the request closes the stream
      expect(await stream.next()).toMatchObject({ id: 'stream-1', result: expect.any(Object) });
      expect(await stream.next()).toBeUndefined();
    } finally {
      await stream.close();
    }
  });

  it('ends a workflow run whose step is refused once the entry is disabled, though the step has continueOnError', async () => {
    const started = (
      await callTool(second, await agentToken(), 'execute_workflow', { name: 'nightly-pipeline', background: true })
    ).json() as { runId: string; state: string };
    expect(started.state).toBe('pending');

    // The first step takes 3 s; the second starts after the instance read the disable
    await registry(first, rootToken, { op: 'disable', id: 'platform' });
    await sleep(5_000);

    const status = (await callTool(second, rootToken, 'get_workflow_status', { runId: started.runId })).json() as {
      state: string;
      stepResults?: Record<string, { state: string; error?: { name?: string } }>;
    };
    expect(status.state).toBe('failed');
    expect(status.stepResults?.['collect']?.state).toBe('completed');
    expect(status.stepResults?.['summary']).toMatchObject({
      state: 'failed',
      error: { name: 'WorkloadEntryDisabledError' },
    });
  });

  it('does not run the next attempt of a detached agent job once its entry is disabled', async () => {
    const started = (
      await callTool(second, await agentToken(), 'execute_job', { name: 'nightly-report-detached' })
    ).json() as { runId: string; state: string };
    expect(started.state).toBe('pending');

    const readStatus = async () =>
      (await callTool(second, rootToken, 'get_job_status', { runId: started.runId })).json() as {
        state: string;
        attempt: number;
        logs: string[];
        error?: { name?: string; message?: string };
      };
    // The runner boots in a process of its own, then fails its first attempt and waits 5 s to retry
    let status = await readStatus();
    for (let deadline = Date.now() + 30_000; status.state !== 'retrying' && Date.now() < deadline;) {
      await sleep(250);
      status = await readStatus();
    }
    expect(status).toMatchObject({ state: 'retrying', attempt: 1 });

    await registry(first, rootToken, { op: 'disable', id: 'platform' });
    for (let deadline = Date.now() + 15_000; status.state === 'retrying' && Date.now() < deadline;) {
      await sleep(250);
      status = await readStatus();
    }

    expect(status).toMatchObject({
      state: 'failed',
      attempt: 2,
      error: { name: 'WorkloadEntryDisabledError', message: expect.stringContaining('entry_disabled') },
    });
    expect(status.logs).toHaveLength(1);
    expect(status.logs[0]).toContain('attempt 1');
  }, 60_000);

  it('refuses a run of a job an agent registered once its entry is disabled, whoever starts it', async () => {
    const registered = await callTool(second, await agentToken(), 'register_job', {
      name: 'agent-script',
      script: 'return { done: true };',
    });
    expect(registered.json()).toMatchObject({ success: true, jobId: 'agent-script' });
    const whileLive = await callTool(second, rootToken, 'execute_job', { name: 'agent-script', background: true });
    expect(whileLive.json()).toMatchObject({ state: 'pending' });

    await registry(first, rootToken, { op: 'disable', id: 'platform' });
    await afterStaleness();

    const refused = await callTool(second, rootToken, 'execute_job', { name: 'agent-script', background: true });
    expect(refused).toBeError('WORKLOAD_ENTRY_DISABLED');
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
