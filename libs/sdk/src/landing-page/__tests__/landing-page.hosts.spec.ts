// `http.landingPage` (#1579): a browser opening the MCP URL gets the page on every host, and an MCP client's
// requests (Streamable HTTP, legacy SSE) get the same answers as on a server without it.
import { createHash } from 'node:crypto';
import * as http from 'node:http';

import 'reflect-metadata';

import { expressHost } from '@frontmcp/host-express';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { createWebFetchHandler } from '../../transport/web-fetch-handler';

@Tool({ name: 'echo', title: 'Echo', description: 'Says <script>alert("x")</script> back', inputSchema: {} })
class EchoTool extends ToolContext {
  async execute() {
    return {};
  }
}

@Tool({ name: 'unlisted', description: 'Not in publicAccess', inputSchema: {} })
class UnlistedTool extends ToolContext {
  async execute() {
    return {};
  }
}

@Tool({ name: 'admins_only', description: 'Guarded', inputSchema: {}, authorities: { guards: [() => false] } })
class AdminsOnlyTool extends ToolContext {
  async execute() {
    return {};
  }
}

@App({ id: 'landing', name: 'Landing', tools: [EchoTool, UnlistedTool, AdminsOnlyTool] })
class LandingApp {}

const HOST = 'localhost';
const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1.0.0' } },
});

function configWith(options: Partial<FrontMcpConfigInput> = {}): FrontMcpConfigInput {
  return {
    info: { name: 'Landing Demo', title: 'Landing <Demo>', version: '1.2.3', websiteUrl: 'https://example.com/docs' },
    registry: { name: 'com.example/landing', description: 'Tools & <b>things</b>' },
    apps: [LandingApp],
    authorities: {},
    logging: { level: LogLevel.Off },
    auth: {
      mode: 'public',
      sessionTtl: 3600,
      anonymousScopes: ['anonymous'],
      publicAccess: { tools: ['echo', 'admins_only'] },
    },
    http: {},
    ...options,
  } as FrontMcpConfigInput;
}

interface Exchange {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

type Target = (exchange: Exchange) => Promise<Answer>;

const isEventStream = (contentType: unknown) => String(contentType ?? '').startsWith('text/event-stream');

function nodeTarget(listener: http.RequestListener): { send: Target; close(): Promise<void> } {
  const server = http.createServer(listener);
  const listening = new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const send: Target = async (exchange) => {
    await listening;
    const port = (server.address() as { port: number }).port;
    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = { host: HOST, ...exchange.headers };
      if (exchange.body !== undefined) headers['content-length'] = Buffer.byteLength(exchange.body);
      const request = http.request(
        { host: '127.0.0.1', port, method: exchange.method ?? 'GET', path: exchange.path, headers, agent: false },
        (response) => {
          const answer = { status: response.statusCode ?? 0, headers: response.headers };
          if (isEventStream(response.headers['content-type'])) {
            response.destroy();
            resolve({ ...answer, body: '' });
            return;
          }
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('error', reject);
          response.on('end', () => resolve({ ...answer, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      request.on('error', reject);
      request.end(exchange.body);
    });
  };
  return {
    send,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function fetchTarget(handler: (request: Request) => Promise<Response>): Target {
  return async (exchange) => {
    const request = new Request(`http://${HOST}${exchange.path}`, {
      method: exchange.method ?? 'GET',
      headers: exchange.headers,
      body: exchange.body,
    });
    const response = await handler(request);
    const headers: Answer['headers'] = {};
    response.headers.forEach((value, name) => (headers[name] = value));
    if (isEventStream(headers['content-type'])) {
      await response.body?.cancel();
      return { status: response.status, headers, body: '' };
    }
    return { status: response.status, headers, body: await response.text() };
  };
}

const HOST_NAMES = ['the built-in host', 'the fetch handler', 'the Express host of @frontmcp/host-express'];

async function targetsFor(config: FrontMcpConfigInput) {
  const builtIn = nodeTarget(await FrontMcpInstance.createRequestListener(config));
  const hostExpress = nodeTarget(
    await FrontMcpInstance.createRequestListener({ ...config, http: { ...config.http, hostFactory: expressHost() } }),
  );
  const fetchHandler = await FrontMcpInstance.createFetchHandler(config);
  const targets = new Map<string, Target>([
    [HOST_NAMES[0], builtIn.send],
    [HOST_NAMES[1], fetchTarget(fetchHandler)],
    [HOST_NAMES[2], hostExpress.send],
  ]);
  const listeners = [builtIn, hostExpress];
  return { targets, close: () => Promise.all(listeners.map((listener) => listener.close())) };
}

/** What must not change for an MCP client: status, type, the session header's presence and the body, ids masked. */
/** A JSON-RPC error without the fields each answer has its own value of (`errorId`, `timestamp`, `stack`). */
function withoutPerAnswerFields(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { data?: Record<string, unknown> } };
    if (!parsed.error?.data) return body;
    const { errorId: _errorId, timestamp: _timestamp, stack: _stack, ...data } = parsed.error.data;
    return JSON.stringify({ ...parsed, error: { ...parsed.error, data } });
  } catch {
    return body;
  }
}

function comparable(answer: Answer) {
  return {
    status: answer.status,
    contentType: answer.headers['content-type'],
    hasSessionId: answer.headers['mcp-session-id'] !== undefined,
    body: withoutPerAnswerFields(answer.body)
      .replace(/[A-Za-z0-9_-]{32,}/g, '<id>')
      .replace(/"id":"[^"]+"/g, '"id":"<id>"'),
  };
}

const MCP_CLIENT_EXCHANGES: Array<[string, Exchange]> = [
  ['a Streamable HTTP GET for the event stream', { path: '/', headers: { accept: 'text/event-stream' } }],
  ['a GET that accepts HTML and the event stream', { path: '/', headers: { accept: 'text/html, text/event-stream' } }],
  ['a GET without Accept', { path: '/' }],
  ['a GET for JSON', { path: '/', headers: { accept: 'application/json' } }],
  ['a GET that refuses HTML with q=0', { path: '/', headers: { accept: 'text/html;q=0, application/json' } }],
  ['a HEAD from a browser', { method: 'HEAD', path: '/', headers: { accept: BROWSER_ACCEPT } }],
  [
    'an initialize POST',
    {
      method: 'POST',
      path: '/',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: INITIALIZE,
    },
  ],
  [
    'an initialize POST whose Accept also names HTML',
    {
      method: 'POST',
      path: '/',
      headers: { 'content-type': 'application/json', accept: 'text/html, application/json, text/event-stream' },
      body: INITIALIZE,
    },
  ],
  ['a legacy SSE GET', { path: '/sse', headers: { accept: 'text/event-stream' } }],
  ['a browser opening the legacy SSE path', { path: '/sse', headers: { accept: BROWSER_ACCEPT } }],
];

describe('http.landingPage on every host (#1579)', () => {
  let withPage: Map<string, Target>;
  let withoutPage: Map<string, Target>;
  const closers: Array<() => Promise<unknown>> = [];

  beforeAll(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const on = await targetsFor(configWith());
    const off = await targetsFor(configWith({ http: { landingPage: false } }));
    withPage = on.targets;
    withoutPage = off.targets;
    closers.push(on.close, off.close);
  });

  afterAll(async () => {
    await Promise.all(closers.map((close) => close()));
    jest.restoreAllMocks();
  });

  describe.each(HOST_NAMES)('on %s', (hostName) => {
    it('answers a browser with the page, its strict policy and the host security headers', async () => {
      const answer = await withPage.get(hostName)!({ path: '/', headers: { accept: BROWSER_ACCEPT } });

      expect({
        status: answer.status,
        type: answer.headers['content-type'],
        policy: answer.headers['content-security-policy'],
        nosniff: answer.headers['x-content-type-options'],
        frame: answer.headers['x-frame-options'],
        cache: answer.headers['cache-control'],
      }).toEqual({
        status: 200,
        type: 'text/html; charset=utf-8',
        policy: expect.stringMatching(
          /^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/]+=*'; base-uri 'none'; form-action 'none'$/,
        ),
        nosniff: 'nosniff',
        frame: 'DENY',
        cache: 'no-store',
      });
      expect(answer.body).toContain('<h1>Landing &lt;Demo&gt;</h1>');
      expect(answer.body).toContain('Tools &amp; &lt;b&gt;things&lt;/b&gt;');
      expect(answer.body).toContain('claude mcp add --transport http Landing-Demo http://localhost/');
      expect(answer.body).not.toMatch(/<script/i);
    });

    it("names the page's one style sheet by its hash in the policy", async () => {
      const answer = await withPage.get(hostName)!({ path: '/', headers: { accept: BROWSER_ACCEPT } });
      const styles = [...answer.body.matchAll(/<style>([^<]*)<\/style>/g)].map((match) => match[1]);

      expect(styles).toHaveLength(1);
      expect(answer.headers['content-security-policy']).toContain(
        `'sha256-${createHash('sha256').update(styles[0]).digest('base64')}'`,
      );
    });

    it('lists only the tools an anonymous caller may list', async () => {
      const answer = await withPage.get(hostName)!({ path: '/', headers: { accept: BROWSER_ACCEPT } });

      expect({
        echo: answer.body.includes(
          '<code>echo</code> Echo<br>Says &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; back',
        ),
        unlisted: answer.body.includes('unlisted'),
        guarded: answer.body.includes('admins_only'),
        signIn: answer.body.includes('sign in'),
      }).toEqual({ echo: true, unlisted: false, guarded: false, signIn: false });
    });

    it('answers a browser as before when the page is off', async () => {
      const answer = await withoutPage.get(hostName)!({ path: '/', headers: { accept: BROWSER_ACCEPT } });

      expect({ error: answer.status >= 400, page: answer.body.includes('claude mcp add') }).toEqual({
        error: true,
        page: false,
      });
    });

    it.each(['text/event-stream', 'text/html, text/event-stream'])(
      'answers a session GET for the event stream with Accept %s as a server without the page does',
      async (accept) => {
        const streamOfNewSession = async (send: Target) => {
          const initialized = await send(MCP_CLIENT_EXCHANGES[6][1]);
          const sessionId = String(initialized.headers['mcp-session-id'] ?? '');
          const headers: Record<string, string> = { accept, 'mcp-protocol-version': '2025-06-18' };
          if (sessionId) headers['mcp-session-id'] = sessionId;
          return send({ path: '/', headers });
        };

        const [on, off] = await Promise.all([
          streamOfNewSession(withPage.get(hostName)!),
          streamOfNewSession(withoutPage.get(hostName)!),
        ]);

        expect(comparable(on)).toEqual(comparable(off));
      },
    );

    it.each(MCP_CLIENT_EXCHANGES)('answers %s as a server without the page does', async (_name, exchange) => {
      const [on, off] = await Promise.all([withPage.get(hostName)!(exchange), withoutPage.get(hostName)!(exchange)]);

      expect(comparable(on)).toEqual(comparable(off));
    });
  });
});

describe('http.landingPage under throttle.global', () => {
  const browserGet = { path: '/', headers: { accept: BROWSER_ACCEPT } };
  const throttled = (partitionBy: string, unauthenticated?: string) =>
    configWith({
      throttle: { enabled: true, global: { maxRequests: 2, windowMs: 60_000, partitionBy, unauthenticated } },
    } as never);
  const pageStatuses = async (config: FrontMcpConfigInput) => {
    const target = nodeTarget(await FrontMcpInstance.createRequestListener(config));
    try {
      const statuses: number[] = [];
      for (let attempt = 0; attempt < 3; attempt++) statuses.push((await target.send(browserGet)).status);
      return statuses;
    } finally {
      await target.close();
    }
  };

  it.each(['caller', 'ip'])('counts the page against a limit keyed by %s, and answers 429 past it', async (key) => {
    const target = nodeTarget(await FrontMcpInstance.createRequestListener(throttled(key)));
    try {
      const statuses: number[] = [];
      for (let attempt = 0; attempt < 3; attempt++) statuses.push((await target.send(browserGet)).status);

      expect(statuses).toEqual([200, 200, 429]);
    } finally {
      await target.close();
    }
  });

  it.each(['userId', 'session', 'tenant', 'grantEntry'])(
    'counts the page under the client IP for a limit keyed by %s, as a request without a verified caller',
    async (key) => {
      await expect(pageStatuses(throttled(key))).resolves.toEqual([200, 200, 429]);
      await expect(pageStatuses(throttled(key, 'ip'))).resolves.toEqual([200, 200, 429]);
    },
  );

  it("leaves the page uncounted for a limit keyed by userId with unauthenticated: 'none'", async () => {
    await expect(pageStatuses(throttled('userId', 'none'))).resolves.toEqual([200, 200, 200]);
  });

  it('counts the page under the client IP for a limit keyed by a function', async () => {
    const partitionBy = jest.fn((context: { clientIp?: string }) => `ip:${context.clientIp}`);
    const config = configWith({
      throttle: { enabled: true, global: { maxRequests: 1, windowMs: 60_000, partitionBy } },
    } as never);
    const target = nodeTarget(await FrontMcpInstance.createRequestListener(config));
    try {
      const statuses = [(await target.send(browserGet)).status, (await target.send(browserGet)).status];

      expect(statuses).toEqual([200, 429]);
      expect(partitionBy).toHaveBeenCalledWith(expect.objectContaining({ clientIp: '127.0.0.1' }));
    } finally {
      await target.close();
    }
  });
});

describe('http.landingPage with auth and with render', () => {
  const fetchTargetFor = async (options: Partial<FrontMcpConfigInput>) =>
    fetchTarget(await FrontMcpInstance.createFetchHandler(configWith(options)));
  const browserGet = { path: '/', headers: { accept: BROWSER_ACCEPT } };

  it('says that sign-in happens in the client and lists no tools when an anonymous caller may not list', async () => {
    const send = await fetchTargetFor({ auth: { mode: 'static', tokens: ['k'.repeat(32)] } } as never);

    const answer = await send(browserGet);

    expect({
      status: answer.status,
      signIn: answer.body.includes(
        'Signing in happens in your MCP client, which opens the sign-in page when it connects.',
      ),
      tools: answer.body.includes('Sign in through your MCP client to see the tools.'),
      echo: answer.body.includes('<code>echo</code>'),
    }).toEqual({ status: 200, signIn: true, tools: true, echo: false });
  });

  it('serves the string render returns as HTML with a policy that allows no scripts', async () => {
    const render = jest.fn((info: { name: string; tools: Array<{ name: string }> }) => `<p>${info.tools.length}</p>`);
    const send = await fetchTargetFor({ http: { landingPage: { render } } });

    const answer = await send(browserGet);

    expect({
      status: answer.status,
      body: answer.body,
      type: answer.headers['content-type'],
      policy: answer.headers['content-security-policy'],
      info: render.mock.calls[0][0],
    }).toEqual({
      status: 200,
      body: '<p>1</p>',
      type: 'text/html; charset=utf-8',
      policy:
        "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; form-action 'none'",
      info: {
        name: 'com.example/landing',
        title: 'Landing <Demo>',
        version: '1.2.3',
        description: 'Tools & <b>things</b>',
        websiteUrl: 'https://example.com/docs',
        url: 'http://localhost/',
        installName: 'Landing-Demo',
        hasAuth: false,
        tools: [{ name: 'echo', title: 'Echo', description: 'Says <script>alert("x")</script> back' }],
      },
    });
  });

  it('sends the Response render returns as it is, with the host security headers', async () => {
    const send = await fetchTargetFor({
      http: { landingPage: { render: () => new Response('custom', { status: 203, headers: { 'x-page': 'mine' } }) } },
    });

    const answer = await send(browserGet);

    expect({
      status: answer.status,
      body: answer.body,
      page: answer.headers['x-page'],
      nosniff: answer.headers['x-content-type-options'],
    }).toEqual({ status: 203, body: 'custom', page: 'mine', nosniff: 'nosniff' });
  });

  it('answers a browser at a non-root entry path, and not at the root', async () => {
    const send = await fetchTargetFor({ http: { landingPage: true, entryPath: '/mcp' } });

    const [page, root] = await Promise.all([
      send({ path: '/mcp', headers: { accept: BROWSER_ACCEPT } }),
      send({ path: '/', headers: { accept: BROWSER_ACCEPT } }),
    ]);

    expect({ page: page.status, url: page.body.includes('http://localhost/mcp</code>'), root: root.status }).toEqual({
      page: 200,
      url: true,
      root: 404,
    });
  });

  it('answers a browser in the worker, without starting a session Durable Object', async () => {
    const instance = await FrontMcpInstance.createForGraph(configWith());
    const sessionRouter = jest.fn(async () => new Response('routed to the session'));
    const send = fetchTarget(createWebFetchHandler(instance.getPrimaryScope() as Scope, { sessionRouter }));

    const page = await send(browserGet);
    const stream = await send({ path: '/', headers: { accept: 'text/event-stream' } });

    expect({ page: page.status, stream: stream.body, routed: sessionRouter.mock.calls.length }).toEqual({
      page: 200,
      stream: 'routed to the session',
      routed: 1,
    });
  });
});
