/**
 * A server that keeps no sessions sends no session id, so in production it serves clients before MCP 2026-07-28 without
 * MCP_SESSION_SECRET: a fetch handler (Next.js, a Worker without `sessions`) and a Node server on 'stateless-api'.
 *
 * Kept in its own file: the key is cached per module registry once an id is encrypted, which would hide the check.
 */
import 'reflect-metadata';

import { createServer, type RequestListener, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';

import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  App,
  LogLevel,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type ServerRequest,
  type ServerResponse,
} from '../../common';
import { type Scope } from '../../scope/scope.instance';
import { runHttpRequestFlowWeb } from '../../transport/web-fetch-handler';
import { type WebStandardMcpPair } from '../../transport/web-standard-mcp';
import { FrontMcpInstance } from '../front-mcp';

jest.setTimeout(30_000);

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { sub: String(this.auth.user.sub), verifiedSessionId: this.context.verifiedSessionId ?? null };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WhoAmITool] })
class DeskApp {}

const STATIC_TOKEN = 's'.repeat(40);
const MCP_URL = 'https://desk.example.com/';

function serverConfig(extra: Partial<FrontMcpConfigInput> = {}): FrontMcpConfigInput {
  return {
    info: { name: 'sessionless-server', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off, enableConsole: false },
    auth: { mode: 'public' },
    ...extra,
  };
}

type Send = (request: Request) => Promise<Response>;

interface Reply {
  status: number;
  sessionId: string | null;
  text: string;
  message: { result?: Record<string, unknown> & { structuredContent?: Record<string, unknown> }; error?: unknown };
}

async function olderClientCall(
  send: Send,
  method: string,
  params: object,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const response = await send(
    new Request(MCP_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );
  const text = await response.text();
  const data = text.split('\n').find((line) => line.startsWith('data: {'));
  return {
    status: response.status,
    sessionId: response.headers.get('mcp-session-id'),
    text,
    message: JSON.parse(data?.slice('data: '.length) ?? text),
  };
}

const initialize = (send: Send, headers?: Record<string, string>) =>
  olderClientCall(
    send,
    'initialize',
    { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'older-client', version: '1.0.0' } },
    headers,
  );
const callWhoAmI = (send: Send, headers?: Record<string, string>) =>
  olderClientCall(send, 'tools/call', { name: 'whoami', arguments: {} }, headers);

describe('a production server without sessions and without MCP_SESSION_SECRET', () => {
  const saved = { nodeEnv: process.env['NODE_ENV'], secret: process.env['MCP_SESSION_SECRET'] };
  const nodeServers: Server[] = [];

  beforeAll(() => {
    process.env['NODE_ENV'] = 'production';
    delete process.env['MCP_SESSION_SECRET'];
  });

  afterAll(async () => {
    await Promise.all(nodeServers.map((server) => new Promise((resolve) => server.close(resolve))));
    for (const [key, value] of [
      ['NODE_ENV', saved.nodeEnv],
      ['MCP_SESSION_SECRET', saved.secret],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const fetchServer = (extra?: Partial<FrontMcpConfigInput>): Promise<Send> =>
    FrontMcpInstance.createFetchHandler(serverConfig(extra));

  async function nodeServer(extra: Partial<FrontMcpConfigInput>): Promise<Send> {
    const listener = (await FrontMcpInstance.createHandler(serverConfig(extra))) as RequestListener;
    const server = createServer(listener);
    nodeServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return async (request) => {
      const url = `http://127.0.0.1:${port}${new URL(request.url).pathname}`;
      const body = request.method === 'POST' ? await request.text() : undefined;
      return fetch(url, { method: request.method, headers: request.headers, body });
    };
  }

  const staticAuth = { mode: 'static', tokens: [STATIC_TOKEN] } as FrontMcpConfigInput['auth'];
  const statelessApi = { protocol: 'stateless-api' } as const;
  const whoRoute = {
    http: {
      routes: [
        {
          method: 'GET',
          path: '/who',
          auth: true,
          handler: (request: ServerRequest, response: ServerResponse) =>
            void response.json({ sub: request.authSession?.user.sub }),
        },
      ],
    },
  } as unknown as Partial<FrontMcpConfigInput>;

  it.each([
    ['a fetch handler', () => fetchServer()],
    [
      'a fetch handler that falls back to the older revisions',
      () => fetchServer({ transport: { defaultProtocolVersion: 'legacy' } }),
    ],
    ["a Node server on 'stateless-api'", () => nodeServer({ transport: statelessApi })],
  ])('%s serves an older client, each call on its own', async (_label, start) => {
    const send = await start();

    const initialized = await initialize(send);
    const first = await callWhoAmI(send);
    const second = await callWhoAmI(send);

    expect(initialized).toMatchObject({
      status: 200,
      sessionId: null,
      message: { result: { serverInfo: { name: 'sessionless-server' } } },
    });
    expect(first).toMatchObject({ status: 200, sessionId: null });
    expect(first.message.result?.structuredContent).toEqual({
      sub: expect.stringMatching(/^anon:/),
      verifiedSessionId: null,
    });
    expect(second.message.result?.structuredContent?.['sub']).not.toBe(
      first.message.result?.structuredContent?.['sub'],
    );
  });

  it.each([
    ['a fetch handler', () => fetchServer({ auth: staticAuth })],
    ["a Node server on 'stateless-api'", () => nodeServer({ auth: staticAuth, transport: statelessApi })],
  ])('%s serves a static-key caller, and still refuses one without the key', async (_label, start) => {
    const send = await start();

    const called = await callWhoAmI(send, { authorization: `Bearer ${STATIC_TOKEN}` });
    const refused = await callWhoAmI(send);

    expect(called.message.result?.structuredContent?.['sub']).toMatch(/^static:/);
    expect(refused.status).toBe(401);
  });

  it.each([
    ['a fetch handler', () => fetchServer({ ...whoRoute, auth: staticAuth })],
    ["a Node server on 'stateless-api'", () => nodeServer({ ...whoRoute, auth: staticAuth, transport: statelessApi })],
  ])('%s verifies the caller of a route with auth: true', async (_label, start) => {
    const send = await start();
    const headers = { authorization: `Bearer ${STATIC_TOKEN}` };

    const answered = await send(new Request(`${MCP_URL}who`, { headers }));
    const refused = await send(new Request(`${MCP_URL}who`));

    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ sub: expect.stringMatching(/^static:/) });
    expect(refused.status).toBe(401);
  });

  it('a fetch handler never takes a session id it is sent for a verified session', async () => {
    const called = await callWhoAmI(await fetchServer(), { 'mcp-session-id': 'an-id-it-never-issued' });

    expect(called.status).toBe(200);
    expect(called.message.result?.structuredContent?.['verifiedSessionId']).toBeNull();
  });

  it("a session's host still needs the secret", async () => {
    const { instance } = await createTestFetchServer(serverConfig());
    const scope = instance.getScopes()[0] as Scope;
    const persistent = { transport: { handleRequest: jest.fn() } } as unknown as WebStandardMcpPair;

    const refused = await initialize(async (request) => {
      const response = await runHttpRequestFlowWeb(scope, request, { persistent });
      return response ?? new Response('{}', { status: 404 });
    });

    expect(refused.status).toBe(500);
    expect(refused.text).toContain('SESSION_SECRET_REQUIRED');
  });

  it('with the secret, a fetch handler knows the caller of a session of another instance by its id', async () => {
    process.env['MCP_SESSION_SECRET'] = 'a-secret-of-both-instances-of-32-bytes';
    const sessions = await nodeServer({});
    const { sessionId } = await initialize(sessions);
    const headers = { 'mcp-session-id': String(sessionId) };
    const subOf = async (send: Send) => (await callWhoAmI(send, headers)).message.result?.structuredContent?.['sub'];
    const handler = await fetchServer();

    const sub = await subOf(sessions);

    expect(sub).toMatch(/^anon:/);
    expect([await subOf(handler), await subOf(handler)]).toEqual([sub, sub]);
  });
});
