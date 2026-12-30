/**
 * The stateless HTTP transport (`transport.protocol: 'stateless-api'`) serves every request on its own: requests in
 * flight together each get their own answer, and a signed-in caller's tasks are that caller's alone.
 */
import * as path from 'node:path';

import { expect, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

// Run from the app directory, whose tsconfig resolves @frontmcp/sdk to its source rather than a build.
const SERVER = {
  command: 'npx tsx src/stateless.main.ts',
  cwd: path.join(__dirname, '..'),
  project: 'demo-e2e-security',
};

interface RpcMessage {
  id?: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** Post one JSON-RPC request and read its answer, whether it came as JSON or as an SSE event. */
async function rpc(server: TestServer, message: Record<string, unknown>, token?: string): Promise<RpcMessage> {
  return messageOf(await post(server, message, token));
}

/** Post one JSON-RPC request and read the whole body of its answer. */
async function post(server: TestServer, message: Record<string, unknown>, token?: string): Promise<string> {
  const response = await fetch(`${server.info.baseUrl}/`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...message }),
  });
  return response.text();
}

/** The JSON-RPC message of an answer, whether it came as JSON or as the last SSE event. */
function messageOf(body: string): RpcMessage {
  const data = body
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
    .pop();
  return JSON.parse(data ?? body) as RpcMessage;
}

const slowEcho = (id: number, label: string, delayMs: number, extra: Record<string, unknown> = {}) => ({
  id,
  method: 'tools/call',
  params: { name: 'slow_echo', arguments: { label, delayMs }, ...extra },
});

const labelOf = (message: RpcMessage) =>
  (message.result?.['structuredContent'] as { label?: string } | undefined)?.label;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('Stateless HTTP transport, public server', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await TestServer.start({ ...SERVER, startupTimeout: 30_000 });
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
  });

  it('gives two callers in flight together with the same request id each their own result', async () => {
    const slow = rpc(server, slowEcho(1, 'first', 1_500));
    await sleep(300);
    const fast = rpc(server, slowEcho(1, 'second', 0));

    const [first, second] = await Promise.all([slow, fast]);

    expect(labelOf(first)).toBe('first');
    expect(labelOf(second)).toBe('second');
  });

  it('answers without an Mcp-Session-Id, since no session is kept', async () => {
    const response = await fetch(`${server.info.baseUrl}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...slowEcho(1, 'plain', 0) }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBeNull();
    expect(labelOf(messageOf(await response.text()))).toBe('plain');
  });

  it('answers many overlapping requests, each with its own result', async () => {
    const labels = Array.from({ length: 8 }, (_, n) => `caller-${n}`);

    const answers = await Promise.all(labels.map((label, n) => rpc(server, slowEcho(1, label, 200 + (n % 3) * 150))));

    expect(answers.map(labelOf)).toEqual(labels);
  });

  it('starts no task for an anonymous caller, whose request is all it has', async () => {
    const answer = await rpc(server, slowEcho(1, 'anonymous', 0, { task: {} }));
    const plain = await rpc(server, slowEcho(2, 'anonymous', 0));

    expect(answer.error).toMatchObject({
      code: -32602,
      message: expect.stringContaining('Tasks require an authenticated caller or a session'),
    });
    expect(labelOf(plain)).toBe('anonymous');
  });
});

describe('Stateless HTTP transport, signed-in callers', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let server: TestServer;

  beforeAll(async () => {
    // Start once to learn the port, then again so the tokens' issuer is the mock provider's URL exactly
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const probe = await mockOAuth.start();
    await mockOAuth.stop();

    tokenFactory = new TestTokenFactory({ issuer: probe.issuer, audience: probe.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: probe.port });
    const provider = await mockOAuth.start();

    server = await TestServer.start({
      ...SERVER,
      env: { IDP_PROVIDER_URL: provider.baseUrl, IDP_EXPECTED_AUDIENCE: provider.issuer },
      startupTimeout: 30_000,
    });
  }, 90_000);

  afterAll(async () => {
    await server?.stop();
    await mockOAuth?.stop();
  });

  const tokenOf = (sub: string) => tokenFactory.createTestToken({ sub, claims: {} });

  async function createTask(token: string, label: string): Promise<string> {
    const answer = await rpc(server, slowEcho(1, label, 0, { task: {} }), token);
    const taskId = (answer.result?.['task'] as { taskId?: string } | undefined)?.taskId;
    if (!taskId) throw new Error(`no task was created: ${JSON.stringify(answer)}`);
    return taskId;
  }

  const listedIds = (message: RpcMessage) =>
    ((message.result?.['tasks'] as Array<{ taskId: string }> | undefined) ?? []).map((task) => task.taskId);

  it('lets a caller read its own task in a later request', async () => {
    const token = await tokenOf('stateless-owner');
    const taskId = await createTask(token, 'mine');

    const listed = await rpc(server, { id: 2, method: 'tasks/list', params: {} }, token);
    const got = await rpc(server, { id: 3, method: 'tasks/get', params: { taskId } }, token);
    const result = await rpc(server, { id: 4, method: 'tasks/result', params: { taskId } }, token);

    expect(listedIds(listed)).toContain(taskId);
    expect(got.error).toBeUndefined();
    expect(labelOf(result)).toBe('mine');
  });

  it("keeps another caller out of a caller's tasks", async () => {
    const owner = await tokenOf('stateless-owner');
    const other = await tokenOf('stateless-other');
    const taskId = await createTask(owner, 'private');

    const listed = await rpc(server, { id: 2, method: 'tasks/list', params: {} }, other);
    const got = await rpc(server, { id: 3, method: 'tasks/get', params: { taskId } }, other);
    const result = await rpc(server, { id: 4, method: 'tasks/result', params: { taskId } }, other);
    const cancelled = await rpc(server, { id: 5, method: 'tasks/cancel', params: { taskId } }, other);

    expect(listedIds(listed)).not.toContain(taskId);
    expect(got.error).toBeDefined();
    expect(result.error).toBeDefined();
    expect(cancelled.error).toBeDefined();
  });

  it('gives two signed-in callers in flight together with the same request id each their own result', async () => {
    const [tokenA, tokenB] = await Promise.all([tokenOf('stateless-a'), tokenOf('stateless-b')]);

    const slow = rpc(server, slowEcho(1, 'a', 1_500), tokenA);
    await sleep(300);
    const fast = rpc(server, slowEcho(1, 'b', 0), tokenB);
    const [a, b] = await Promise.all([slow, fast]);

    expect(labelOf(a)).toBe('a');
    expect(labelOf(b)).toBe('b');
  });

  it('completes two overlapping requests of one token with different ids', async () => {
    const token = await tokenOf('stateless-overlap');

    const slow = rpc(server, slowEcho(1, 'one', 1_000), token);
    await sleep(300);
    const fast = rpc(server, slowEcho(2, 'two', 0), token);

    expect((await Promise.all([slow, fast])).map(labelOf)).toEqual(['one', 'two']);
  });

  it("never writes one caller's log or progress into another caller's open response", async () => {
    const [tokenA, tokenB] = await Promise.all([tokenOf('stateless-a'), tokenOf('stateless-b')]);
    await rpc(server, { id: 1, method: 'logging/setLevel', params: { level: 'debug' } }, tokenA);

    const waiting = post(server, slowEcho(1, 'a', 1_500, { _meta: { progressToken: 'a-progress' } }), tokenA);
    await sleep(300);
    const reported = await rpc(
      server,
      { id: 1, method: 'tools/call', params: { name: 'report', arguments: { label: 'b' } } },
      tokenB,
    );
    const answerA = await waiting;

    expect(labelOf(reported)).toBe('b');
    expect(labelOf(messageOf(answerA))).toBe('a');
    expect(answerA).not.toContain('of b');
  });

  describe('with a limit of one running task per caller', () => {
    let limited: TestServer;

    beforeAll(async () => {
      limited = await TestServer.start({
        ...SERVER,
        env: {
          IDP_PROVIDER_URL: mockOAuth.info.baseUrl,
          IDP_EXPECTED_AUDIENCE: mockOAuth.info.issuer,
          TASKS_MAX_PER_CALLER: '1',
        },
        startupTimeout: 30_000,
      });
    }, 60_000);

    afterAll(async () => {
      await limited?.stop();
    });

    it("counts the limit per caller, so one caller's tasks never block another's", async () => {
      const [tokenA, tokenB] = await Promise.all([tokenOf('limited-a'), tokenOf('limited-b')]);
      const created = await rpc(limited, slowEcho(1, 'held', 2_000, { task: {} }), tokenA);

      const refused = await rpc(limited, slowEcho(2, 'second-of-a', 0, { task: {} }), tokenA);
      const allowed = await rpc(limited, slowEcho(3, 'first-of-b', 0, { task: {} }), tokenB);

      expect((created.result?.['task'] as { taskId?: string } | undefined)?.taskId).toBeDefined();
      expect(refused.error).toBeDefined();
      expect(allowed.error).toBeUndefined();
    });
  });
});
