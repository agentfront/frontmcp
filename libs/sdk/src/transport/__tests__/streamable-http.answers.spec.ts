/**
 * Over Streamable HTTP a client answers what the server asks it with a POST that carries a JSON-RPC response, which the
 * server takes with 202: the roots of `NotificationService.listRoots()` arrive that way. An answer counts once, for a
 * question that waits for it on the connection of the session it is sent in. A question that belongs to a request of the
 * client goes out on the stream of that request, any other on the stream the client keeps open with GET.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { z } from '@frontmcp/lazy-zod';
import { ListRootsRequestSchema, type Root } from '@frontmcp/protocol';
import { Client, StreamableHTTPClientTransport } from '@frontmcp/protocol/client';
import { MemoryStorageAdapter } from '@frontmcp/utils';

import {
  Agent,
  AgentContext,
  App,
  LogLevel,
  Plugin,
  Prompt,
  PromptContext,
  Resource,
  ResourceContext,
  Tool,
  ToolContext,
  type FlowCtxOf,
  type FrontMcpConfigInput,
} from '../../common';
import { ElicitationResultHook } from '../../elicitation/hooks/elicitation.hooks';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import {
  loadStreamableHttpTransport,
  TransportStreamableHttpAdapter,
} from '../adapters/transport.streamable-http.adapter';

const FIRST = 'file:///workspace/first';
const SECOND = 'file:///workspace/second';

/** The roots of the client that calls what runs. */
async function urisFor({ scope, authInfo }: Pick<ToolContext, 'scope' | 'authInfo'>): Promise<string[]> {
  return (await scope.notifications.listRoots(authInfo.sessionId ?? '', { authInfo })).map(({ uri }) => uri);
}

@Tool({ name: 'read_roots', inputSchema: {} })
class ReadRootsTool extends ToolContext {
  async execute() {
    return { uris: await urisFor(this) };
  }
}

@Agent({
  name: 'root_reader',
  inputSchema: {},
  llm: { adapter: { completion: async () => ({ content: 'done', finishReason: 'stop' as const }) } },
})
class RootReaderAgent extends AgentContext {
  override async execute(_input: Record<string, never>) {
    return { uris: await urisFor(this) };
  }
}

@Resource({ name: 'roots', uri: 'workspace://roots', mimeType: 'application/json' })
class RootsResource extends ResourceContext {
  async execute(uri: string) {
    return { contents: [{ uri, text: JSON.stringify(await urisFor(this)) }] };
  }
}

@Prompt({ name: 'roots', arguments: [] })
class RootsPrompt extends PromptContext {
  async execute() {
    const text = JSON.stringify(await urisFor(this));
    return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] };
  }
}

/** What the tools below wait for before they ask, and what tells that they run. */
let whenReleased: Promise<void> = Promise.resolve();
let running: () => void = () => undefined;

@Tool({ name: 'read_roots_when_released', inputSchema: {} })
class ReadRootsWhenReleasedTool extends ToolContext {
  async execute() {
    running();
    await whenReleased;
    return { uris: await urisFor(this) };
  }
}

/** What `read_roots_later` reads after its answer. */
let later: Promise<Root[]> = Promise.resolve([]);

@Tool({ name: 'read_roots_later', inputSchema: {} })
class ReadRootsLaterTool extends ToolContext {
  async execute() {
    const { authInfo, scope } = this;
    later = new Promise((resolve) => setTimeout(resolve, 200)).then(() =>
      scope.notifications.listRoots(authInfo.sessionId ?? '', { authInfo }),
    );
    return { asked: true };
  }
}

@Tool({ name: 'read_roots_unawaited', inputSchema: {} })
class ReadRootsUnawaitedTool extends ToolContext {
  async execute() {
    const { authInfo, scope } = this;
    later = scope.notifications.listRoots(authInfo.sessionId ?? '', { authInfo, timeout: 200 });
    return { asked: true };
  }
}

/** How the last `confirm` ended. */
let confirmed: { status: unknown } | undefined;

@Tool({ name: 'confirm', inputSchema: {} })
class ConfirmTool extends ToolContext {
  async execute() {
    try {
      confirmed = { status: (await this.elicit('Go on?', z.object({ sure: z.boolean() }))).status };
    } catch (error) {
      confirmed = { status: (error as { code?: unknown }).code };
    }
    return confirmed;
  }
}

@Tool({ name: 'confirm_again', inputSchema: {} })
class ConfirmAgainTool extends ToolContext {
  async execute() {
    const ask = async () => (await this.elicit('Go on?', z.object({ sure: z.boolean() }))).status;
    return { status: await ask().catch(ask) };
  }
}

@Tool({ name: 'count_twice', inputSchema: {} })
class CountTwiceTool extends ToolContext {
  async execute() {
    const ask = async () =>
      (await this.elicit('How many?', z.object({ count: z.number() }), { elicitationId: 'count' })).content?.count;
    return { counts: [await ask(), await ask()] };
  }
}

/** Whether each answer to an elicitation was handed to a tool that waits for it. */
const results: Array<{ handled?: boolean }> = [];

@Plugin({ name: 'results' })
class ResultsPlugin {
  @ElicitationResultHook.Did('finalize')
  async afterResult({ state }: FlowCtxOf<'elicitation:result'>) {
    results.push({ handled: state.handled });
  }
}

@App({
  id: 'workspace',
  name: 'Workspace',
  tools: [
    ReadRootsTool,
    ReadRootsWhenReleasedTool,
    ReadRootsLaterTool,
    ReadRootsUnawaitedTool,
    ConfirmTool,
    ConfirmAgainTool,
    CountTwiceTool,
  ],
  agents: [RootReaderAgent],
  resources: [RootsResource],
  prompts: [RootsPrompt],
})
class WorkspaceApp {}

const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const PROTOCOL_VERSION = '2025-06-18';

interface Question {
  id: number;
  method: string;
}

interface CallAnswer {
  result: { structuredContent: Record<string, unknown> };
}

const servers: http.Server[] = [];
let url: string;
/** The server that keeps the events of its streams for a client that resumes them. */
let resumableUrl: string;
/** Settles when the server is done with the stream of the request it got last. */
let lastStreamClosed: Promise<unknown> = Promise.resolve();
const leaving: Array<() => unknown> = [];

async function listenWith(config: Partial<FrontMcpConfigInput> = {}): Promise<string> {
  const handler = (await FrontMcpInstance.createHandler({
    info: { name: 'answers', version: '1.0.0' },
    apps: [WorkspaceApp],
    plugins: [ResultsPlugin],
    elicitation: { enabled: true },
    logging: { level: LogLevel.Off },
    ...config,
  } as FrontMcpConfigInput)) as http.RequestListener;
  const server = http.createServer((request, response) => {
    lastStreamClosed = new Promise((resolve) => response.once('close', () => setTimeout(resolve, 20)));
    handler(request, response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

beforeAll(async () => {
  url = await listenWith();
  resumableUrl = await listenWith({ transport: { eventStore: { enabled: true, provider: 'memory' } } });
});

afterEach(async () => {
  for (const leave of leaving.splice(0)) await leave();
});

afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** The messages of an event stream, one after another. `onEventId` gets the id of each event, to resume it from there. */
async function* messagesOf(
  stream: Response,
  onEventId?: (eventId: string) => void,
): AsyncGenerator<Record<string, unknown>> {
  if (!stream.body) return;
  let rest = '';
  for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) {
      if (line.startsWith('id: ')) onEventId?.(line.slice(4));
      if (line.startsWith('data: {')) yield JSON.parse(line.slice(6));
    }
  }
}

/** A client that declares `roots`, and answers the server's questions only when the test says so. */
async function openSession(protocolVersion = PROTOCOL_VERSION, serverUrl = url) {
  const post = async (message: object, headers: Record<string, string> = {}, signal?: AbortSignal) =>
    fetch(serverUrl, {
      method: 'POST',
      headers: { ...JSON_HEADERS, ...headers },
      body: JSON.stringify(message),
      signal,
    });
  const opened = await post({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion,
      capabilities: { roots: { listChanged: true }, elicitation: {} },
      clientInfo: { name: 'workspace-client', version: '1.0.0' },
    },
  });
  await opened.text();
  const inSession = {
    'mcp-session-id': opened.headers.get('mcp-session-id') ?? '',
    'mcp-protocol-version': protocolVersion,
  };
  await (await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, inSession)).text();

  let calls = 1;
  return {
    /**
     * Opens the stream on which the server sends what belongs to no request, and gives its messages. With the id of an
     * event it is the stream of that event, from there on.
     */
    listen: async (lastEventId?: string) => {
      const leave = new AbortController();
      leaving.push(() => leave.abort());
      const headers = { ...JSON_HEADERS, ...inSession, ...(lastEventId && { 'last-event-id': lastEventId }) };
      return messagesOf(await fetch(serverUrl, { headers, signal: leave.signal }));
    },
    /** Ends the session. */
    leave: async () =>
      (await fetch(serverUrl, { method: 'DELETE', headers: { ...JSON_HEADERS, ...inSession } })).status,
    /** Sends a JSON-RPC response, and gives what the server says to it. */
    answer: async (id: unknown, reply: object, headers: Record<string, string> = inSession) => {
      const response = await post({ jsonrpc: '2.0', id, ...reply }, headers);
      return { status: response.status, body: await response.text() };
    },
    /** Sends several messages in one body, and gives the status they are answered with. */
    batch: async (...messages: object[]) => {
      const response = await post(messages, inSession);
      await response.text();
      return response.status;
    },
    /** The messages of a request: what the server asks for it, then its result. */
    request: async (method: string, params: object) =>
      messagesOf(await post({ jsonrpc: '2.0', id: ++calls, method, params }, inSession)),
    async call(name: string) {
      return this.request('tools/call', { name, arguments: {} });
    },
    /** Calls a tool that waits until it is released, and drops the stream of the call. Gives the id of its last event. */
    async callAndDropStream(name: string) {
      const [leave, isRunning] = [new AbortController(), new Promise<void>((resolve) => (running = resolve))];
      const message = { jsonrpc: '2.0', id: ++calls, method: 'tools/call', params: { name, arguments: {} } };
      const response = await post(message, inSession, leave.signal);
      const closed = lastStreamClosed;
      let lastEventId: string | undefined;
      const reading = messagesOf(response, (eventId) => (lastEventId = eventId)).next();
      await isRunning;
      // A server that keeps the events starts the stream with one to resume from
      while (serverUrl === resumableUrl && !lastEventId) await new Promise((resolve) => setTimeout(resolve, 5));
      leave.abort();
      await reading.catch(() => undefined);
      await closed;
      return lastEventId;
    },
    /** Calls the tool that reads the roots: the question it asks, and the roots it ends with. */
    async readRoots() {
      const messages = await this.call('read_roots');
      const first = (await messages.next()).value as unknown as Question & CallAnswer;
      const urisOf = ({ result }: CallAnswer) => result.structuredContent['uris'];
      return {
        id: first.id,
        method: first.method,
        uris: async () => urisOf(first.result ? first : ((await messages.next()).value as unknown as CallAnswer)),
      };
    },
    rootsChanged: async () =>
      (await post({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }, inSession)).text(),
  };
}

/** Lets the tools that wait go on once the returned function is called. */
function holdTools(): () => void {
  let release: () => void = () => undefined;
  whenReleased = new Promise((resolve) => (release = resolve));
  leaving.push(() => release());
  return release;
}

const roots = (...uris: string[]) => ({ result: { roots: uris.map((uri) => ({ uri })) } });
const TAKEN = { status: 202, body: '' };

describe('the answers of a client over Streamable HTTP', () => {
  it('give a tool the roots of the client that calls it', async () => {
    const client = new Client({ name: 'workspace', version: '1.0.0' }, { capabilities: { roots: {} } });
    client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [{ uri: FIRST }, { uri: SECOND }] }));
    leaving.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));

    const { structuredContent } = await client.callTool({ name: 'read_roots', arguments: {} });

    expect(structuredContent).toEqual({ uris: [FIRST, SECOND] });
  });

  it('count once, for a question that waits, and are all taken alike', async () => {
    const client = await openSession();
    const read = await client.readRoots();
    expect(read.method).toBe('roots/list');

    expect(await client.answer(read.id + 1, roots(SECOND))).toEqual(TAKEN);
    expect(await client.answer(read.id, roots(FIRST))).toEqual(TAKEN);
    expect(await read.uris()).toEqual([FIRST]);
    expect(await client.answer(read.id, roots(SECOND))).toEqual(TAKEN);
    expect(await (await client.readRoots()).uris()).toEqual([FIRST]);

    await client.rootsChanged();
    const again = await client.readRoots();
    expect(again.id).not.toBe(read.id);
    expect(await client.answer(again.id, roots(SECOND))).toEqual(TAKEN);
    expect(await again.uris()).toEqual([SECOND]);
  });

  it.each([
    ['a tool', 'tools/call', { name: 'read_roots', arguments: {} }],
    ['an agent', 'tools/call', { name: 'invoke_root_reader', arguments: {} }],
    ['a resource', 'resources/read', { uri: 'workspace://roots' }],
    ['a prompt', 'prompts/get', { name: 'roots' }],
  ])('are asked for on the stream of the request that runs %s', async (_kind, method, params) => {
    const client = await openSession();
    const messages = await client.request(method, params);

    const question = (await messages.next()).value as unknown as Question;
    expect(question.method).toBe('roots/list');
    expect(await client.answer(question.id, roots(FIRST))).toEqual(TAKEN);

    expect(JSON.stringify((await messages.next()).value?.['result'])).toContain(FIRST);
  });

  it('give the call that asked the roots it asked for, and the next one those after a change', async () => {
    const client = await openSession();
    const read = await client.readRoots();

    await client.rootsChanged();
    await client.answer(read.id, roots(FIRST));
    expect(await read.uris()).toEqual([FIRST]);

    const again = await client.readRoots();
    expect(again.method).toBe('roots/list');
    await client.answer(again.id, roots(SECOND));
    expect(await again.uris()).toEqual([SECOND]);
    expect(await (await client.readRoots()).uris()).toEqual([SECOND]);
  });

  it('may be errors, which end the question', async () => {
    const client = await openSession();
    const read = await client.readRoots();

    expect(await client.answer(read.id, { error: { code: -32603, message: 'No workspace is open' } })).toEqual(TAKEN);

    expect(await read.uris()).toEqual([]);
  });

  it.each([
    [{ code: -32600, message: 'Elicitation not supported' }, 'ELICITATION_NOT_SUPPORTED'],
    [{ code: -32601, message: 'Method not found' }, -32601],
    [{ code: -32603, message: 'No form can be shown' }, -32603],
  ])('may be the error %j to an elicitation, which its tool gets at once', async (error, status) => {
    const client = await openSession();
    const confirm = await client.call('confirm');
    const { id } = (await confirm.next()).value as unknown as Question;

    expect((await client.answer(id, { error })).status).toBe(202);

    expect(((await confirm.next()).value as unknown as CallAnswer).result.structuredContent).toEqual({ status });
  });

  it('count no more for an elicitation that ended with an error', async () => {
    const client = await openSession();
    const confirm = await client.call('confirm');
    const { id } = (await confirm.next()).value as unknown as Question;
    await client.answer(id, { error: { code: -32603, message: 'No form can be shown' } });
    await confirm.next();
    results.length = 0;

    expect((await client.answer(id, { result: { action: 'accept', content: { sure: true } } })).status).toBe(202);

    while (results.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(results).toEqual([{ handled: false }]);
  });

  it('count for the elicitation that follows one that ended with an error, however slow its store deletes', async () => {
    const deleted: Array<Promise<boolean>> = [];
    for (const name of ['delete', 'deleteIfEquals'] as const) {
      const atOnce = MemoryStorageAdapter.prototype[name] as (...args: string[]) => Promise<boolean>;
      const spy = jest.spyOn(MemoryStorageAdapter.prototype, name);
      leaving.push(() => spy.mockRestore());
      spy.mockImplementation(function (this: MemoryStorageAdapter, ...args: string[]) {
        const later = new Promise((resolve) => setTimeout(resolve, 100)).then(() => atOnce.apply(this, args));
        if (args[0].includes('pending')) deleted.push(later);
        return later;
      });
    }
    const client = await openSession();
    const confirm = await client.call('confirm_again');
    const first = (await confirm.next()).value as unknown as Question;
    await client.answer(first.id, { error: { code: -32603, message: 'No form can be shown' } });
    const second = (await confirm.next()).value as unknown as Question;
    expect(second.id).not.toBe(first.id);
    // What the store kept of the first question is gone
    while (deleted.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    await Promise.all(deleted);
    results.length = 0;

    await client.answer(second.id, { result: { action: 'decline' } });

    expect(((await confirm.next()).value as unknown as CallAnswer).result.structuredContent).toEqual({
      status: 'decline',
    });
    while (results.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(results).toEqual([{ handled: true }]);
  });

  it('go to each question of a tool that asks two under one id', async () => {
    results.length = 0;
    const client = await openSession();
    const call = await client.call('count_twice');

    for (const count of [1, 2]) {
      const { id } = (await call.next()).value as unknown as Question;
      await client.answer(id, { result: { action: 'accept', content: { count } } });
    }

    const { result } = (await call.next()).value as unknown as CallAnswer;
    expect(result.structuredContent).toEqual({ counts: [1, 2] });
    while (results.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(results).toEqual([{ handled: true }, { handled: true }]);
  });

  it('go by the question they answer, not by what they hold', async () => {
    const client = await openSession();
    const read = await client.readRoots();

    expect(await client.answer(read.id, { result: { roots: [{ uri: FIRST }], action: 'accept' } })).toEqual(TAKEN);

    expect(await read.uris()).toEqual([FIRST]);
  });

  it('are refused outside a session, and when they are no JSON-RPC responses', async () => {
    const client = await openSession();

    expect((await client.answer(1, roots(FIRST), {})).status).toBe(404);
    expect((await client.answer(1, roots(FIRST), { 'mcp-session-id': 'not-a-session' })).status).toBe(404);
    expect((await client.answer(undefined, roots(FIRST))).status).toBe(400);
    expect((await client.answer(null, roots(FIRST))).status).toBe(400);
    expect((await client.answer(1, {})).status).toBe(400);
  });

  it('count in no batch, which is refused as a whole', async () => {
    const client = await openSession('2025-03-26');
    const read = await client.readRoots();
    const inBatch = { jsonrpc: '2.0', id: read.id, ...roots(SECOND) };

    expect(await client.batch(inBatch)).toBe(400);
    expect(await client.batch({ jsonrpc: '2.0', id: 99, method: 'ping' }, inBatch)).toBe(400);

    expect(await client.answer(read.id, roots(FIRST))).toEqual(TAKEN);
    expect(await read.uris()).toEqual([FIRST]);
  });

  it('come for a question of no open call too, asked on the stream the client keeps open', async () => {
    const client = await openSession();
    const messages = await client.listen();
    // The call is answered before the roots are asked for
    await (await client.call('read_roots_later')).next();

    const { id, method } = (await messages.next()).value as unknown as Question;
    expect(method).toBe('roots/list');
    expect(await client.answer(id, roots(FIRST))).toEqual(TAKEN);

    expect((await later).map(({ uri }) => uri)).toEqual([FIRST]);
  });

  it('come for a question of a call whose stream the client dropped, asked on the one it keeps open', async () => {
    const client = await openSession();
    const messages = await client.listen();
    const release = holdTools();
    await client.callAndDropStream('read_roots_when_released');
    release();

    const { id, method } = (await messages.next()).value as unknown as Question;
    expect(method).toBe('roots/list');
    expect(await client.answer(id, roots(FIRST))).toEqual(TAKEN);
    expect(await (await client.readRoots()).uris()).toEqual([FIRST]);
  });

  it('come for a question on a stream the client resumes', async () => {
    const client = await openSession('2025-11-25', resumableUrl);
    const release = holdTools();
    const lastEventId = await client.callAndDropStream('read_roots_when_released');
    expect(lastEventId).toEqual(expect.any(String));
    release();

    const messages = await client.listen(lastEventId);
    const { id, method } = (await messages.next()).value as unknown as Question;
    expect(method).toBe('roots/list');
    expect(await client.answer(id, roots(FIRST))).toEqual(TAKEN);

    expect(((await messages.next()).value as unknown as CallAnswer).result.structuredContent).toEqual({
      uris: [FIRST],
    });
  });

  it('are waited for no more once the client is told so, also when the call that asked has ended', async () => {
    const client = await openSession();
    const messages = await client.listen();
    const call = await client.call('read_roots_unawaited');
    const { id, method } = (await call.next()).value as unknown as Question;
    expect(method).toBe('roots/list');
    await call.next();

    expect(await later).toEqual([]);

    expect((await messages.next()).value).toMatchObject({
      method: 'notifications/cancelled',
      params: { requestId: id },
    });
  });

  it('are waited for no longer than the session lasts', async () => {
    const client = await openSession();
    const confirm = await client.call('confirm');
    expect(((await confirm.next()).value as unknown as Question).method).toBe('elicitation/create');
    confirmed = undefined;

    expect(await client.leave()).toBeLessThan(300);

    while (!confirmed) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(confirmed).toEqual({ status: -32000 });
  });

  it('are waited for no longer than the connection lasts, also when its session goes on elsewhere', async () => {
    const scope = (
      await FrontMcpInstance.createForGraph({ info: { name: 'answers', version: '1.0.0' }, apps: [WorkspaceApp] })
    ).getScopes()[0];
    const { notifications } = scope;
    await loadStreamableHttpTransport();
    const sessionId = 'workspace-that-moves';
    const key = { type: 'streamable-http' as const, token: '', tokenHash: '', sessionId };
    const connection = new TransportStreamableHttpAdapter(scope as Scope, key, () => undefined, {} as never);
    await connection.ready;
    notifications.setClientCapabilities(sessionId, { roots: {} });
    const server = connection.server as unknown as { _responseHandlers: Map<number, unknown> };

    const read = notifications.listRoots(sessionId);
    expect(server._responseHandlers.size).toBe(1);
    jest.spyOn(console, 'warn').mockImplementationOnce(() => undefined);
    await connection.destroy('the session is served by another node');

    expect(await read).toEqual([]);
    expect(server._responseHandlers.size).toBe(0);
  });

  it('are asked for on each connection under ids of its own', async () => {
    const [one, other] = [await openSession(), await openSession()];
    const [first, second] = [await one.readRoots(), await other.readRoots()];

    expect(first.id).not.toBe(second.id);
    await one.answer(first.id, roots(FIRST));
    await other.answer(second.id, roots(SECOND));
    expect([await first.uris(), await second.uris()]).toEqual([[FIRST], [SECOND]]);
  });

  it('are asked for in one count, whatever the question is', async () => {
    const client = await openSession();
    const confirm = await client.call('confirm');
    const elicitation = (await confirm.next()).value as unknown as Question;
    expect(elicitation.method).toBe('elicitation/create');
    const ids = [elicitation.id];

    for (const uri of [FIRST, SECOND, FIRST]) {
      const read = await client.readRoots();
      ids.push(read.id);
      expect(await client.answer(read.id, roots(uri))).toEqual(TAKEN);
      expect(await read.uris()).toEqual([uri]);
      await client.rootsChanged();
    }

    expect(new Set(ids).size).toBe(4);
    expect((await client.answer(elicitation.id, { result: { action: 'decline' } })).status).toBe(202);
    expect(((await confirm.next()).value as unknown as CallAnswer).result.structuredContent).toEqual({
      status: 'decline',
    });
  });
});
