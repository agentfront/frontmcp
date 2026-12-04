/**
 * On the Express host, `transport.sessions` bounds the Streamable HTTP sessions a server holds: a session unused for
 * `idleTimeoutMs` is released, a new session past `maxSessions` releases the one unused the longest, and an
 * `initialize` the server refuses holds no session. An MCP POST carries its message as `application/json`.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

const calls: string[] = [];

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    calls.push('ping');
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface Server {
  post(body: string, headers?: Record<string, string>): Promise<Answer>;
  open(): Promise<string>;
  ping(sessionId: string): Promise<number>;
  close(): Promise<void>;
}

const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'desk-client', version: '1' } },
});

async function serve(config: Partial<FrontMcpConfigInput> = {}): Promise<Server> {
  const handler = (await FrontMcpInstance.createHandler({
    info: { name: 'session-limits', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    ...config,
  } as FrontMcpConfigInput)) as http.RequestListener;
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const post = (body: string, headers: Record<string, string> = JSON_HEADERS) =>
    new Promise<Answer>((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port, method: 'POST', path: '/', agent: false, headers },
        (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => (text += chunk));
          response.on('end', () =>
            resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }),
          );
        },
      );
      request.on('error', reject);
      request.end(body);
    });

  const inSession = (sessionId: string) => ({
    ...JSON_HEADERS,
    'mcp-session-id': sessionId,
    'mcp-protocol-version': '2025-06-18',
  });

  return {
    post,
    open: async () => {
      const opened = await post(INITIALIZE);
      const sessionId = opened.headers['mcp-session-id'];
      if (typeof sessionId !== 'string') throw new Error(`initialize opened no session: ${opened.status}`);
      await post(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), inSession(sessionId));
      return sessionId;
    },
    ping: async (sessionId) =>
      (await post(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }), inSession(sessionId))).status,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

const servers: Server[] = [];
async function serverWith(config: Partial<FrontMcpConfigInput> = {}): Promise<Server> {
  const server = await serve(config);
  servers.push(server);
  return server;
}

beforeAll(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
  jest.restoreAllMocks();
});

beforeEach(() => (calls.length = 0));

describe('transport.sessions on the Express host', () => {
  it('releases the session unused the longest when a new one passes maxSessions', async () => {
    const server = await serverWith({ transport: { sessions: { maxSessions: 2 } } });
    const first = await server.open();
    const second = await server.open();
    expect(await server.ping(first)).toBe(200);

    const third = await server.open();

    expect([await server.ping(first), await server.ping(second), await server.ping(third)]).toEqual([200, 404, 200]);
  });

  it('holds no session for an initialize it refuses', async () => {
    const server = await serverWith({ transport: { sessions: { maxSessions: 2 } } });
    const first = await server.open();

    for (let attempt = 0; attempt < 5; attempt++) {
      const refused = await server.post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
      expect(refused.status).toBe(400);
    }
    const second = await server.open();

    expect([await server.ping(first), await server.ping(second)]).toEqual([200, 200]);
  });

  it('releases a session that had no request for idleTimeoutMs', async () => {
    const server = await serverWith({ transport: { sessions: { idleTimeoutMs: 1_000 } } });
    const idle = await server.open();
    const busy = await server.open();

    // Sessions are looked over at least once a second
    for (let turn = 0; turn < 4; turn++) {
      await new Promise((resolve) => setTimeout(resolve, 550));
      expect(await server.ping(busy)).toBe(200);
    }

    expect([await server.ping(idle), await server.ping(busy)]).toEqual([404, 200]);
  });

  it('keeps sessions while idleTimeoutMs and maxSessions are off', async () => {
    const server = await serverWith({ transport: { sessions: { idleTimeoutMs: false, maxSessions: false } } });
    const sessions = [await server.open(), await server.open(), await server.open()];

    expect(await Promise.all(sessions.map((sessionId) => server.ping(sessionId)))).toEqual([200, 200, 200]);
  });
});

describe('the Content-Type of an MCP POST on the Express host', () => {
  const FORM_CALL = 'jsonrpc=2.0&id=1&method=tools%2Fcall&params[name]=ping';

  it.each([
    ['text/plain', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ping' } })],
    ['application/x-www-form-urlencoded', FORM_CALL],
  ])('answers 415 to a call sent as %s on a server that serves 2026-07-28 by default', async (contentType, body) => {
    const server = await serverWith({ transport: { defaultProtocolVersion: '2026-07-28' } });

    const answer = await server.post(body, { 'content-type': contentType, accept: 'application/json' });

    expect(answer.status).toBe(415);
    expect(JSON.parse(answer.body)).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32600,
        message: 'Unsupported Media Type: Content-Type must be application/json',
        data: expect.objectContaining({ code: 'UNSUPPORTED_MEDIA_TYPE', errorId: expect.any(String) }),
      },
    });
    expect(calls).toEqual([]);
  });

  it('answers 415 to an initialize sent without a content type', async () => {
    const server = await serverWith();

    const answer = await server.post(INITIALIZE, { accept: 'application/json, text/event-stream' });

    expect(answer.status).toBe(415);
    expect(answer.headers['mcp-session-id']).toBeUndefined();
  });
});
