/**
 * On the stateless HTTP transport (`transport.protocol: 'stateless-api'`) each request is served on its own: a
 * response reaches only the request that asked for it, and a caller's tasks belong to that caller.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { z } from '@frontmcp/lazy-zod';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

const gates = new Map<string, () => void>();

/** Waits until the test opens its gate, then answers with the caller's label. */
@Tool({ name: 'wait_for', inputSchema: { label: z.string() }, execution: { taskSupport: 'optional' } })
class WaitForTool extends ToolContext {
  async execute({ label }: { label: string }) {
    await new Promise<void>((resolve) => gates.set(label, resolve));
    return { label };
  }
}

@Tool({ name: 'echo', inputSchema: { label: z.string() }, execution: { taskSupport: 'optional' } })
class EchoTool extends ToolContext {
  async execute({ label }: { label: string }) {
    return { label };
  }
}

/** Reports a log line and progress carrying the caller's label before it answers. */
@Tool({ name: 'report', inputSchema: { label: z.string() } })
class ReportTool extends ToolContext {
  async execute({ label }: { label: string }) {
    await this.notify(`log of ${label}`, 'error');
    await this.progress(1, 1, `progress of ${label}`);
    return { label };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WaitForTool, EchoTool, ReportTool] })
class DeskApp {}

const ORIGIN = 'https://desk.example.com';
const IDP = 'https://idp.example.com';
const HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'mcp-protocol-version': '2025-11-25',
};

interface Answer {
  status: number;
  body: string;
}

interface Server {
  post(message: Record<string, unknown>, token?: string): Promise<Answer>;
  close(): Promise<void>;
}

let privateKey: CryptoKey;
let jwk: JWK;
const servers: Server[] = [];

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey as CryptoKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
  jest.restoreAllMocks();
});

function tokenFor(sub: string): Promise<string> {
  return new SignJWT({ sub, azp: 'desk-app' })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(IDP)
    .setAudience(ORIGIN)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
}

async function serve(
  auth: FrontMcpConfigInput['auth'],
  tasks: FrontMcpConfigInput['tasks'] = { enabled: true },
): Promise<Server> {
  const handler = (await FrontMcpInstance.createHandler({
    info: { name: 'stateless-desk', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    transport: { protocol: 'stateless-api' },
    tasks,
    auth,
  } as FrontMcpConfigInput)) as http.RequestListener;
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const post = (message: Record<string, unknown>, token?: string) =>
    new Promise<Answer>((resolve, reject) => {
      const headers = token ? { ...HEADERS, authorization: `Bearer ${token}` } : HEADERS;
      const request = http.request(
        { host: '127.0.0.1', port, method: 'POST', path: '/', agent: false, headers },
        (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => (text += chunk));
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text }));
        },
      );
      request.on('error', reject);
      request.end(JSON.stringify({ jsonrpc: '2.0', ...message }));
    });

  const instance: Server = {
    post,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  servers.push(instance);
  return instance;
}

const publicServer = () => serve({ mode: 'public' } as FrontMcpConfigInput['auth']);
const signedInServer = (tasks?: FrontMcpConfigInput['tasks']) =>
  serve(
    {
      mode: 'transparent',
      provider: IDP,
      expectedAudience: ORIGIN,
      providerConfig: { jwks: { keys: [jwk] } },
    } as FrontMcpConfigInput['auth'],
    tasks,
  );

/** The JSON-RPC message of an answer, whether it came as JSON or as one SSE event. */
function messageOf(answer: Answer): { id?: unknown; result?: Record<string, unknown>; error?: { message: string } } {
  const data = answer.body
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
    .pop();
  return JSON.parse(data ?? answer.body);
}

const labelOf = (answer: Answer) =>
  (messageOf(answer).result?.['structuredContent'] as { label?: string } | undefined)?.label;

async function waitForGate(label: string): Promise<void> {
  for (let attempt = 0; attempt < 200 && !gates.has(label); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!gates.has(label)) throw new Error(`the call for ${label} never started`);
}

const callTool = (id: number, name: string, label: string, extra: Record<string, unknown> = {}) => ({
  id,
  method: 'tools/call',
  params: { name, arguments: { label }, ...extra },
});

describe('stateless HTTP transport', () => {
  beforeEach(() => gates.clear());

  it('serves a tool call', async () => {
    const server = await publicServer();

    const answer = await server.post(callTool(1, 'echo', 'solo'));

    expect(answer.status).toBe(200);
    expect(labelOf(answer)).toBe('solo');
  });

  it('gives two anonymous callers in flight together with the same request id each their own result', async () => {
    const server = await publicServer();

    const first = server.post(callTool(1, 'wait_for', 'first'));
    await waitForGate('first');
    const second = server.post(callTool(1, 'wait_for', 'second'));
    await waitForGate('second');
    gates.get('first')?.();
    gates.get('second')?.();

    const answers = await Promise.all([first, second]);
    expect(answers.map(labelOf)).toEqual(['first', 'second']);
  });

  it('completes two overlapping requests of one token with different ids', async () => {
    const server = await signedInServer();
    const token = await tokenFor('user-a');

    const first = server.post(callTool(1, 'wait_for', 'one'), token);
    await waitForGate('one');
    const second = server.post(callTool(2, 'wait_for', 'two'), token);
    await waitForGate('two');
    gates.get('one')?.();
    gates.get('two')?.();

    const answers = await Promise.all([first, second]);
    expect(answers.map(labelOf)).toEqual(['one', 'two']);
  });

  it("never writes one caller's log or progress into another caller's open response", async () => {
    const server = await signedInServer();
    const [tokenA, tokenB] = await Promise.all([tokenFor('user-a'), tokenFor('user-b')]);
    await server.post({ id: 1, method: 'logging/setLevel', params: { level: 'debug' } }, tokenA);

    const waiting = server.post(callTool(1, 'wait_for', 'a', { _meta: { progressToken: 'a-progress' } }), tokenA);
    await waitForGate('a');
    const reported = await server.post(callTool(1, 'report', 'b', { _meta: { progressToken: 'b-progress' } }), tokenB);
    gates.get('a')?.();
    const answerA = await waiting;

    expect(labelOf(reported)).toBe('b');
    expect(labelOf(answerA)).toBe('a');
    expect(answerA.body).not.toContain('of b');
  });
});

describe('tasks on the stateless HTTP transport', () => {
  async function createTask(server: Server, token: string, label: string): Promise<string> {
    const answer = await server.post(callTool(1, 'echo', label, { task: {} }), token);
    const taskId = (messageOf(answer).result?.['task'] as { taskId?: string } | undefined)?.taskId;
    if (!taskId) throw new Error(`no task was created: ${answer.body}`);
    return taskId;
  }

  const taskIdsOf = (answer: Answer) =>
    ((messageOf(answer).result?.['tasks'] as Array<{ taskId: string }> | undefined) ?? []).map((t) => t.taskId);

  it('lets a signed-in caller read its own task in a later request', async () => {
    const server = await signedInServer();
    const token = await tokenFor('user-a');
    const taskId = await createTask(server, token, 'mine');

    const listed = await server.post({ id: 2, method: 'tasks/list', params: {} }, token);
    expect(taskIdsOf(listed)).toContain(taskId);
    const got = await server.post({ id: 3, method: 'tasks/get', params: { taskId } }, token);
    expect(messageOf(got).error).toBeUndefined();
    const result = await server.post({ id: 4, method: 'tasks/result', params: { taskId } }, token);
    expect(labelOf(result)).toBe('mine');
  });

  it('keeps one caller out of another caller’s tasks', async () => {
    const server = await signedInServer();
    const owner = await tokenFor('user-a');
    const other = await tokenFor('user-b');
    const taskId = await createTask(server, owner, 'private');

    const listed = await server.post({ id: 2, method: 'tasks/list', params: {} }, other);
    const got = await server.post({ id: 3, method: 'tasks/get', params: { taskId } }, other);
    const result = await server.post({ id: 4, method: 'tasks/result', params: { taskId } }, other);
    const cancelled = await server.post({ id: 5, method: 'tasks/cancel', params: { taskId } }, other);

    expect(taskIdsOf(listed)).not.toContain(taskId);
    expect(messageOf(got).error).toBeDefined();
    expect(messageOf(result).error).toBeDefined();
    expect(messageOf(cancelled).error).toBeDefined();
  });

  it("counts the limit of running tasks per caller, so one caller's tasks never block another's", async () => {
    const server = await signedInServer({ enabled: true, maxConcurrentPerSession: 1 });
    const [tokenA, tokenB] = await Promise.all([tokenFor('user-a'), tokenFor('user-b')]);
    const created = await server.post(callTool(1, 'wait_for', 'held', { task: {} }), tokenA);
    expect((messageOf(created).result?.['task'] as { taskId?: string } | undefined)?.taskId).toBeDefined();
    await waitForGate('held');

    const refused = await server.post(callTool(2, 'echo', 'second-of-a', { task: {} }), tokenA);
    const allowed = await server.post(callTool(3, 'echo', 'first-of-b', { task: {} }), tokenB);
    gates.get('held')?.();

    expect(messageOf(refused).error).toBeDefined();
    expect(messageOf(allowed).error).toBeUndefined();
  });

  it('starts no task for an anonymous caller, whose request is all it has', async () => {
    const server = await publicServer();

    const refused = await server.post(callTool(1, 'echo', 'anonymous', { task: {} }));
    const plain = await server.post(callTool(2, 'echo', 'anonymous'));

    expect(messageOf(refused).error).toBeDefined();
    expect(labelOf(plain)).toBe('anonymous');
  });
});
