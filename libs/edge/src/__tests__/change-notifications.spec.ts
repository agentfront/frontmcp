/**
 * What changes in one place of a Worker, told on the streams open in others, end to end: `createEdgeMcp()` with
 * `notifications`, the Durable Object classes and the real SDK. Each session has an object and a server of its own, and
 * each `createEdgeMcp()` here is an isolate of the Worker.
 */
import 'reflect-metadata';

import {
  App,
  FrontMcp,
  LogLevel,
  MaterializedResourceContext,
  Resource,
  ResourceContext,
  resourceStore,
  Tool,
  ToolContext,
} from '@frontmcp/sdk';

import { FakeNamespace, playWorkerSockets, readMessages } from '../__test-utils__/worker-platform';
import { createDecoratedWorker, type DecoratedWorker } from '../decorated-worker';
import { createEdgeMcp, HubDurableObject, type EdgeMcp } from '../index';

const BOARD = 'desk://board';
const UPDATED = 'notifications/resources/updated';
const LIST_CHANGED = 'notifications/resources/list_changed';
const LEGACY = '2025-11-25';
const CURRENT = '2026-07-28';
const META = 'io.modelcontextprotocol/';

@Resource({ name: 'board', uri: BOARD })
class BoardResource extends ResourceContext {
  async execute() {
    return 'the board';
  }
}

@Tool({ name: 'rename_board', inputSchema: {} })
class RenameBoardTool extends ToolContext {
  async execute() {
    this.notifyResourceUpdated(BOARD);
    return { renamed: true };
  }
}

@Tool({ name: 'add_board', inputSchema: {} })
class AddBoardTool extends ToolContext {
  async execute() {
    this.notifyResourceListChanged();
    return { added: true };
  }
}

const visitors = resourceStore().key<number>('visitors', { initial: 0 });

@Resource({ name: 'visitors', uri: 'desk://visitors', from: visitors })
class VisitorsResource extends MaterializedResourceContext {}

@Tool({ name: 'count_visitor', inputSchema: {} })
class CountVisitorTool extends ToolContext {
  async execute() {
    await visitors.update((count) => count + 1);
    return { counted: true };
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [RenameBoardTool, AddBoardTool, CountVisitorTool],
  resources: [BoardResource, VisitorsResource],
})
class DeskApp {}

interface Message {
  method: string;
  params?: { uri?: string };
}

const server = {
  info: { name: 'edge-changes', version: '1.0.0' },
  apps: [DeskApp],
  auth: { mode: 'static', tokens: ['alice-key', 'bob-key'] },
  logging: { level: LogLevel.Off },
};
const allOn = { sessions: {}, notifications: {} };

/** The Worker that `frontmcp build --target cloudflare` makes of a decorated server. */
function decoratedWorker(): DecoratedWorker {
  process.env['FRONTMCP_SERVERLESS'] = '1';
  process.env['FRONTMCP_WORKER'] = '1';
  FrontMcp(server as never)(class DeskServer {});
  return createDecoratedWorker(allOn);
}

type Worker = EdgeMcp | DecoratedWorker;
const newIsolate = (options: object = {}): Worker => createEdgeMcp({ ...server, ...allOn, ...options } as never);

let env: Record<string, unknown>;
let hub: FakeNamespace;
let streams: AbortController;

function startPlatform(worker: Worker): Worker {
  hub = new FakeNamespace((state) => new HubDurableObject(state));
  env = {
    FRONTMCP_HUB: hub,
    FRONTMCP_SESSIONS: new FakeNamespace((state) => new worker.SessionDurableObject(state, env)),
  };
  return worker;
}

const jsonOf = async (response: Response) => {
  const text = await response.text();
  const data = text.startsWith('{') ? text : (text.match(/^data: (\{.*)$/m)?.[1] ?? '{}');
  return JSON.parse(data) as { result?: Record<string, unknown>; error?: unknown };
};

/** The client of one session, with its stream open. */
class SessionClient {
  readonly told: Message[] = [];
  readonly stream = new AbortController();
  private sessionId = '';

  private constructor(
    private readonly worker: Worker,
    private readonly token: string,
  ) {}

  static async open(worker: Worker, token: string): Promise<SessionClient> {
    const client = new SessionClient(worker, token);
    const clientInfo = { name: 'spec', version: '1' };
    await client.request('initialize', { protocolVersion: LEGACY, capabilities: {}, clientInfo });
    await client.send('POST', { jsonrpc: '2.0', method: 'notifications/initialized' });
    const { body } = await client.send('GET');
    streams.signal.addEventListener('abort', () => client.stream.abort());
    readMessages(
      body as ReadableStream<Uint8Array>,
      (message) => client.told.push(message as Message),
      client.stream.signal,
    );
    return client;
  }

  async request(method: string, params: object) {
    const response = await this.send('POST', { jsonrpc: '2.0', id: 1, method, params });
    this.sessionId ||= response.headers.get('mcp-session-id') ?? '';
    const { result, error } = await jsonOf(response);
    if (error) throw new Error(JSON.stringify(error));
    return result;
  }

  call = (name: string) => this.request('tools/call', { name, arguments: {} });
  subscribe = () => this.request('resources/subscribe', { uri: BOARD });

  private send(method: 'GET' | 'POST', body?: object): Promise<Response> {
    const headers = {
      'content-type': 'application/json',
      accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
      authorization: `Bearer ${this.token}`,
      'mcp-protocol-version': LEGACY,
      ...(this.sessionId && { 'mcp-session-id': this.sessionId }),
    };
    const init = { method, headers, ...(body && { body: JSON.stringify(body) }) };
    return this.worker.fetch(new Request('https://worker.example/', init), env);
  }
}

/** A request on protocol 2026-07-28, which has no session. */
function sendWithoutSession(
  worker: Worker,
  method: string,
  params: Record<string, unknown>,
  ctx?: object,
): Promise<Response> {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: 'Bearer alice-key',
    'mcp-protocol-version': CURRENT,
    'mcp-method': method,
    ...(typeof params['name'] === 'string' && { 'mcp-name': params['name'] }),
  };
  const _meta = {
    [`${META}protocolVersion`]: CURRENT,
    [`${META}clientInfo`]: { name: 'spec', version: '1' },
    [`${META}clientCapabilities`]: {},
  };
  const body = JSON.stringify({ jsonrpc: '2.0', id: 'listen-1', method, params: { ...params, _meta } });
  return worker.fetch(new Request('https://worker.example/', { method: 'POST', headers, body }), env, ctx);
}

/** What a `subscriptions/listen` stream is told; `closed` aborts as its client leaves. */
async function listen(worker: Worker, closed = streams, resourcesListChanged = true): Promise<Message[]> {
  const told: Message[] = [];
  const notifications = { resourceSubscriptions: [BOARD], resourcesListChanged };
  const { body } = await sendWithoutSession(worker, 'subscriptions/listen', { notifications });
  readMessages(body as ReadableStream<Uint8Array>, (message) => told.push(message as Message), closed.signal);
  await arrived();
  return told;
}

const arrived = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const methodsOf = (told: Message[]) =>
  told.map(({ method }) => method).filter((method) => method.includes('resources'));
const environment = { ...process.env };
let takeSocketsAway: () => void;

beforeEach(() => {
  process.env['MCP_SESSION_SECRET'] = 'change-notifications-secret-0123456789';
  takeSocketsAway = playWorkerSockets();
  streams = new AbortController();
});

afterEach(async () => {
  jest.restoreAllMocks();
  streams.abort();
  await arrived();
  takeSocketsAway();
  process.env = { ...environment };
});

describe('a change in one session', () => {
  it.each([
    ['createEdgeMcp()', () => newIsolate()],
    ['a decorated server', decoratedWorker],
  ])('is told once to each client that follows it, with %s', async (_label, build) => {
    const worker = startPlatform(build());
    const [alice, bob, carol] = [
      await SessionClient.open(worker, 'alice-key'),
      await SessionClient.open(worker, 'bob-key'),
      await SessionClient.open(worker, 'alice-key'),
    ];
    await alice.subscribe();
    await bob.subscribe();

    await bob.call('rename_board');
    await arrived();

    expect(alice.told).toEqual([expect.objectContaining({ method: UPDATED, params: { uri: BOARD } })]);
    expect(methodsOf(bob.told)).toEqual([UPDATED]);
    expect(carol.told).toEqual([]);

    await bob.call('add_board');
    await arrived();

    for (const { told } of [alice, bob, carol]) expect(told.at(-1)?.method).toBe(LIST_CHANGED);
    expect(methodsOf(bob.told)).toEqual([UPDATED, LIST_CHANGED]);
  });

  it('is told on the listening stream of another isolate', async () => {
    const worker = startPlatform(newIsolate());
    const told = await listen(newIsolate());
    const toldUpdatesOnly = await listen(newIsolate(), streams, false);
    const bob = await SessionClient.open(worker, 'bob-key');

    await bob.call('rename_board');
    await bob.call('add_board');
    await arrived();

    expect(methodsOf(told)).toEqual([UPDATED, LIST_CHANGED]);
    expect(methodsOf(toldUpdatesOnly)).toEqual([UPDATED]);
  });

  it('of a live resource is told by its store alone, once to each client that follows it', async () => {
    const worker = startPlatform(newIsolate());
    const clients = [await SessionClient.open(worker, 'alice-key'), await SessionClient.open(worker, 'bob-key')];
    for (const client of clients) await client.request('resources/subscribe', { uri: 'desk://visitors' });
    const askedBefore = hub.requests.length;

    await clients[0].call('count_visitor');
    await arrived();

    for (const { told } of clients) expect(methodsOf(told)).toEqual([UPDATED]);
    expect(hub.requests.length).toBe(askedBefore);
  });

  it('stays there without `notifications`', async () => {
    const worker = startPlatform(newIsolate({ notifications: undefined }));
    const alice = await SessionClient.open(worker, 'alice-key');
    const bob = await SessionClient.open(worker, 'bob-key');
    await alice.subscribe();

    await bob.call('rename_board');
    await arrived();

    expect(alice.told).toEqual([]);
  });
});

describe('a change in a request without a session', () => {
  it.each([
    ['createEdgeMcp()', () => newIsolate()],
    ['a decorated server', decoratedWorker],
  ])('is told to sessions, and once on the stream of its own isolate, with %s', async (_label, build) => {
    const worker = startPlatform(build());
    const alice = await SessionClient.open(worker, 'alice-key');
    await alice.subscribe();
    const told = await listen(worker);

    await sendWithoutSession(worker, 'tools/call', { name: 'rename_board', arguments: {} });
    await sendWithoutSession(worker, 'tools/call', { name: 'add_board', arguments: {} });
    await arrived();

    expect(methodsOf(alice.told)).toEqual([UPDATED, LIST_CHANGED]);
    expect(methodsOf(told)).toEqual([UPDATED, LIST_CHANGED]);
  });
});

it('a change is on its way to the hub for as long as the platform is told that the call goes on', async () => {
  const worker = startPlatform(newIsolate());
  let takeIt: () => void = () => undefined;
  const isTaken = new Promise<void>((resolve) => (takeIt = resolve));
  const answersLate = async () => isTaken.then(() => new Response(null, { status: 204 }));
  jest.spyOn(HubDurableObject.prototype, 'fetch').mockImplementation(answersLate);
  const goingOn = new Set<Promise<unknown>>();
  const waitUntil = (work: Promise<unknown>) => {
    goingOn.add(work);
    void work.finally(() => goingOn.delete(work));
  };

  const answer = await sendWithoutSession(worker, 'tools/call', { name: 'rename_board', arguments: {} }, { waitUntil });
  await answer.text();
  await arrived();
  expect(goingOn.size).toBeGreaterThan(0);

  takeIt();
  await arrived();
  expect(goingOn.size).toBe(0);
});

describe('the connection of a stream to the hub', () => {
  it('ends with the stream', async () => {
    const worker = startPlatform(newIsolate());
    const alice = await SessionClient.open(worker, 'alice-key');
    const closed = new AbortController();
    await listen(worker, closed);
    expect(hub.openSockets()).toHaveLength(2);

    alice.stream.abort();
    closed.abort();
    await arrived();

    expect(hub.openSockets()).toEqual([]);
  });

  it('is made again when the hub restarted, and the stream stays open meanwhile', async () => {
    const worker = startPlatform(newIsolate());
    const alice = await SessionClient.open(worker, 'alice-key');
    await alice.subscribe();

    hub.evict();
    await arrived(1_200);
    const bob = await SessionClient.open(worker, 'bob-key');
    await bob.call('rename_board');
    await arrived();

    expect(methodsOf(alice.told)).toEqual([UPDATED]);
  });

  it('does not keep a stream from opening, nor a call from its answer, while the hub is not reached', async () => {
    const worker = startPlatform(newIsolate());
    hub.isDown = true;

    const alice = await SessionClient.open(worker, 'alice-key');
    await alice.subscribe();
    const answer = await alice.call('rename_board');
    await arrived();

    expect(answer).toMatchObject({ structuredContent: { renamed: true } });
    expect(methodsOf(alice.told)).toEqual([UPDATED]);
  });
});

it('a Worker with `notifications` and without the binding of its hub refuses to serve', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const worker = startPlatform(newIsolate());
  delete env['FRONTMCP_HUB'];

  const response = await sendWithoutSession(worker, 'tools/list', {});

  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ code: 'NOTIFICATION_HUB_UNAVAILABLE' });
});
