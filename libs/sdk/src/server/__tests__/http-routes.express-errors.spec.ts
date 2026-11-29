/**
 * On the Express host, a route the server mounts beside the MCP endpoint (`http.routes`) answers an
 * `Mcp-Session-Id` the request context refuses with 400, as the MCP endpoint does, and a handler that
 * fails with 500. The server keeps answering after both.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { App, LogLevel, Tool, ToolContext, type ServerRequest, type ServerResponse } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

@Tool({ name: 'noop', inputSchema: {} })
class NoopTool extends ToolContext {
  async execute() {
    return {};
  }
}

@App({ id: 'routes', name: 'Routes', tools: [NoopTool] })
class RoutesApp {}

const answersOk = (_req: ServerRequest, res: ServerResponse) => {
  res.status(200).json({ ok: true });
};

type Answer = { status: number; body: string };

describe('http.routes on the Express host: error answers', () => {
  let server: http.Server;
  let errorLog: jest.SpyInstance;

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = (await FrontMcpInstance.createHandler({
      info: { name: 'express-route-errors', version: '1.0.0' },
      apps: [RoutesApp],
      logging: { level: LogLevel.Off },
      http: {
        routes: [
          { method: 'GET', path: '/status', handler: answersOk },
          { method: 'GET', path: '/account', auth: true, handler: answersOk },
          {
            method: 'GET',
            path: '/fails',
            handler: async () => {
              throw new TypeError('the route failed');
            },
          },
        ],
      },
    })) as http.RequestListener;
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    jest.restoreAllMocks();
  });

  function get(path: string, headers: Record<string, string> = {}): Promise<Answer> {
    const { port } = server.address() as AddressInfo;
    return new Promise((resolve, reject) => {
      const request = http.get(
        { host: '127.0.0.1', port, path, agent: false, headers: { host: `localhost:${port}`, ...headers } },
        (response) => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => (body += chunk));
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
        },
      );
      request.on('error', reject);
    });
  }

  it.each(['/status', '/account'])(
    'answers %s with 400 when the request context refuses its Mcp-Session-Id',
    async (path) => {
      const answer = await get(path, { 'mcp-session-id': 'not a session id' });

      expect(answer.status).toBe(400);
      expect(JSON.parse(answer.body)).toEqual({ error: expect.stringContaining('Session ID') });
    },
  );

  it('answers 400 to a session id longer than the request context takes', async () => {
    expect((await get('/status', { 'mcp-session-id': 'a'.repeat(2049) })).status).toBe(400);
  });

  it('answers a route whose handler fails with 500, without the error', async () => {
    expect(await get('/fails')).toEqual({ status: 500, body: 'Internal Server Error' });
    expect(errorLog).toHaveBeenCalled();
  });

  it('keeps answering after a refused request and a failed handler', async () => {
    expect(await get('/status')).toEqual({ status: 200, body: '{"ok":true}' });
  });
});
