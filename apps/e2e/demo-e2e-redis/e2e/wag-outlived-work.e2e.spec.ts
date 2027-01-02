/**
 * E2E: work a WAG principal leaves behind stops with its Workload Identity Provider entry. Two instances share the
 * registry and the job runs on Redis: the entry changes on one, and the agent's subscriptions, streams, job and workflow
 * runs (a detached one too) and runtime-registered workflow run on the other. Needs Docker for the testcontainers Redis, and
 * is skipped with SKIP_REDIS_TESTS=1.
 */
import Redis from 'ioredis';

import { wagRegistryIssuerKey } from '@frontmcp/auth';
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

async function openStream(
  server: TestServer | undefined,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  cursor?: string,
): Promise<OpenStream> {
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
      params: {
        name,
        arguments: args,
        ...(cursor !== undefined && { cursor }),
        _meta: { 'io.modelcontextprotocol/protocolVersion': PROTOCOL },
      },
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
  let redisClient: Redis | undefined;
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
    redisClient = new Redis(redis.url);
    first = await startWorkServer(redis.url);
    second = await startWorkServer(redis.url);
    // A token names the server it is for, and this server has a name of its own
    rootToken = await personToken('root', { roles: ['registry-admin'], frontmcp_server: 'Demo E2E WAG Work' });
    const added = await registry(first, rootToken, {
      op: 'add',
      entry: { id: 'platform', issuer: WIP, jwks: { keys: [key.jwk] }, scopes: ['chat.read'], tenant: 'acme' },
    });
    expect(added.result).toMatchObject({ entry: { id: 'platform', status: 'active' } });
  }, 180000);

  afterAll(async () => {
    redisClient?.disconnect();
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

  async function subscribeAgent(
    name = 'report.ready',
    args: Record<string, unknown> = {},
  ): Promise<string | undefined> {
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
        params: { name, arguments: args, delivery: { url: receiver.url, secret } },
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

  it('keeps a queued delivery past the retry window while the registry cannot be read, and sends it once it can', async () => {
    const subscriptionId = await subscribeAgent();
    receiver.failNext(1);
    expect((await callTool(second, rootToken, 'publish-report', { reportId: 'r-held' })).json()).toMatchObject({
      matched: 1,
    });
    const [failed] = await receiver.waitForDeliveries(1);
    expect(failed.answeredStatus).toBe(500);

    // The retry 3 to 6 s later cannot check the owner and waits 30 s; the next look is past the 10 s window
    const restore = await breakRegistryRecord();
    try {
      await sleep(40_000);
      expect(receiver.deliveries()).toHaveLength(1);
    } finally {
      await restore();
    }

    const held = await receiver.waitForDeliveries(2, 40_000);
    expect(held[1]).toMatchObject({ subscriptionId, answeredStatus: 200 });
    expect(held[1].json).toMatchObject({ name: 'report.ready', data: { reportId: 'r-held' } });
  }, 120_000);

  it("does not send a delivery held while the registry could not be read once the event's authorize() refuses", async () => {
    const subscriptionId = await subscribeAgent('review.posted');
    receiver.failNext(1);
    expect((await callTool(second, rootToken, 'post-review', { reviewId: 'v-held' })).json()).toMatchObject({
      matched: 1,
    });
    const [failed] = await receiver.waitForDeliveries(1);
    expect(failed.answeredStatus).toBe(500);

    // The owner's access is revoked while the delivery waits for its owner to be checked
    const restore = await breakRegistryRecord();
    try {
      await sleep(40_000);
      await callTool(second, rootToken, 'hold-next-review-check', { afterMs: 1, refuses: true });
    } finally {
      await restore();
    }

    const terminations = () => receiver.requests.filter((request) => request.kind === 'terminated');
    for (let deadline = Date.now() + 40_000; Date.now() < deadline; await sleep(200)) {
      if (terminations().length > 0) break;
    }
    expect(terminations()).toHaveLength(1);
    expect(terminations()[0]).toMatchObject({
      subscriptionId,
      json: { error: { data: { reason: 'Access revoked' } } },
    });
    await sleep(500);
    expect(receiver.deliveries()).toHaveLength(1);
  }, 120_000);

  /** Fail a `review.posted` delivery, hold it while the registry cannot be read, then hold its next check. */
  async function holdReviewDelivery(reviewId: string, refuses: boolean): Promise<string | undefined> {
    const subscriptionId = await subscribeAgent('review.posted');
    receiver.failNext(1);
    await callTool(second, rootToken, 'post-review', { reviewId });
    const [failed] = await receiver.waitForDeliveries(1);
    expect(failed.answeredStatus).toBe(500);

    // The retry 3 to 6 s later cannot check the owner and waits; its next attempt holds its check 5 s
    const restore = await breakRegistryRecord();
    const checksBefore = Number((await callTool(second, rootToken, 'review-checks', {})).json()['started']);
    try {
      await sleep(8_000);
      await callTool(second, rootToken, 'hold-next-review-check', { afterMs: 5_000, refuses });
    } finally {
      await restore();
    }
    for (let deadline = Date.now() + 40_000; Date.now() < deadline; await sleep(200)) {
      const checks = Number((await callTool(second, rootToken, 'review-checks', {})).json()['started']);
      if (checks > checksBefore) return subscriptionId;
    }
    throw new Error('the held delivery was not checked again');
  }

  it('keeps a held delivery whose refused check a refresh of the subscription replaced, and sends it then', async () => {
    const subscriptionId = await holdReviewDelivery('v-refreshed', true);
    expect(await subscribeAgent('review.posted')).toBe(subscriptionId);

    const deliveries = await receiver.waitForDeliveries(2, 45_000);
    expect(deliveries[1]).toMatchObject({ subscriptionId, answeredStatus: 200 });
    expect(deliveries[1].json).toMatchObject({ name: 'review.posted', data: { reviewId: 'v-refreshed' } });
    expect(receiver.requests.filter((request) => request.kind === 'terminated')).toHaveLength(0);
  }, 120_000);

  it('does not send a held delivery whose subscription is removed while it is checked', async () => {
    await holdReviewDelivery('v-removed', false);
    const agent = await McpTestClient.create({
      baseUrl: String(second?.info.baseUrl),
      transport: 'streamable-http',
      auth: { token: await agentToken() },
    }).buildAndConnect();
    try {
      await agent.raw.request({
        jsonrpc: '2.0',
        id: 'unsubscribe-held',
        method: 'events/unsubscribe',
        params: { name: 'review.posted', arguments: {}, delivery: { url: receiver.url } },
      });
    } finally {
      await agent.disconnect();
    }

    await sleep(8_000);
    expect(receiver.deliveries()).toHaveLength(1);
  }, 120_000);

  it('does not send a held delivery on a refresh stored while its check granted, until the refresh is checked', async () => {
    const subscriptionId = await holdReviewDelivery('v-revised', false);
    expect(await subscribeAgent('review.posted')).toBe(subscriptionId);
    await callTool(second, rootToken, 'hold-next-review-check', { afterMs: 1, refuses: true });

    const terminations = () => receiver.requests.filter((request) => request.kind === 'terminated');
    for (let deadline = Date.now() + 45_000; Date.now() < deadline; await sleep(200)) {
      if (terminations().length > 0) break;
    }
    expect(terminations()).toHaveLength(1);
    expect(terminations()[0]).toMatchObject({
      subscriptionId,
      json: { error: { data: { reason: 'Access revoked' } } },
    });
    expect(receiver.deliveries()).toHaveLength(1);
  }, 120_000);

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

  it('runs a workflow an agent registered for that agent only, also once its entry is disabled', async () => {
    const agent = await agentToken();
    const registered = await callTool(second, agent, 'register_workflow', {
      name: 'agent-pipeline',
      steps: [{ id: 'collect', jobName: 'collect-step' }],
    });
    expect(registered.json()).toMatchObject({ success: true, workflowId: 'agent-pipeline' });
    const run = (token: string) =>
      callTool(second, token, 'execute_workflow', { name: 'agent-pipeline', background: true });
    const own = await run(agent);
    expect(own.json()).toMatchObject({ state: 'pending' });
    const whileLive = await run(rootToken);
    expect(whileLive).toBeError('JOB_NOT_AUTHORIZED');

    await registry(first, rootToken, { op: 'disable', id: 'platform' });
    await afterStaleness();

    const refused = await run(rootToken);
    expect(refused).toBeError('JOB_NOT_AUTHORIZED');
  });

  /** The cursors `ledger.changed`'s check() was asked from for subscriptions tagged `tag`, on both instances. */
  async function ledgerChecks(tag: string): Promise<Array<string | null>> {
    const answers = await Promise.all(
      [first, second].map(
        async (server) =>
          (await callTool(server, rootToken, 'ledger-checks')).json() as {
            checks: Array<{ tag: string; cursor: string | null }>;
          },
      ),
    );
    return answers.flatMap((answer) => answer.checks.filter((check) => check.tag === tag).map((check) => check.cursor));
  }

  /** Waits until check() of a `flood` tag rests, as it does while enough waits for the reader; how many events it gave. */
  async function eventsQueuedUnread(tag: string): Promise<number> {
    let checks = await ledgerChecks(tag);
    for (let deadline = Date.now() + 20_000; Date.now() < deadline;) {
      // Longer than the second between two checks of a stream that reads on
      await sleep(2_500);
      const before = checks.length;
      checks = await ledgerChecks(tag);
      if (checks.includes('1') && checks.length === before) break;
    }
    expect(checks).toContain('1');
    expect(checks).not.toContain('9');
    return checks.filter((cursor) => cursor !== null).length * 20;
  }

  /** Break the seal of the platform entry's registry record, so no instance can read it; answers how to put it back. */
  async function breakRegistryRecord(): Promise<() => Promise<void>> {
    const [redisKey] = (await redisClient?.keys(`*${wagRegistryIssuerKey(WIP)}`)) ?? [];
    if (redisKey === undefined) throw new Error(`no registry record for ${WIP}`);
    const sealed = String(await redisClient?.get(redisKey));
    const { body, mac } = JSON.parse(sealed) as { body: string; mac: string };
    await redisClient?.set(redisKey, JSON.stringify({ body, mac: 'A'.repeat(mac.length) }));
    return async () => {
      await redisClient?.set(redisKey, sealed);
      await afterStaleness();
    };
  }

  it('reads no upstream for a webhook subscription whose entry is disabled while it is set up', async () => {
    const agent = await McpTestClient.create({
      baseUrl: String(second?.info.baseUrl),
      transport: 'streamable-http',
      auth: { token: await agentToken() },
    }).buildAndConnect();
    try {
      // onSubscribe of a slow- tag takes 3 s: the entry is disabled meanwhile, before the first read
      const subscribing = agent.raw.request({
        jsonrpc: '2.0',
        id: 'subscribe-slow',
        method: 'events/subscribe',
        params: { name: 'ledger.changed', arguments: { tag: 'slow-begin' }, delivery: { url: receiver.url, secret } },
      }) as Promise<{ result?: { id?: string }; error?: { message: string } }>;
      await sleep(500);
      await registry(first, rootToken, { op: 'disable', id: 'platform' });
      expect((await subscribing).error).toBeUndefined();

      await sleep(2_000);
      expect(await ledgerChecks('slow-begin')).toEqual([]);
    } finally {
      await agent.disconnect();
    }
  });

  it('keeps a subscription its owner refreshed while a check that refused it ran, and sends it no termination', async () => {
    const subscriptionId = await subscribeAgent('review.posted');
    // The next publish checks the subscriber again: its check takes 3 s, then refuses the snapshot it read
    await sleep(2_500);
    await callTool(second, rootToken, 'hold-next-review-check', { afterMs: 3_000, refuses: true });
    const publishing = callTool(second, rootToken, 'post-review', { reviewId: 'v-refused' });
    await sleep(1_000);
    expect(await subscribeAgent('review.posted')).toBe(subscriptionId);
    expect((await publishing).json()).toMatchObject({ matched: 0 });

    expect((await callTool(second, rootToken, 'post-review', { reviewId: 'v-kept' })).json()).toMatchObject({
      matched: 1,
    });
    const [delivered] = await receiver.waitForDeliveries(1);
    expect(delivered).toMatchObject({ subscriptionId });
    expect(delivered.json).toMatchObject({ name: 'review.posted', data: { reviewId: 'v-kept' } });
    await sleep(500);
    expect(receiver.deliveries().filter((delivery) => delivery.json?.['type'] === 'terminated')).toEqual([]);
  }, 30_000);

  it('does not give the first position of a refused subscription to the one its owner created in its place', async () => {
    const agent = await McpTestClient.create({
      baseUrl: String(second?.info.baseUrl),
      transport: 'streamable-http',
      auth: { token: await agentToken() },
    }).buildAndConnect();
    try {
      // onSubscribe takes 3 s and the entry is disabled meanwhile: the first read is refused, and the end takes 8 s
      const subscribing = agent.raw.request({
        jsonrpc: '2.0',
        id: 'subscribe-refused',
        method: 'events/subscribe',
        params: {
          name: 'ledger.changed',
          arguments: { tag: 'slow-successor' },
          cursor: '50',
          delivery: { url: receiver.url, secret },
        },
      }) as Promise<{ result?: { id?: string }; error?: { message: string } }>;
      await sleep(500);
      await registry(first, rootToken, { op: 'disable', id: 'platform' });
      await sleep(3_500);
      await registry(first, rootToken, { op: 'approve', id: 'platform' });
      await afterStaleness();

      // The owner subscribes again from now while the refused subscription is still ending
      const successorId = await subscribeAgent('ledger.changed', { tag: 'slow-successor' });
      const refused = await subscribing;
      expect(refused.error).toBeUndefined();
      expect(refused.result?.id).toBe(successorId);

      await sleep(3_000);
      const cursors = await ledgerChecks('slow-successor');
      expect(cursors.slice(0, 2)).toEqual([null, '0']);
      expect(cursors).not.toContain('50');
    } finally {
      await agent.disconnect();
    }
  }, 60_000);

  it('does not move a subscription stored anew under the same id past an event its predecessor read late', async () => {
    const agent = await McpTestClient.create({
      baseUrl: String(second?.info.baseUrl),
      transport: 'streamable-http',
      auth: { token: await agentToken() },
    }).buildAndConnect();
    const params = { name: 'ledger.changed', arguments: { tag: 'slow-late-read' } };
    const delivery = { url: receiver.url, secret };
    try {
      const firstId = await subscribeAgent('ledger.changed', { tag: 'slow-late-read' });
      // The loop's read from cursor 0 takes 8 s and finds one event
      for (let deadline = Date.now() + 15_000; Date.now() < deadline; await sleep(100)) {
        if ((await ledgerChecks('slow-late-read')).includes('0')) break;
      }
      expect(await ledgerChecks('slow-late-read')).toContain('0');

      await agent.raw.request({
        jsonrpc: '2.0',
        id: 'unsubscribe-late',
        method: 'events/unsubscribe',
        params: { ...params, delivery: { url: receiver.url } },
      });
      // The successor starts at cursor 0 without a read: the registry is unreadable while it subscribes
      const subscribing = agent.raw.request({
        jsonrpc: '2.0',
        id: 'subscribe-late',
        method: 'events/subscribe',
        params: { ...params, cursor: '0', delivery },
      }) as Promise<{ result?: { id?: string }; error?: { message: string } }>;
      await sleep(500);
      const restore = await breakRegistryRecord();
      try {
        const successor = await subscribing;
        expect(successor.error).toBeUndefined();
        expect(successor.result?.id).toBe(firstId);
        await sleep(6_000);
      } finally {
        await restore();
      }

      // The predecessor's event is dropped; the successor reads it again from cursor 0
      const events = () => receiver.deliveries().filter((received) => received.subscriptionId === firstId);
      for (let deadline = Date.now() + 20_000; Date.now() < deadline; await sleep(200)) {
        if (events().length > 0) break;
      }
      expect(events()).toHaveLength(1);
      expect(events()[0]).toMatchObject({ answeredStatus: 200, json: { name: 'ledger.changed', data: { n: 0 } } });
    } finally {
      await agent.disconnect();
    }
  }, 60_000);

  it('reads the upstream no further in a turn once the entry is disabled between two of its reads', async () => {
    await subscribeAgent('ledger.changed', { tag: 'rounds' });
    // The loop's first read from cursor 0 takes 3 s and has more after it
    for (let deadline = Date.now() + 15_000; Date.now() < deadline; await sleep(100)) {
      if ((await ledgerChecks('rounds')).includes('0')) break;
    }
    expect(await ledgerChecks('rounds')).toContain('0');

    await registry(first, rootToken, { op: 'disable', id: 'platform' });
    await sleep(5_000);
    expect(await ledgerChecks('rounds')).not.toContain('1');
  }, 30_000);

  it('reads no upstream for a stream whose entry is disabled while it opens, and ends it', async () => {
    const opening = openStream(second, await agentToken(), 'ledger.changed', { tag: 'slow-stream' });
    await sleep(500);
    await registry(first, rootToken, { op: 'disable', id: 'platform' });
    const stream = await opening;
    try {
      expect(await stream.next()).toMatchObject({
        method: 'notifications/events/terminated',
        params: { error: { message: 'Forbidden', data: { reason: 'entry_disabled' } } },
      });
      expect(await ledgerChecks('slow-stream')).toEqual([]);
    } finally {
      await stream.close();
    }
  });

  it('opens a stream at its cursor without reading the upstream while the registry cannot be read', async () => {
    const opening = openStream(second, await agentToken(), 'ledger.changed', { tag: 'slow-unreadable' });
    await sleep(500);
    const restore = await breakRegistryRecord();
    let stream: OpenStream | undefined;
    try {
      stream = await opening;
      expect(await stream.next()).toMatchObject({
        method: 'notifications/events/active',
        params: { cursor: null, truncated: false },
      });
      await sleep(2_000);
      expect(await ledgerChecks('slow-unreadable')).toEqual([]);
    } finally {
      await restore();
    }
    try {
      // Once the record reads again, the next turn asks check() for the position, then reads on from it
      expect(await stream.next()).toMatchObject({
        method: 'notifications/events/event',
        params: { name: 'ledger.changed', data: { n: 0 } },
      });
      expect((await ledgerChecks('slow-unreadable')).slice(0, 2)).toEqual([null, '0']);
    } finally {
      await stream.close();
    }
  }, 30_000);

  it('reports a gap at the request cursor for replayed events held back while the registry cannot be read', async () => {
    const token = await agentToken();
    const before = await openStream(second, token, 'notice.posted', { tag: 'gap' });
    const confirmed = await before.next();
    await before.close();
    const cursor = String(confirmed?.params?.['cursor']);
    await callTool(second, rootToken, 'post-notice', { noticeId: 'held-1' });

    // The stream opens in 3 s: the record is unreadable by the time it replays the cursor
    const opening = openStream(second, token, 'notice.posted', { tag: 'slow-gap' }, cursor);
    await sleep(500);
    const restore = await breakRegistryRecord();
    let stream: OpenStream | undefined;
    try {
      stream = await opening;
      expect(await stream.next()).toMatchObject({
        method: 'notifications/events/active',
        params: { cursor, truncated: false },
      });
      await sleep(1_500);
    } finally {
      await restore();
    }
    try {
      expect(await stream.next()).toMatchObject({
        method: 'notifications/events/active',
        params: { cursor, truncated: true },
      });
    } finally {
      await stream.close();
    }
  }, 30_000);

  it('drops the events still queued for a slow reader once the entry is disabled, and still ends the stream', async () => {
    const stream = await openStream(second, await agentToken(), 'ledger.changed', { tag: 'flood' });
    try {
      // The reader reads nothing while check() queues events of 100 KB, until more wait than the sockets hold
      const queued = await eventsQueuedUnread('flood');
      await registry(first, rootToken, { op: 'disable', id: 'platform' });
      await afterStaleness();
      await sleep(2_000);

      const messages: StreamMessage[] = [];
      for (let message = await stream.next(); message; message = await stream.next()) messages.push(message);
      const events = messages.filter((message) => message.method === 'notifications/events/event');
      expect(events.length).toBeLessThan(queued);
      expect(messages.at(-2)).toMatchObject({
        method: 'notifications/events/terminated',
        params: { error: { data: { reason: 'entry_disabled' } } },
      });
      expect(messages.at(-1)).toMatchObject({ id: 'stream-1', result: expect.any(Object) });
    } finally {
      await stream.close();
    }
  }, 60_000);

  it('keeps a detached run pending while the registry cannot be read as it starts, and runs it once it can', async () => {
    const started = (
      await callTool(second, await agentToken(), 'execute_job', { name: 'nightly-report-detached' })
    ).json() as { runId: string; state: string };
    expect(started.state).toBe('pending');
    const readStatus = async () =>
      (await callTool(second, rootToken, 'get_job_status', { runId: started.runId })).json() as {
        state: string;
        attempt: number;
        error?: { name?: string };
      };

    const restore = await breakRegistryRecord();
    let status = await readStatus();
    try {
      // The runner boots in a process of its own, finds the record unreadable, and waits with the run pending
      for (let deadline = Date.now() + 20_000; status.state === 'pending' && Date.now() < deadline;) {
        await sleep(500);
        status = await readStatus();
      }
      expect(status).toMatchObject({ state: 'pending' });
    } finally {
      await restore();
    }

    // It checks again, finds the entry live, fails its first attempt and completes the retry 5 s later
    for (let deadline = Date.now() + 60_000; status.state !== 'completed' && Date.now() < deadline;) {
      await sleep(500);
      status = await readStatus();
      if (status.state === 'failed') break;
    }
    expect(status).toMatchObject({ state: 'completed', attempt: 2 });
  }, 120_000);

  it('keeps the retry of an agent job waiting while the registry cannot be read, and runs it once it can', async () => {
    const started = (
      await callTool(second, await agentToken(), 'execute_job', { name: 'weekly-report', background: true })
    ).json() as { runId: string; state: string };
    const readAttempts = async () =>
      ((await callTool(second, rootToken, 'report-attempts')).json() as { weeklyAttempts: number[] }).weeklyAttempts;
    const readStatus = async () =>
      (await callTool(second, rootToken, 'get_job_status', { runId: started.runId })).json() as {
        state: string;
        attempt: number;
      };
    for (let deadline = Date.now() + 10_000; (await readAttempts()).length === 0 && Date.now() < deadline;) {
      await sleep(100);
    }

    // The retry comes 4 s after the first attempt failed: it cannot check the owner and waits, its attempt unused
    const restore = await breakRegistryRecord();
    try {
      await sleep(8_000);
      expect(await readAttempts()).toEqual([1]);
      expect(await readStatus()).toMatchObject({ state: 'retrying', attempt: 1 });
    } finally {
      await restore();
    }

    let status = await readStatus();
    for (let deadline = Date.now() + 20_000; status.state === 'retrying' && Date.now() < deadline;) {
      await sleep(250);
      status = await readStatus();
    }
    expect(status).toMatchObject({ state: 'completed', attempt: 2 });
    expect(await readAttempts()).toEqual([1, 2]);
  }, 60_000);

  it('refuses the retry of an agent job whose execute rule denies once the registry can be read again', async () => {
    const started = (
      await callTool(second, await agentToken(), 'execute_job', { name: 'audit-report', background: true })
    ).json() as { runId: string; state: string };
    const readAttempts = async () =>
      ((await callTool(second, rootToken, 'report-attempts')).json() as { auditAttempts: number[] }).auditAttempts;
    const readStatus = async () =>
      (await callTool(second, rootToken, 'get_job_status', { runId: started.runId })).json() as {
        state: string;
        attempt: number;
        error?: { name?: string };
      };
    for (let deadline = Date.now() + 10_000; (await readAttempts()).length === 0 && Date.now() < deadline;) {
      await sleep(100);
    }

    // The retry passes the rule, then waits for the registry; the rule refuses before the registry answers again
    const restore = await breakRegistryRecord();
    try {
      await sleep(6_000);
      expect(await readStatus()).toMatchObject({ state: 'retrying', attempt: 1 });
      await callTool(second, rootToken, 'revoke-audit-report', { revoked: true });
    } finally {
      await restore();
    }

    try {
      let status = await readStatus();
      for (let deadline = Date.now() + 20_000; status.state === 'retrying' && Date.now() < deadline;) {
        await sleep(250);
        status = await readStatus();
      }
      expect(status).toMatchObject({ state: 'failed', attempt: 2, error: { name: 'JobNotAuthorizedError' } });
      expect(await readAttempts()).toEqual([1]);
    } finally {
      await callTool(second, rootToken, 'revoke-audit-report', { revoked: false });
    }
  }, 60_000);

  it('refuses the retry of an agent job whose entry is disabled while its execute rule after a registry wait runs', async () => {
    const attemptsBefore = (
      (await callTool(second, rootToken, 'report-attempts')).json() as { auditAttempts: number[] }
    ).auditAttempts.length;
    const started = (
      await callTool(second, await agentToken(), 'execute_job', { name: 'audit-report', background: true })
    ).json() as { runId: string; state: string };
    const readReport = async () =>
      (await callTool(second, rootToken, 'report-attempts')).json() as {
        auditAttempts: number[];
        auditRuleHolds: number;
      };
    const readStatus = async () =>
      (await callTool(second, rootToken, 'get_job_status', { runId: started.runId })).json() as {
        state: string;
        attempt: number;
        error?: { name?: string };
      };
    for (let deadline = Date.now() + 10_000; Date.now() < deadline; await sleep(100)) {
      if ((await readReport()).auditAttempts.length > attemptsBefore) break;
    }
    const holdsBefore = (await readReport()).auditRuleHolds;

    // The retry waits for the registry; its next check runs the rule first, which takes 8 s
    const restore = await breakRegistryRecord();
    try {
      await sleep(6_000);
      expect(await readStatus()).toMatchObject({ state: 'retrying', attempt: 1 });
      await callTool(second, rootToken, 'hold-next-audit-rule', { afterMs: 8_000 });
      for (let deadline = Date.now() + 20_000; Date.now() < deadline; await sleep(100)) {
        if ((await readReport()).auditRuleHolds > holdsBefore) break;
      }
      expect((await readReport()).auditRuleHolds).toBe(holdsBefore + 1);
    } finally {
      await restore();
    }

    // While the rule runs, the registry is readable again and the entry is disabled; the rule then allows
    expect((await registry(first, rootToken, { op: 'disable', id: 'platform' })).result).toMatchObject({
      status: 'disabled',
    });
    await afterStaleness();

    let status = await readStatus();
    for (let deadline = Date.now() + 20_000; status.state === 'retrying' && Date.now() < deadline;) {
      await sleep(250);
      status = await readStatus();
    }
    expect(status).toMatchObject({ state: 'failed', attempt: 2, error: { name: 'WorkloadEntryDisabledError' } });
    expect((await readReport()).auditAttempts.slice(attemptsBefore)).toEqual([1]);
  }, 90_000);

  it('keeps the maxAgeMs of a webhook subscription whose first read waited for the registry', async () => {
    const agent = await McpTestClient.create({
      baseUrl: String(second?.info.baseUrl),
      transport: 'streamable-http',
      auth: { token: await agentToken() },
    }).buildAndConnect();
    try {
      // onSubscribe takes 3 s: the record is unreadable by the first read, which waits for the loop
      const subscribing = agent.raw.request({
        jsonrpc: '2.0',
        id: 'subscribe-aged',
        method: 'events/subscribe',
        params: {
          name: 'ledger.changed',
          arguments: { tag: 'slow-aged' },
          cursor: '0',
          maxAgeMs: 60_000,
          delivery: { url: receiver.url, secret },
        },
      }) as Promise<{ result?: { id?: string }; error?: { message: string } }>;
      await sleep(500);
      const restore = await breakRegistryRecord();
      try {
        expect((await subscribing).error).toBeUndefined();
        expect(await ledgerChecks('slow-aged')).toEqual([]);
      } finally {
        await restore();
      }

      const ledgerDeliveries = () =>
        receiver.deliveries().filter((delivery) => delivery.json?.['name'] === 'ledger.changed');
      for (let deadline = Date.now() + 15_000; ledgerDeliveries().length === 0 && Date.now() < deadline;) {
        await sleep(250);
      }
      await sleep(1_000);
      expect(ledgerDeliveries().map((delivery) => (delivery.json['data'] as { n: number }).n)).toEqual([0]);
      expect(await ledgerChecks('slow-aged')).toContain('0');
    } finally {
      await agent.disconnect();
    }
  }, 30_000);

  it('holds the events queued for a slow stream reader while the registry cannot be read, then sends them all', async () => {
    const stream = await openStream(second, await agentToken(), 'ledger.changed', { tag: 'flood-held' });
    const messages: StreamMessage[] = [];
    const eventNumbers = () =>
      messages
        .filter((message) => message.method === 'notifications/events/event')
        .map((message) => (message.params?.['data'] as { n: number }).n);
    let reading: Promise<void> | undefined;
    try {
      const queued = await eventsQueuedUnread('flood-held');

      const restore = await breakRegistryRecord();
      try {
        // The next turn of the stream cannot check the entry: the reader gets what the sockets held, then waits
        await afterStaleness();
        await sleep(1_500);
        reading = (async () => {
          for (let message = await stream.next(); message; message = await stream.next()) messages.push(message);
        })().catch(() => undefined);
        await sleep(3_000);
        const whileUnreadable = eventNumbers().length;
        expect(whileUnreadable).toBeLessThan(queued);
        await sleep(1_000);
        expect(eventNumbers()).toHaveLength(whileUnreadable);
      } finally {
        await restore();
      }

      for (let deadline = Date.now() + 15_000; eventNumbers().length < 200 && Date.now() < deadline;) {
        await sleep(250);
      }
      expect(eventNumbers()).toEqual(Array.from({ length: 200 }, (_, index) => index));
    } finally {
      await stream.close();
      await reading;
    }
  }, 60_000);

  it('holds the events queued for a slow stream reader while its access cannot be checked, then sends them all', async () => {
    const stream = await openStream(second, await agentToken(), 'ledger.changed', { tag: 'flood-policy' });
    const messages: StreamMessage[] = [];
    const eventNumbers = () =>
      messages
        .filter((message) => message.method === 'notifications/events/event')
        .map((message) => (message.params?.['data'] as { n: number }).n);
    let reading: Promise<void> | undefined;
    try {
      const queued = await eventsQueuedUnread('flood-policy');

      // authorize() throws a plain error: the next check of the reader's access cannot be made
      await callTool(second, rootToken, 'policy-service', { down: true });
      try {
        await sleep(4_500);
        reading = (async () => {
          for (let message = await stream.next(); message; message = await stream.next()) messages.push(message);
        })().catch(() => undefined);
        await sleep(3_000);
        const whileUnchecked = eventNumbers().length;
        expect(whileUnchecked).toBeLessThan(queued);
        await sleep(1_000);
        expect(eventNumbers()).toHaveLength(whileUnchecked);
      } finally {
        await callTool(second, rootToken, 'policy-service', { down: false });
      }

      for (let deadline = Date.now() + 15_000; eventNumbers().length < 200 && Date.now() < deadline;) {
        await sleep(250);
      }
      expect(eventNumbers()).toEqual(Array.from({ length: 200 }, (_, index) => index));
    } finally {
      await stream.close();
      await reading;
    }
  }, 60_000);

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
