// The node:http host serves every request without Express (#948, #1582).
import { gzipSync } from 'node:zlib';

import { HttpHostFeatureError } from '../../../errors/transport.errors';
import { sdkHttpHandler } from '../../sdk-http-handler';
import { NodeHttpHostAdapter } from '../node-http.host.adapter';
import { createNodeHttpHost } from '../polyfills/node-http-host';
import { send } from './node-http.host.parity';

const serverOf = (host: NodeHttpHostAdapter): import('node:http').Server =>
  (host as unknown as { listener: { server: import('node:http').Server } }).listener.server;
const portOf = (host: NodeHttpHostAdapter): number => (serverOf(host).address() as { port: number }).port;

const echo = sdkHttpHandler(async (req: { body?: unknown; query?: unknown }, res: { json(body: unknown): void }) => {
  res.json({ body: req.body ?? null, query: req.query ?? null });
});

describe('NodeHttpHostAdapter', () => {
  const hosts: NodeHttpHostAdapter[] = [];

  beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await Promise.all(hosts.splice(0).map((host) => host.stop(0)));
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  async function started(
    register: (host: NodeHttpHostAdapter) => void,
    options?: ConstructorParameters<typeof NodeHttpHostAdapter>[0],
  ): Promise<NodeHttpHostAdapter> {
    const host = new NodeHttpHostAdapter(options);
    register(host);
    await host.start(0, '127.0.0.1');
    hosts.push(host);
    return host;
  }

  it('serves FrontMCP handlers and JSON bodies', async () => {
    const host = await started((h) => h.registerRoute('POST', '/mcp', echo as never));

    const answer = await send(portOf(host), {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json' },
      body: '{"jsonrpc":"2.0"}',
    });
    const missing = await send(portOf(host), { method: 'GET', path: '/nowhere' });

    expect(JSON.parse(answer.body)).toEqual({ body: { jsonrpc: '2.0' }, query: {} });
    expect(missing.status).toBe(404);
  });

  it.each([
    ['a form body', 200, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1' }],
    [
      'a JSON body in another charset',
      415,
      { headers: { 'content-type': 'application/json; charset=latin1' }, body: '{}' },
    ],
    [
      'a compressed JSON body',
      200,
      { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: gzipSync('{"a":1}') },
    ],
    ['a query string', 200, { path: '/mcp?a[b]=1' }],
  ])('answers %s itself', async (_name, status, exchange) => {
    const host = await started((h) => h.registerRoute('POST', '/mcp', echo as never));

    const answer = await send(portOf(host), { method: 'POST', path: '/mcp', ...exchange });

    expect(answer.status).toBe(status);
  });

  it('parses a query string as flat fields', async () => {
    const host = await started((h) => h.registerRoute('POST', '/mcp', echo as never));

    const answer = await send(portOf(host), { method: 'POST', path: '/mcp?a=1&a=2' });

    expect(JSON.parse(answer.body).query).toEqual({ a: ['1', '2'] });
  });

  it('serves a handler of its own, added before or after start', async () => {
    const own = (body: unknown) => ((_req: unknown, res: { json(body: unknown): void }) => res.json(body)) as never;
    const host = await started((h) => h.registerRoute('GET', '/before', own({ before: true })));
    host.registerRoute('GET', '/after', own({ after: true }));

    const before = await send(portOf(host), { method: 'GET', path: '/before' });
    const after = await send(portOf(host), { method: 'GET', path: '/after' });

    expect([JSON.parse(before.body), JSON.parse(after.body)]).toEqual([{ before: true }, { after: true }]);
  });

  it('refuses a path its router cannot read when it is registered after start, and keeps serving', async () => {
    const host = await started((h) => h.registerRoute('POST', '/mcp', echo as never));

    expect(() => host.registerRoute('GET', '/items/(', echo as never)).toThrow(HttpHostFeatureError);
    const answer = await send(portOf(host), {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    expect(answer.status).toBe(200);
  });

  it.each(['/files/*', '/items/:9', '/items/:a$b'])("refuses a path only Express's router matches (%s)", (path) => {
    expect(() => new NodeHttpHostAdapter().registerRoute('GET', path, echo as never)).toThrow(
      /needs Express's router.*@frontmcp\/host-express/,
    );
  });

  it('gives its request listener to a serverless platform', () => {
    const host = new NodeHttpHostAdapter();
    host.registerRoute('POST', '/mcp', echo as never);

    expect(host.getHandler()).toBe(host.getRequestListener());
  });

  it('refuses a Host its listener does not answer to', async () => {
    const host = await started((h) => h.registerRoute('GET', '/mcp', echo as never));

    const answer = await send(portOf(host), { method: 'GET', path: '/mcp', headers: { host: 'evil.example.com' } });

    expect(answer.status).toBe(403);
  });

  it('answers 404 to a target the URL parser cannot read, and keeps serving', async () => {
    const host = await started((h) => h.registerRoute('GET', '/mcp', echo as never));

    const unreadable = await send(portOf(host), { method: 'GET', path: 'http://[/mcp?a=1' });
    const next = await send(portOf(host), { method: 'GET', path: '/mcp' });

    expect(unreadable.status).toBe(404);
    expect(next.status).toBe(200);
  });

  it('answers 500 to a handler that rejects, and keeps serving', async () => {
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const rejects = sdkHttpHandler(async () => {
      throw new Error('the handler failed');
    });
    const host = await started((h) => {
      h.registerRoute('GET', '/route', rejects as never);
      h.registerMiddleware('/middleware', rejects as never);
    });

    const route = await send(portOf(host), { method: 'GET', path: '/route' });
    const middleware = await send(portOf(host), { method: 'GET', path: '/middleware' });
    const next = await send(portOf(host), { method: 'GET', path: '/nowhere' });

    expect({ status: route.status, body: route.body }).toEqual({ status: 500, body: 'Internal Server Error' });
    expect(middleware.status).toBe(500);
    expect(errorLog).toHaveBeenCalledWith('[frontmcp] HTTP request failed:', expect.any(Error));
    expect(next.status).toBe(404);
    errorLog.mockRestore();
  });

  it.each([undefined, 'development'])('never sends a stack trace with NODE_ENV %s', async (nodeEnv) => {
    const env = process.env['NODE_ENV'];
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    if (nodeEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = nodeEnv;
    try {
      const host = await started((h) => {
        h.registerRoute('POST', '/mcp', echo as never);
        h.registerRoute('GET', '/items/:id', echo as never);
        h.registerRoute(
          'GET',
          '/fails',
          sdkHttpHandler(async () => {
            throw new Error('the handler failed');
          }) as never,
        );
      });
      const port = portOf(host);

      const answers = [
        await send(port, {
          method: 'POST',
          path: '/mcp',
          headers: { 'content-type': 'application/json' },
          body: '{not json',
        }),
        await send(port, { method: 'GET', path: '/items/%E0%A4%A' }),
        await send(port, { method: 'GET', path: '/fails' }),
      ];

      expect(answers.map(({ status }) => status)).toEqual([400, 500, 500]);
      for (const { body } of answers) {
        expect(body).not.toMatch(/\bat |node_modules|\.ts:\d|<html/);
      }
    } finally {
      process.env['NODE_ENV'] = env;
      errorLog.mockRestore();
    }
  });

  it('waits 60 seconds for the headers and 300 seconds for a whole request by default', async () => {
    const server = serverOf(await started((h) => h.registerRoute('GET', '/mcp', echo as never)));

    expect({ headersTimeout: server.headersTimeout, requestTimeout: server.requestTimeout }).toEqual({
      headersTimeout: 60_000,
      requestTimeout: 300_000,
    });
  });

  it('takes headersTimeout and requestTimeout from its options', async () => {
    const host = await started((h) => h.registerRoute('GET', '/mcp', echo as never), {
      headersTimeout: 10_000,
      requestTimeout: 0,
    });

    expect(serverOf(host).headersTimeout).toBe(10_000);
    expect(serverOf(host).requestTimeout).toBe(0);
  });

  it('names the loopback addresses it holds, and none once stopped', async () => {
    const host = await started((h) => h.registerRoute('GET', '/mcp', echo as never));

    expect(host.loopbackNames()).toContain('127.0.0.1');
    await host.stop(0);
    expect(host.loopbackNames()).toBeUndefined();
  });

  it('answers a body that is not JSON with a JSON-RPC parse error', async () => {
    const host = await started((h) => h.registerRoute('POST', '/mcp', echo as never));

    const answer = await send(portOf(host), {
      method: 'POST',
      path: '/mcp',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });

    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.body)).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });
  });
});

describe('createNodeHttpHost', () => {
  it('gives the built-in node:http host', () => {
    expect(createNodeHttpHost({})).toBeInstanceOf(NodeHttpHostAdapter);
  });
});
