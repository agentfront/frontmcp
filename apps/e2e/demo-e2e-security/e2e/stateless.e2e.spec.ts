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
  const body = await response.text();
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

  it('answers many overlapping requests, each with its own result', async () => {
    const labels = Array.from({ length: 8 }, (_, n) => `caller-${n}`);

    const answers = await Promise.all(labels.map((label, n) => rpc(server, slowEcho(1, label, 200 + (n % 3) * 150))));

    expect(answers.map(labelOf)).toEqual(labels);
  });

  it('starts no task for an anonymous caller', async () => {
    const answer = await rpc(server, slowEcho(1, 'anonymous', 0, { task: {} }));

    expect(answer.error).toBeDefined();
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

    expect(listedIds(listed)).toContain(taskId);
    expect(got.error).toBeUndefined();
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
});
