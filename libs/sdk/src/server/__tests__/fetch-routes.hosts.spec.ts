// A web-standard route (`fetch: (request) => Response`, #1583) answers the same on the node:http host, the Express
// app and the fetch handler, behind the same Host check, CORS, security headers, auth and IP filter.
import * as http from 'node:http';
import { gzipSync } from 'node:zlib';

import 'reflect-metadata';

import { expressHost } from '@frontmcp/host-express';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput, type HttpRouteConfig } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type FetchHandlerCtx } from '../../transport/web-fetch-handler';
import { NodeHttpHostAdapter } from '../adapters/node-http.host.adapter';
import { registerCustomHttpRoutes } from '../custom-routes.helper';

@Tool({ name: 'noop', inputSchema: {} })
class NoopTool extends ToolContext {
  async execute() {
    return {};
  }
}

@App({ id: 'web', name: 'Web', tools: [NoopTool] })
class WebApp {}

const HOST = 'good.example';
const ORIGIN = 'https://app.example';
const BODY_LIMIT = 64;

let releaseEvents: () => void = () => undefined;

function eventStream(): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode('data: first\n\n'));
      await new Promise<void>((resolve) => (releaseEvents = resolve));
      controller.enqueue(encoder.encode('data: second\n\n'));
      controller.close();
    },
  });
}

const routes: HttpRouteConfig[] = [
  { method: 'GET', path: '/web/status', fetch: () => Response.json({ ok: true }) },
  {
    method: 'GET',
    path: '/web/files/:id',
    fetch: (request, { params }) => Response.json({ id: params['id'], url: request.url }),
  },
  {
    method: 'POST',
    path: '/web/echo',
    fetch: (request) =>
      new Response(request.body, { headers: { 'content-type': request.headers.get('content-type') ?? '' } }),
  },
  { method: 'POST', path: '/web/json', fetch: async (request) => Response.json({ received: await request.json() }) },
  {
    method: 'POST',
    path: '/web/size',
    fetch: async (request) => Response.json({ size: (await request.arrayBuffer()).byteLength }),
  },
  { method: 'GET', path: '/web/text', fetch: () => new Response('plain text') },
  {
    method: 'GET',
    path: '/web/events',
    fetch: () => new Response(eventStream(), { headers: { 'content-type': 'text/event-stream' } }),
  },
  {
    method: 'GET',
    path: '/web/cookies',
    fetch: () => {
      const headers = new Headers();
      headers.append('set-cookie', 'a=1');
      headers.append('set-cookie', 'b=2');
      return new Response(null, { status: 204, headers });
    },
  },
  {
    method: 'GET',
    path: '/web/whoami',
    auth: true,
    allowAnonymous: true,
    fetch: (_request, { authSession }) => Response.json({ hasAuthSession: Boolean(authSession) }),
  },
  { method: 'GET', path: '/web/private', auth: true, fetch: () => Response.json({ secret: true }) },
];

function configWith(options: Partial<FrontMcpConfigInput> = {}): FrontMcpConfigInput {
  return {
    info: { name: 'web-routes', version: '1.0.0' },
    apps: [WebApp],
    logging: { level: LogLevel.Off },
    auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
    http: {
      routes,
      bodyLimit: BODY_LIMIT,
      cors: { origin: [ORIGIN] },
      security: { dnsRebindingProtection: { enabled: true, allowedHosts: [HOST] } },
    },
    ...options,
  } as FrontMcpConfigInput;
}

interface Exchange {
  method?: string;
  path: string;
  host?: string;
  headers?: Record<string, string>;
  /** Sent with a Content-Length; an array is sent chunked, one write each. */
  body?: string | string[];
  /** Called with the first chunk of the response body, before the rest is read. */
  onFirstChunk?: (chunk: string) => void;
}

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

type Target = (exchange: Exchange) => Promise<Answer>;

const HOST_NAMES = ['the built-in host', 'the fetch handler', 'the Express host of @frontmcp/host-express'];

function nodeTarget(listener: http.RequestListener): { send: Target; close(): Promise<void> } {
  const server = http.createServer(listener);
  const listening = new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const send: Target = async (exchange) => {
    await listening;
    const port = (server.address() as { port: number }).port;
    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = { host: exchange.host ?? HOST, ...exchange.headers };
      if (typeof exchange.body === 'string') headers['content-length'] = Buffer.byteLength(exchange.body);
      const request = http.request(
        { host: '127.0.0.1', port, method: exchange.method ?? 'GET', path: exchange.path, headers, agent: false },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => {
            if (chunks.length === 0) exchange.onFirstChunk?.(chunk.toString('utf8'));
            chunks.push(chunk);
          });
          response.on('error', reject);
          response.on('end', () =>
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      request.on('error', reject);
      for (const chunk of [exchange.body ?? []].flat()) request.write(chunk);
      request.end();
    });
  };
  return { send, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

function fetchTarget(
  handler: (request: Request, ctx?: FetchHandlerCtx) => Promise<Response>,
  ctx?: FetchHandlerCtx,
): Target {
  return async (exchange) => {
    const body = exchange.body === undefined ? undefined : [exchange.body].flat().join('');
    const request = new Request(`http://${exchange.host ?? HOST}${exchange.path}`, {
      method: exchange.method ?? 'GET',
      headers: exchange.headers,
      body,
    });
    const response = await handler(request, ctx);
    const headers: Answer['headers'] = {};
    response.headers.forEach((value, name) => (headers[name] = value));
    if (response.headers.getSetCookie().length > 0) headers['set-cookie'] = response.headers.getSetCookie();
    const decoder = new TextDecoder();
    let received = '';
    const reader = response.body?.getReader();
    for (let step = await reader?.read(); step && !step.done; step = await reader?.read()) {
      const text = decoder.decode(step.value, { stream: true });
      if (received === '') exchange.onFirstChunk?.(text);
      received += text;
    }
    return { status: response.status, headers, body: received };
  };
}

async function targetsFor(config: FrontMcpConfigInput, ctx?: FetchHandlerCtx) {
  const builtIn = nodeTarget(await FrontMcpInstance.createRequestListener(config));
  const hostExpress = nodeTarget(
    await FrontMcpInstance.createRequestListener({ ...config, http: { ...config.http, hostFactory: expressHost() } }),
  );
  const fetchHandler = await FrontMcpInstance.createFetchHandler(config);
  const targets: Array<[string, Target]> = [
    [HOST_NAMES[0], builtIn.send],
    [HOST_NAMES[1], fetchTarget(fetchHandler, ctx)],
    [HOST_NAMES[2], hostExpress.send],
  ];
  const listeners = [builtIn, hostExpress];
  return { targets, close: () => Promise.all(listeners.map((listener) => listener.close())) };
}

describe('http.routes with fetch on every host (#1583)', () => {
  let targets: Array<[string, Target]>;
  let close: () => Promise<unknown>;

  beforeAll(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    ({ targets, close } = await targetsFor(configWith()));
  });

  afterAll(async () => {
    await close();
    jest.restoreAllMocks();
  });

  const onEachHost = (name: string, check: (send: Target) => Promise<void>) =>
    it.each(HOST_NAMES)(`on %s, ${name}`, (hostName) => check(targets.find(([target]) => target === hostName)![1]));

  onEachHost('answers with the Response, its JSON type and the security headers', async (send) => {
    const answer = await send({ path: '/web/status' });

    expect({
      status: answer.status,
      body: JSON.parse(answer.body),
      type: answer.headers['content-type'],
      nosniff: answer.headers['x-content-type-options'],
      frame: answer.headers['x-frame-options'],
    }).toEqual({ status: 200, body: { ok: true }, type: 'application/json', nosniff: 'nosniff', frame: 'DENY' });
  });

  onEachHost('gives the route its path parameters and the absolute URL', async (send) => {
    const answer = await send({ path: '/web/files/42?v=1' });

    expect(JSON.parse(answer.body)).toEqual({ id: '42', url: `http://${HOST}/web/files/42?v=1` });
  });

  onEachHost('gives the route a name with dots, or with a character its URL encodes', async (send) => {
    const answers = [await send({ path: '/web/files/v1.2..notes' }), await send({ path: '/web/files/%22a%22' })];

    expect(answers.map((answer) => JSON.parse(answer.body))).toEqual([
      { id: 'v1.2..notes', url: `http://${HOST}/web/files/v1.2..notes` },
      { id: '"a"', url: `http://${HOST}/web/files/%22a%22` },
    ]);
  });

  const NODE_HOST_NAMES = HOST_NAMES.filter((name) => name !== 'the fetch handler');

  it.each(NODE_HOST_NAMES)(
    'on %s, gives the route its URL below a FRONTMCP_PUBLIC_URL with a path',
    async (hostName) => {
      const send = targets.find(([target]) => target === hostName)![1];
      process.env['FRONTMCP_PUBLIC_URL'] = 'https://desk.test/api/';
      try {
        const answer = await send({ path: '/web/files/42?v=1' });

        expect(JSON.parse(answer.body)).toEqual({ id: '42', url: 'https://desk.test/api/web/files/42?v=1' });
      } finally {
        delete process.env['FRONTMCP_PUBLIC_URL'];
      }
    },
  );

  it.each(NODE_HOST_NAMES)(
    'on %s, answers 400 to a request line whose path is not the path of its URL',
    async (hostName) => {
      const send = targets.find(([target]) => target === hostName)![1];
      const statuses: number[] = [];
      for (const id of ['.', '%2e', 'a\\b', '"a"']) statuses.push((await send({ path: `/web/files/${id}` })).status);

      expect(statuses).toEqual([400, 400, 400, 200]);
    },
  );

  onEachHost('keeps the Response type instead of the JSON default', async (send) => {
    const answer = await send({ path: '/web/text' });

    expect({ type: answer.headers['content-type'], body: answer.body }).toEqual({
      type: 'text/plain;charset=UTF-8',
      body: 'plain text',
    });
  });

  onEachHost('streams the Response body as it is written', async (send) => {
    const firstChunks: string[] = [];

    const answer = await send({
      path: '/web/events',
      onFirstChunk: (chunk) => {
        firstChunks.push(chunk);
        releaseEvents();
      },
    });

    expect({ firstChunks, body: answer.body }).toEqual({
      firstChunks: ['data: first\n\n'],
      body: 'data: first\n\ndata: second\n\n',
    });
  });

  onEachHost('streams a body back, sent with a length or chunked', async (send) => {
    const headers = { 'content-type': 'application/octet-stream' };
    const withLength = await send({ method: 'POST', path: '/web/echo', headers, body: 'bytes as sent' });
    const chunked = await send({ method: 'POST', path: '/web/echo', headers, body: ['one ', 'two ', 'three'] });

    expect([withLength.body, chunked.body]).toEqual(['bytes as sent', 'one two three']);
  });

  onEachHost('reads a JSON body the host already parsed', async (send) => {
    const answer = await send({
      method: 'POST',
      path: '/web/json',
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}',
    });

    expect(JSON.parse(answer.body)).toEqual({ received: { a: 1 } });
  });

  onEachHost('answers 413 to a body over http.bodyLimit, declared or found while the route reads it', async (send) => {
    const headers = { 'content-type': 'application/octet-stream' };
    const tooLong = 'x'.repeat(BODY_LIMIT + 1);
    const declared = await send({ method: 'POST', path: '/web/size', headers, body: tooLong });
    const chunked = await send({
      method: 'POST',
      path: '/web/size',
      headers,
      body: [tooLong.slice(0, 40), tooLong.slice(40)],
    });
    const withinLimit = await send({
      method: 'POST',
      path: '/web/size',
      headers,
      body: ['x'.repeat(40), 'x'.repeat(24)],
    });

    expect([declared.status, chunked.status, JSON.parse(withinLimit.body)]).toEqual([413, 413, { size: BODY_LIMIT }]);
    expect(JSON.parse(chunked.body)).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: expect.objectContaining({ message: 'Payload Too Large' }),
    });
  });

  onEachHost('sends each Set-Cookie on its own', async (send) => {
    const answer = await send({ path: '/web/cookies' });

    expect({ status: answer.status, cookies: answer.headers['set-cookie'] }).toEqual({
      status: 204,
      cookies: ['a=1', 'b=2'],
    });
  });

  onEachHost('sends the CORS headers to an allowed origin', async (send) => {
    const answer = await send({ path: '/web/status', headers: { origin: ORIGIN } });

    expect(answer.headers['access-control-allow-origin']).toBe(ORIGIN);
  });

  onEachHost('refuses a Host it does not answer to before the route runs', async (send) => {
    const answer = await send({ path: '/web/status', host: 'evil.example' });

    expect(answer.status).toBe(403);
  });

  onEachHost('runs an auth: true route behind session:verify', async (send) => {
    const anonymous = await send({ path: '/web/private' });
    const admitted = await send({ path: '/web/whoami' });

    expect({ refused: anonymous.status, admitted: JSON.parse(admitted.body) }).toEqual({
      refused: 401,
      admitted: { hasAuthSession: true },
    });
  });

  it('refuses a route from a client the IP filter denies, on every host', async () => {
    const denied = await targetsFor(
      configWith({ throttle: { enabled: true, ipFilter: { denyList: ['127.0.0.1', '203.0.113.7'] } } }),
      { remoteAddr: { hostname: '203.0.113.7' } },
    );
    try {
      const statuses = await Promise.all(denied.targets.map(([, send]) => send({ path: '/web/status' })));

      expect(statuses.map((answer) => answer.status)).toEqual([403, 403, 403]);
    } finally {
      await denied.close();
    }
  });
});

describe('a fetch route that answers with a compressed body', () => {
  const text = 'hello from upstream '.repeat(20);
  const compressed = gzipSync(text);
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'text/plain',
      'content-encoding': 'gzip',
      'content-length': compressed.length,
    });
    res.end(compressed);
  });
  let targets: Array<[string, Target]>;
  let close: () => Promise<unknown>;

  beforeAll(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/`;
    const compressedRoutes: HttpRouteConfig[] = [
      { method: 'GET', path: '/web/upstream', fetch: () => globalThis.fetch(upstreamUrl) },
      {
        method: 'GET',
        path: '/web/compressed',
        fetch: () => new Response(compressed, { headers: { 'content-encoding': 'gzip' } }),
      },
    ];
    const config = configWith();
    ({ targets, close } = await targetsFor({ ...config, http: { ...config.http, routes: compressedRoutes } }));
  });

  afterAll(async () => {
    await close();
    await new Promise((resolve) => upstream.close(resolve));
    jest.restoreAllMocks();
  });

  const NODE_HOSTS = HOST_NAMES.filter((name) => name !== 'the fetch handler');

  it.each(NODE_HOSTS)('on %s, sends a fetched Response as fetch decoded it, without its encoding', async (hostName) => {
    const send = targets.find(([target]) => target === hostName)![1];

    const answer = await send({ path: '/web/upstream' });

    expect({
      encoding: answer.headers['content-encoding'],
      length: answer.headers['content-length'],
      body: answer.body,
    }).toEqual({ encoding: undefined, length: undefined, body: text });
  });

  it.each(NODE_HOSTS)('on %s, keeps the encoding of a Response the route compressed', async (hostName) => {
    const send = targets.find(([target]) => target === hostName)![1];

    const answer = await send({ path: '/web/compressed', headers: { 'accept-encoding': 'identity' } });

    expect(answer.headers['content-encoding']).toBe('gzip');
  });
});

describe('a fetch route on the node:http host', () => {
  it('is served by the node:http host itself', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const host = new NodeHttpHostAdapter();
    registerCustomHttpRoutes({
      routes: [{ method: 'GET', path: '/web/status', fetch: () => Response.json({ ok: true }) }],
      server: host,
      verifySession: async () => undefined,
      checkClientIp: async () => undefined,
      entryPath: '',
      routeBase: '',
      logger: { info: jest.fn(), verbose: jest.fn() } as never,
    });
    const node = nodeTarget(host.getRequestListener());
    try {
      const answer = await node.send({ path: '/web/status', host: 'localhost' });

      expect(answer.status).toBe(200);
    } finally {
      await node.close();
      jest.restoreAllMocks();
    }
  });
});
