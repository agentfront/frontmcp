/**
 * What a background task tells its client, end to end: `createEdgeMcp({ sessions, runs, notifications })`, the Durable
 * Object classes and the real SDK. The task runs in one object, and the client's stream is open in another one.
 */
import 'reflect-metadata';

import {
  App,
  FrontMcp,
  FrontMcpInstance,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type LogRecord,
} from '@frontmcp/sdk';

import { FakeNamespace, playWorkerSockets, readMessages } from '../__test-utils__/worker-platform';
import { createDecoratedWorker, type DecoratedWorker } from '../decorated-worker';
import { createEdgeMcp, HubDurableObject, StorageDurableObject, type EdgeMcp } from '../index';

let work: (tool: ExportTool) => Promise<void> = async () => undefined;

@Tool({ name: 'export', inputSchema: {}, execution: { taskSupport: 'required' } })
class ExportTool extends ToolContext {
  async execute() {
    await work(this);
    return { answer: 'done' };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ExportTool] })
class DeskApp {}

const notices: string[] = [];

@LogTransport({ name: 'notices', description: 'Keeps what a server says of messages it does not pass on' })
class NoticesTransport extends LogTransportInterface {
  log({ level, message }: LogRecord): void {
    if (level === LogLevel.Info && /not passed on/.test(message)) notices.push(message);
  }
}

interface Message {
  method: string;
  params: Record<string, unknown>;
}

let mcp: EdgeMcp | DecoratedWorker;
let env: Record<string, unknown>;
let runs: FakeNamespace;
let sessions: FakeNamespace;
let takeSocketsAway: () => void;
const controller = { current: new AbortController() };

const server = {
  info: { name: 'edge-notifications', version: '1.0.0' },
  apps: [DeskApp],
  auth: { mode: 'static', tokens: ['alice-key', 'bob-key'] },
  logging: { level: LogLevel.Off },
  tasks: { storage: { type: 'cloudflare-durable-object' } },
};
const allOn = { sessions: {}, runs: {}, notifications: {} };

/** The Worker that `frontmcp build --target cloudflare` makes of a decorated server. */
function decoratedWorker(): DecoratedWorker {
  process.env['FRONTMCP_SERVERLESS'] = '1';
  process.env['FRONTMCP_WORKER'] = '1';
  FrontMcp(server as never)(class DeskServer {});
  return createDecoratedWorker(allOn);
}

function startPlatform(options: Record<string, unknown> = {}, worker?: DecoratedWorker): void {
  mcp = worker ?? createEdgeMcp({ ...server, ...allOn, ...options } as never);
  runs = new FakeNamespace((state) => new mcp.RunDurableObject(state, env));
  sessions = new FakeNamespace((state) => new mcp.SessionDurableObject(state, env));
  const stores = new FakeNamespace((state) => new StorageDurableObject(state));
  const hub = new FakeNamespace((state) => new HubDurableObject(state));
  env = { FRONTMCP_STORE: stores, FRONTMCP_RUNS: runs, FRONTMCP_SESSIONS: sessions, FRONTMCP_HUB: hub };
}

/** The client of one session, with its stream open unless it closes it. */
class Client {
  readonly told: Message[] = [];
  private sessionId = '';

  constructor(private readonly token: string) {}

  static async open(token: string, listens = true): Promise<Client> {
    const client = new Client(token);
    await client.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'spec', version: '1' },
    });
    await client.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await client.request('logging/setLevel', { level: 'info' });
    if (listens) await client.listen();
    return client;
  }

  async request(method: string, params: Record<string, unknown>, headers: Record<string, string> = {}) {
    const response = await this.post({ jsonrpc: '2.0', id: 1, method, params }, headers);
    this.sessionId ||= response.headers.get('mcp-session-id') ?? '';
    const text = await response.text();
    const data = text.startsWith('{') ? text : (text.match(/^data: (\{.*)$/m)?.[1] ?? '{}');
    return JSON.parse(data) as { result?: Record<string, unknown>; error?: unknown };
  }

  post(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return this.send({ method: 'POST', headers, body: JSON.stringify(body) });
  }

  async startTask(progressToken = 'p-1'): Promise<string> {
    const params = { name: 'export', arguments: {}, task: { ttl: 60_000 }, _meta: { progressToken } };
    const { result, error } = await this.request('tools/call', params);
    if (!result) throw new Error(JSON.stringify(error));
    return (result['task'] as { taskId: string }).taskId;
  }

  private async listen(): Promise<void> {
    const response = await this.send({ method: 'GET', headers: {} });
    if (response.body) readMessages(response.body, (message) => this.told.push(message), controller.current.signal);
  }

  private send(init: { method: string; headers: Record<string, string>; body?: string }): Promise<Response> {
    const headers = {
      'content-type': 'application/json',
      accept: init.method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
      authorization: `Bearer ${this.token}`,
      'mcp-protocol-version': '2025-11-25',
      ...(this.sessionId && { 'mcp-session-id': this.sessionId }),
      ...init.headers,
    };
    return mcp.fetch(new Request('https://worker.example/', { ...init, headers }), env);
  }
}

const arrived = () => new Promise((resolve) => setTimeout(resolve, 50));
const environment = { ...process.env };

beforeEach(() => {
  takeSocketsAway = playWorkerSockets();
  process.env['MCP_SESSION_SECRET'] = 'session-notifications-secret-0123456789';
  controller.current = new AbortController();
  work = async () => undefined;
  startPlatform();
});

afterEach(() => {
  controller.current.abort();
  takeSocketsAway();
  jest.restoreAllMocks();
  process.env = { ...environment };
});

describe('the background task of a session', () => {
  it.each([
    ['createEdgeMcp()', undefined],
    ['a decorated server', decoratedWorker],
  ])('tells its client the progress, the log lines and the end, and nobody else, with %s', async (_label, build) => {
    if (build) startPlatform({}, build());
    const [alice, bob] = [await Client.open('alice-key'), await Client.open('bob-key')];
    work = async (tool) => {
      await tool.progress(1, 2, 'half');
      await tool.notify('the first half is written');
    };
    const taskId = await alice.startTask();

    await runs.ring();
    await arrived();

    expect(alice.told).toEqual([
      expect.objectContaining({
        method: 'notifications/tasks/status',
        params: expect.objectContaining({ taskId, status: 'working' }),
      }),
      expect.objectContaining({
        method: 'notifications/progress',
        params: { progressToken: 'p-1', progress: 1, total: 2, message: 'half' },
      }),
      expect.objectContaining({
        method: 'notifications/message',
        params: { level: 'info', logger: 'export', data: { message: 'the first half is written' } },
      }),
      expect.objectContaining({
        method: 'notifications/tasks/status',
        params: expect.objectContaining({ taskId, status: 'completed' }),
      }),
    ]);
    expect(bob.told).toEqual([]);
  });

  it('leaves out the log lines below the level the client asked for', async () => {
    const alice = await Client.open('alice-key');
    work = async (tool) => void (await tool.notify('a detail', 'debug'));
    await alice.startTask();

    await runs.ring();
    await arrived();

    expect(alice.told.map(({ params }) => params['status'])).toEqual(['working', 'completed']);
  });

  it('tells its client of the end of a run whose object was stopped in the middle', async () => {
    const alice = await Client.open('alice-key');
    let begin: () => void = () => undefined;
    const begun = new Promise<void>((resolve) => (begin = resolve));
    work = () => new Promise(() => begin());
    const taskId = await alice.startTask();
    void runs.ring();
    await begun;

    runs.evict();
    await runs.ring();
    await arrived();

    expect(alice.told.at(-1)).toMatchObject({
      method: 'notifications/tasks/status',
      params: { taskId, status: 'failed' },
    });
  });

  it('tells its client nothing after a cancel, of what the task said just before and says after it', async () => {
    const alice = await Client.open('alice-key');
    let goOn: () => void = () => undefined;
    const cancelled = new Promise<void>((resolve) => (goOn = resolve));
    work = async (tool) => {
      await tool.progress(1);
      await arrived();
      await tool.progress(2);
      await cancelled;
      await tool.progress(3);
    };
    const taskId = await alice.startTask();
    const running = runs.ring();
    await arrived();
    await arrived();

    await alice.request('tasks/cancel', { taskId });
    goOn();
    await running;
    await arrived();

    expect(alice.told.map(({ params }) => params['status'] ?? params['progress'])).toEqual(['working', 1, 'cancelled']);
  });

  it('starts no server for a session whose object was stopped, and none for a client without a stream', async () => {
    const alice = await Client.open('alice-key', false);
    work = async (tool) => void (await tool.progress(1));
    await alice.startTask();
    sessions.evict();
    const build = jest.spyOn(FrontMcpInstance, 'createForGraph');

    await runs.ring();

    // The one of the run
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('is not held up, nor made to fail, by a session that cannot be reached', async () => {
    const alice = await Client.open('alice-key');
    work = async (tool) => void (await tool.progress(1));
    const taskId = await alice.startTask();
    env = { ...env, FRONTMCP_SESSIONS: undefined };
    runs.evict();

    await runs.ring();
    env = { ...env, FRONTMCP_SESSIONS: sessions };

    const { result } = await alice.request('tasks/get', { taskId });
    expect(result).toMatchObject({ status: 'completed' });
  });

  it('tells its client no more than its start without `notifications`', async () => {
    startPlatform({ notifications: undefined });
    const alice = await Client.open('alice-key');
    work = async (tool) => void (await tool.progress(1));
    const taskId = await alice.startTask();

    await runs.ring();
    await arrived();

    expect(alice.told.map(({ params }) => params['status'])).toEqual(['working']);
    expect((await alice.request('tasks/get', { taskId })).result).toMatchObject({ status: 'completed' });
  });
});

describe('a Worker with sessions and runs', () => {
  const logging = { level: LogLevel.Info, enableConsole: false, transports: [NoticesTransport] };

  it.each([
    ['says so once at its start when they are not joined', { notifications: undefined }, 1],
    ['has nothing to say when they are', {}, 0],
    ['has nothing to say without sessions', { notifications: undefined, sessions: undefined }, 0],
  ])('%s', async (_label, options, expected) => {
    notices.length = 0;
    startPlatform({ logging, ...options });

    await Client.open('alice-key', false);
    await Client.open('bob-key', false);

    expect(notices).toHaveLength(expected);
    if (expected > 0)
      expect(notices[0]).toContain('set deployments[].notifications (or notifications of createEdgeMcp()) to {}');
  });
});

describe('a client that writes messages of its own', () => {
  it('has them read as any other request of its', async () => {
    const [alice, bob] = [await Client.open('alice-key'), await Client.open('bob-key')];
    const forged = { messages: [{ kind: 'progress', params: { progressToken: 'p-1', progress: 1 } }] };

    const answer = await bob.post(forged, { 'x-frontmcp-session-messages': 'true' });
    await arrived();

    expect(answer.status).toBe(400);
    expect([...alice.told, ...bob.told]).toEqual([]);
  });
});
