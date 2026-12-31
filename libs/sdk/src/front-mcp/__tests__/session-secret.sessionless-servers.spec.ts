/**
 * A server that keeps no sessions sends no session id, so in production it serves clients before MCP 2026-07-28 without
 * MCP_SESSION_SECRET: a fetch handler (Next.js, a Worker without `sessions`) and a Node server on 'stateless-api'.
 *
 * Kept in its own file: the key is cached per module registry once an id is encrypted, which would hide the check.
 */
import 'reflect-metadata';

import { createServer, type RequestListener, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { openHostedSession } from '../../transport/hosted-session';
import { FrontMcpInstance } from '../front-mcp';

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
    return (request) =>
      request.text().then((body) =>
        fetch(`http://127.0.0.1:${port}${new URL(request.url).pathname}`, {
          method: request.method,
          headers: request.headers,
          ...(body && { body }),
        }),
      );
  }

  const staticAuth = { mode: 'static', tokens: [STATIC_TOKEN] } as FrontMcpConfigInput['auth'];
  const statelessApi = { protocol: 'stateless-api' } as const;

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
    ['a fetch handler', (extra: Partial<FrontMcpConfigInput>) => fetchServer(extra)],
    [
      "a Node server on 'stateless-api'",
      (extra: Partial<FrontMcpConfigInput>) => nodeServer({ ...extra, transport: statelessApi }),
    ],
    [
      'a Node server that falls back to MCP 2026-07-28',
      (extra: Partial<FrontMcpConfigInput>) =>
        nodeServer({ ...extra, transport: { defaultProtocolVersion: '2026-07-28' } }),
    ],
  ])('%s asks the caller of a route with `auth: true` for a token', async (_label, start) => {
    const report = {
      method: 'GET' as const,
      path: '/report',
      auth: true,
      handler: (_request: unknown, response: { json(body: unknown): void }) => response.json({ ok: true }),
    };
    const routes = [report] as unknown as NonNullable<FrontMcpConfigInput['http']>['routes'];
    const askReport = async (send: Send, headers: Record<string, string> = {}) =>
      (await send(new Request(`${MCP_URL}report`, { headers }))).status;

    const anonymousServer = await start({ http: { routes } });
    const keyServer = await start({ http: { routes }, auth: staticAuth });

    expect(await askReport(anonymousServer)).toBe(401);
    expect(await askReport(keyServer)).toBe(401);
    expect(await askReport(keyServer, { authorization: `Bearer ${STATIC_TOKEN}` })).toBe(200);
  });

  it('a Node server that falls back to MCP 2026-07-28 refuses an older client as its /readyz says', async () => {
    const send = await nodeServer({
      transport: { defaultProtocolVersion: '2026-07-28' },
      health: { includeDetails: true },
    });

    const statuses = [(await initialize(send)).status, (await callWhoAmI(send)).status];
    const current = await olderClientCall(
      send,
      'server/discover',
      {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' },
    );
    const readiness = await (await send(new Request(`${MCP_URL}readyz`))).json();

    expect(statuses).toEqual([500, 500]);
    expect(current.status).toBe(200);
    expect(readiness).toMatchObject({
      status: 'ready',
      probes: { 'session-secret': { status: 'degraded', error: expect.stringContaining('from initialize on') } },
    });
  });

  it('a fetch handler never takes a session id it is sent for a verified session', async () => {
    const called = await callWhoAmI(await fetchServer(), { 'mcp-session-id': 'an-id-it-never-issued' });

    expect(called.status).toBe(200);
    expect(called.message.result?.structuredContent?.['verifiedSessionId']).toBeNull();
  });

  it.each([
    ['its own', undefined],
    ["the one of 'stateless-api'", { protocol: 'stateless-api' as const }],
  ])('a fetch handler whose sessions have a host still needs the secret, on %s protocol', async (_label, transport) => {
    const open = jest.fn(async () => new Response(null, { status: 200 }));
    const send: Send = await FrontMcpInstance.createFetchHandler(serverConfig({ transport }), {
      sessionRouter: async () => openHostedSession(open),
    });

    const refused = await initialize(send);

    expect(refused.status).toBe(500);
    expect(refused.text).toContain('SESSION_SECRET_REQUIRED');
    expect(open).not.toHaveBeenCalled();
  });
});
