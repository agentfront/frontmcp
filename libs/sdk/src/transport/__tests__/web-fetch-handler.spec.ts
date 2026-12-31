/**
 * Integration test for the Web-standard fetch handler (Cloudflare Worker path).
 *
 * Drives `createWebFetchHandler` with REAL Web `Request`/`Response` objects
 * (Node 18+ globals) against a real Scope. This reproduces the exact runtime
 * contract a Cloudflare Worker uses — and would have caught the old bug where
 * the Worker passed a Web `ReadableStream` body into Express (which silently
 * never parsed it). The body-in / JSON-RPC-out path is runtime-agnostic JS, so
 * a pass here means the bridge logic is correct; the workerd e2e adds the
 * isolate-level guarantee on top.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import type { CallToolResult } from '@frontmcp/protocol';
import { setWorkerBindings, workerBinding } from '@frontmcp/utils';

import { Tool, ToolContext, type CorsOptions } from '../../common';
import { App } from '../../common/decorators/app.decorator';
import { ServerRequestTokens } from '../../common/tokens/server.tokens';
import { JwtSecretRequiredError, SessionSecretRequiredError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { createWebFetchHandler, runMatchingHttpFlowWeb, type WebFetchHandler } from '../web-fetch-handler';

const echoInput = { message: z.string() };

@Tool({ name: 'echo', description: 'Echoes the message', inputSchema: echoInput })
class EchoTool extends ToolContext {
  async execute(input: z.infer<z.ZodObject<typeof echoInput>>): Promise<CallToolResult> {
    return { content: [{ type: 'text', text: `Echo: ${input.message}` }] };
  }
}

@App({ id: 'web-fetch-app', name: 'web-fetch-app', tools: [EchoTool] })
class WebFetchApp {}

const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

function mcpRequest(body: unknown): Request {
  return mcpRequestAt('/mcp', body);
}

function mcpRequestAt(path: string, body: unknown): Request {
  return new Request(`https://worker.example.com${path}`, {
    method: 'POST',
    headers: MCP_HEADERS,
    body: JSON.stringify(body),
  });
}

const INITIALIZE = {
  jsonrpc: '2.0' as const,
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  },
};

/**
 * Read an MCP JSON-RPC response, transparently handling both buffered JSON and
 * an SSE stream. The worker streams SSE by default (the SDK's
 * `enableJsonResponse: false`, matching the Express host), so a POST that the
 * client accepts `text/event-stream` for comes back as `event: message` /
 * `data: {…}` rather than a JSON body.
 */
async function readMcpResult<T = Record<string, unknown>>(res: Response): Promise<T> {
  const text = await res.text();
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const dataLine = text.split('\n').find((l) => l.startsWith('data:'));
    if (!dataLine) throw new Error(`No SSE data frame in response: ${text}`);
    return JSON.parse(dataLine.slice('data:'.length).trim()) as T;
  }
  return JSON.parse(text) as T;
}

describe('createWebFetchHandler (Cloudflare Worker path)', () => {
  let instance: FrontMcpInstance;
  let handler: WebFetchHandler;

  beforeAll(async () => {
    instance = await FrontMcpInstance.createForGraph({
      info: { name: 'web-fetch-test', version: '1.0.0' },
      apps: [WebFetchApp],
      // Serve at /mcp (config-driven) so `mcpRequest` (which posts to /mcp) hits
      // the endpoint; the default would otherwise be the worker root `/`.
      http: { entryPath: '/mcp' },
    });
    const scope = instance.getScopes()[0] as Scope;
    handler = createWebFetchHandler(scope);
  });

  afterAll(async () => {
    await instance?.shutdown();
  });

  it('answers liveness probes without spinning up the MCP server', async () => {
    const res = await handler(new Request('https://worker.example.com/healthz'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; transport: string };
    expect(body.status).toBe('ok');
    expect(body.transport).toBe('web-fetch');
  });

  it('handles an MCP initialize over a real Web Request (body is actually read)', async () => {
    const res = await handler(
      mcpRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    );

    expect(res.status).toBe(200);
    const json = await readMcpResult<{
      result?: { serverInfo?: { name?: string }; capabilities?: Record<string, unknown> };
    }>(res);
    expect(json.result?.serverInfo?.name).toBe('web-fetch-test');
    expect(json.result?.capabilities).toBeDefined();
  });

  it('serves tools/list statelessly (fresh transport per request, no session)', async () => {
    const res = await handler(mcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }));

    expect(res.status).toBe(200);
    const json = await readMcpResult<{ result?: { tools?: Array<{ name: string }> } }>(res);
    const names = (json.result?.tools ?? []).map((t) => t.name);
    expect(names).toContain('echo');
  });

  it('executes a tool call end-to-end over the Web fetch handler', async () => {
    const res = await handler(
      mcpRequest({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'echo', arguments: { message: 'hi' } },
      }),
    );

    expect(res.status).toBe(200);
    const json = await readMcpResult<{
      result?: { content?: Array<{ type: string; text?: string }> };
    }>(res);
    expect(json.result?.content?.[0]?.text).toBe('Echo: hi');
  });
});

describe('createWebFetchHandler initialize', () => {
  let instance: FrontMcpInstance | undefined;

  afterAll(async () => {
    await instance?.shutdown();
  });

  it("answers with the server's instructions and info.title, as the Node server does", async () => {
    instance = await FrontMcpInstance.createForGraph({
      info: { name: 'help-desk', title: 'Help Desk', version: '1.0.0' },
      instructions: 'Find tickets with echo first.',
      apps: [WebFetchApp],
    });
    const handler = createWebFetchHandler(instance.getScopes()[0] as Scope);

    const res = await handler(mcpRequestAt('/', INITIALIZE));

    const json = await readMcpResult<{ result?: { instructions?: string; serverInfo?: { title?: string } } }>(res);
    expect(json.result?.instructions).toContain('Find tickets with echo first.');
    expect(json.result?.serverInfo?.title).toBe('Help Desk');
  });
});

describe('createWebFetchHandler config-driven routing, CORS & SSE', () => {
  const instances: FrontMcpInstance[] = [];

  async function scopeFor(extra: Record<string, unknown>): Promise<Scope> {
    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'cfg-test', version: '1.0.0' },
      apps: [WebFetchApp],
      ...extra,
    });
    instances.push(instance);
    return instance.getScopes()[0] as Scope;
  }

  afterAll(async () => {
    await Promise.all(instances.map((i) => i.shutdown()));
  });

  it("records each request's env, where the Cloudflare stores find their bindings (#1632)", async () => {
    const handler = createWebFetchHandler(await scopeFor({}));
    const kv = { get: jest.fn(), put: jest.fn(), list: jest.fn() };

    await handler(new Request('http://worker.local/healthz'), undefined, { FRONTMCP_KV: kv });

    expect(workerBinding('FRONTMCP_KV')).toBe(kv);
    setWorkerBindings({});
  });

  it('defaults to the worker root `/` when http.entryPath is unset (one path, not both)', async () => {
    const handler = createWebFetchHandler(await scopeFor({}));
    expect((await handler(mcpRequestAt('/', INITIALIZE))).status).toBe(200);
    const miss = await handler(mcpRequestAt('/mcp', INITIALIZE));
    expect(miss.status).toBe(404);
    expect((await miss.json()).entryPaths).toEqual(['/']);
  });

  it('serves the single path from http.entryPath (config-driven) and 404s others', async () => {
    const handler = createWebFetchHandler(await scopeFor({ http: { entryPath: '/mcp' } }));
    expect((await handler(mcpRequestAt('/mcp', INITIALIZE))).status).toBe(200);
    expect((await handler(mcpRequestAt('/mcp/', INITIALIZE))).status).toBe(200); // trailing slash normalized
    expect((await handler(mcpRequestAt('/', INITIALIZE))).status).toBe(404);
  });

  it('an explicit entryPath option overrides http.entryPath', async () => {
    const handler = createWebFetchHandler(await scopeFor({ http: { entryPath: '/mcp' } }), { entryPath: '/rpc' });
    expect((await handler(mcpRequestAt('/rpc', INITIALIZE))).status).toBe(200);
    expect((await handler(mcpRequestAt('/mcp', INITIALIZE))).status).toBe(404);
  });

  it('a custom array entryPath option serves only the listed paths', async () => {
    const handler = createWebFetchHandler(await scopeFor({}), { entryPath: ['/rpc', '/mcp'] });
    expect((await handler(mcpRequestAt('/rpc', INITIALIZE))).status).toBe(200);
    expect((await handler(mcpRequestAt('/mcp', INITIALIZE))).status).toBe(200);
    expect((await handler(mcpRequestAt('/', INITIALIZE))).status).toBe(404);
  });

  it('mirrors http.cors → Access-Control-* headers (config-driven CORS)', async () => {
    const handler = createWebFetchHandler(await scopeFor({ http: { cors: { origin: true } } }));
    const preflight = await handler(
      new Request('https://worker.example.com/', {
        method: 'OPTIONS',
        headers: { origin: 'https://app.example.com' },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://app.example.com');

    const res = await handler(
      new Request('https://worker.example.com/', {
        method: 'POST',
        headers: { ...MCP_HEADERS, origin: 'https://app.example.com' },
        body: JSON.stringify(INITIALIZE),
      }),
    );
    expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
  });

  it.each<[string, boolean | string | string[], string | null]>([
    ['a list, for an origin that is not in it', ['https://app.example.com'], 'Origin'],
    ['a list, for a request without an origin', ['https://app.example.com'], 'Origin'],
    ['every origin, sent back', true, 'Origin'],
    ['*', '*', null],
  ])('says in Vary whether the CORS headers depend on the origin: %s', async (name, origin, vary) => {
    const handler = createWebFetchHandler(await scopeFor({ http: { cors: { origin } } }));
    const headers: Record<string, string> = name.includes('without') ? {} : { origin: 'https://other.example.com' };

    for (const method of ['OPTIONS', 'GET']) {
      const answer = await handler(new Request('https://worker.example.com/healthz', { method, headers }));
      expect(answer.headers.get('vary')).toBe(vary);
    }
  });

  it('passes http.cors.maxAge to the preflight; no CORS headers when http.cors is unset', async () => {
    const withMaxAge = createWebFetchHandler(await scopeFor({ http: { cors: { origin: '*', maxAge: 600 } } }));
    const preflight = await withMaxAge(new Request('https://worker.example.com/', { method: 'OPTIONS' }));
    expect(preflight.headers.get('access-control-max-age')).toBe('600');

    const noCors = createWebFetchHandler(await scopeFor({}));
    const res = await noCors(
      new Request('https://worker.example.com/', {
        method: 'POST',
        headers: { ...MCP_HEADERS, origin: 'https://app.example.com' },
        body: JSON.stringify(INITIALIZE),
      }),
    );
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  describe('with a function as http.cors.origin', () => {
    const APP_ORIGIN = 'https://app.example.com';
    type DecideOrigin = (
      origin: string | undefined,
      callback: (error: Error | null, allow?: boolean) => void,
    ) => void | Promise<void>;

    async function allowedOrigins(decide: DecideOrigin, origin: string): Promise<Array<string | null>> {
      const handler = createWebFetchHandler(await scopeFor({ http: { cors: { origin: decide, credentials: true } } }));
      const preflight = await handler(
        new Request('https://worker.example.com/', { method: 'OPTIONS', headers: { origin } }),
      );
      const answer = await handler(
        new Request('https://worker.example.com/', {
          method: 'POST',
          headers: { ...MCP_HEADERS, origin },
          body: JSON.stringify(INITIALIZE),
        }),
      );
      expect([preflight.status, answer.status]).toEqual([204, 200]);
      return [preflight, answer].map((response) => response.headers.get('access-control-allow-origin'));
    }

    it('allows the origins the function allows, and no other', async () => {
      const decide: DecideOrigin = (origin, callback) => callback(null, origin === APP_ORIGIN);

      await expect(allowedOrigins(decide, APP_ORIGIN)).resolves.toEqual([APP_ORIGIN, APP_ORIGIN]);
      await expect(allowedOrigins(decide, 'https://other.example')).resolves.toEqual([null, null]);
    });

    it('calls it with no origin for a request that has none', async () => {
      const decide = jest.fn<void, Parameters<DecideOrigin>>((_origin, callback) => callback(null, true));
      const handler = createWebFetchHandler(await scopeFor({ http: { cors: { origin: decide } } }));

      const answer = await handler(mcpRequestAt('/', INITIALIZE));

      expect(decide).toHaveBeenCalledWith(undefined, expect.any(Function));
      expect(answer.headers.get('access-control-allow-origin')).toBeNull();
    });

    it.each<[string, DecideOrigin]>([
      [
        'throws',
        () => {
          throw new Error('origin list unavailable');
        },
      ],
      ['gives an error to its callback', (_origin, callback) => callback(new Error('origin list unavailable'), true)],
      ['rejects', () => Promise.reject(new Error('origin list unavailable'))],
    ])('refuses the origin when the function %s, and serves the request', async (_case, decide) => {
      await expect(allowedOrigins(decide, APP_ORIGIN)).resolves.toEqual([null, null]);
    });
  });

  describe('Vary, which keeps a shared cache from giving the answer for one origin to another', () => {
    const listed = 'https://app.example.com';
    const varyFor = async (cors: CorsOptions, origin: string | undefined, path = '/') => {
      const route = {
        method: 'GET' as const,
        path: '/prices',
        fetch: () => new Response('[]', { headers: { vary: 'Accept' } }),
      };
      const handler = createWebFetchHandler(await scopeFor({ http: { cors, routes: [route] } }));
      const headers: Record<string, string> = origin ? { origin } : {};
      const url = `https://worker.example.com${path}`;
      const preflight = await handler(new Request(url, { method: 'OPTIONS', headers }));
      const answer = await handler(new Request(url, { headers }));
      return [preflight, answer].map((response) => response.headers.get('vary'));
    };

    it.each<[string, CorsOptions['origin'], string | undefined]>([
      ['allows', [listed], listed],
      ['refuses', [listed], 'https://other.example'],
      ['refuses with a function', (_origin, callback) => callback(null, false), listed],
      ['takes any, for a request without one', true, undefined],
    ])('names Origin when the server %s an origin', async (_case, origin, requestOrigin) => {
      await expect(varyFor({ origin }, requestOrigin)).resolves.toEqual(['Origin', 'Origin']);
    });

    it('names no Origin when every origin gets the same answer', async () => {
      await expect(varyFor({ origin: '*' }, listed)).resolves.toEqual([null, null]);
    });

    it('keeps what the answer of a route varies on', async () => {
      await expect(varyFor({ origin: [listed] }, 'https://other.example', '/prices')).resolves.toEqual([
        'Origin',
        'Accept, Origin',
      ]);
    });
  });

  it('answers a preflight before it reads a body', async () => {
    const handler = createWebFetchHandler(await scopeFor({ http: { cors: { origin: '*' } } }));
    const openBody = new ReadableStream<Uint8Array>({ start: (body) => body.enqueue(new Uint8Array(1)) });
    const init: RequestInit & { duplex: 'half' } = { method: 'OPTIONS', body: openBody, duplex: 'half' };
    const request = new Request('https://worker.example.com/', init);

    expect((await handler(request)).status).toBe(204);
    expect(request.bodyUsed).toBe(false);
  });

  it('derives SSE streaming from the transport protocol (legacy streams, stateless-api buffers)', async () => {
    // Default (legacy): streamable + no JSON-buffering → POST streams SSE.
    const streaming = createWebFetchHandler(await scopeFor({}));
    const sseRes = await streaming(mcpRequestAt('/', INITIALIZE));
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    // stateless-api: streamable:false → POST returns buffered JSON.
    const buffered = createWebFetchHandler(await scopeFor({ transport: { protocol: 'stateless-api' } }));
    const jsonRes = await buffered(mcpRequestAt('/', INITIALIZE));
    expect(jsonRes.headers.get('content-type')).toContain('application/json');
  });
});

/**
 * Issue #546 — a worker that merely lacks `MCP_SESSION_SECRET` answered a bare
 * `Internal Server Error`, so the only way to find out why was `wrangler tail`
 * against live traffic. A configuration fault names a missing setting and
 * nothing about the request, the user, or any secret's value, so it is safe to
 * report — and it saves an operator that round trip.
 */
describe('createWebFetchHandler misconfiguration reporting (#546)', () => {
  let instance: FrontMcpInstance;
  let scope: Scope;

  beforeAll(async () => {
    instance = await FrontMcpInstance.createForGraph({
      info: { name: 'misconfig-test', version: '1.0.0' },
      apps: [WebFetchApp],
    });
    scope = instance.getScopes()[0] as Scope;
  });

  afterAll(async () => {
    await instance?.shutdown();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function respondToFlowError(error: unknown): Promise<Response> {
    jest.spyOn(scope, 'runFlow').mockRejectedValue(error);
    return createWebFetchHandler(scope)(mcpRequestAt('/', INITIALIZE));
  }

  it('reports a missing session secret as server_misconfigured with the remedy', async () => {
    const res = await respondToFlowError(new SessionSecretRequiredError('session ID encryption'));

    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, string>;
    expect(body['error']).toBe('server_misconfigured');
    expect(body['code']).toBe('SESSION_SECRET_REQUIRED');
    expect(body['message']).toContain('MCP_SESSION_SECRET');
  });

  it('reports a missing JWT secret the same way', async () => {
    const res = await respondToFlowError(new JwtSecretRequiredError('local'));

    const body = (await res.json()) as Record<string, string>;
    expect(body['code']).toBe('JWT_SECRET_REQUIRED');
    expect(body['message']).toContain('JWT_SECRET');
  });

  it('unwraps a configuration fault that arrives wrapped in another error', async () => {
    const wrapped = new Error('scope initialization failed', {
      cause: new SessionSecretRequiredError('session ID encryption'),
    });
    const res = await respondToFlowError(wrapped);

    const body = (await res.json()) as Record<string, string>;
    expect(body['code']).toBe('SESSION_SECRET_REQUIRED');
    // The wrapper's own message is never echoed.
    expect(JSON.stringify(body)).not.toContain('scope initialization failed');
  });

  it('answers an ordinary failure with a masked JSON-RPC -32603 in production, never its message', async () => {
    const nodeEnv = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    const res = await respondToFlowError(new Error('boom: postgres://user:hunter2@db/app')).finally(() => {
      process.env['NODE_ENV'] = nodeEnv;
    });

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ jsonrpc: '2.0', error: { code: -32603, data: { code: 'SERVER_ERROR' } } });
    expect(text).not.toContain('hunter2');
  });
});

/**
 * Issue #546, second path. `SessionSecretRequiredError` is thrown inside the
 * `http:request` flow, so `flowErrorToHttpOutput` maps it. `JwtSecretRequiredError`
 * is thrown while the auth instance is CONSTRUCTED — i.e. out of the lazy scope
 * build that `createFetchHandler` memoizes, before any flow exists. That path
 * used to reject the handler promise, so the platform answered its own opaque
 * 500 and the structured body never appeared.
 */
describe('createFetchHandler misconfiguration boundary (#546)', () => {
  const ORIGINAL_NODE_ENV = process.env['NODE_ENV'];
  const ORIGINAL_JWT_SECRET = process.env['JWT_SECRET'];

  afterEach(() => {
    if (ORIGINAL_NODE_ENV === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = ORIGINAL_NODE_ENV;
    if (ORIGINAL_JWT_SECRET === undefined) delete process.env['JWT_SECRET'];
    else process.env['JWT_SECRET'] = ORIGINAL_JWT_SECRET;
  });

  const config = {
    info: { name: 'lazy-misconfig', version: '1.0.0' },
    apps: [WebFetchApp],
    auth: { mode: 'local' },
  } as never;

  it('answers server_misconfigured when the deferred scope build fails on a missing secret', async () => {
    process.env['NODE_ENV'] = 'production';
    delete process.env['JWT_SECRET'];

    // On an edge isolate the scope is built on the first request, after the module created the handler.
    const globals = globalThis as Record<string, unknown>;
    globals['EdgeRuntime'] = 'edge-runtime';
    let handler: Awaited<ReturnType<typeof FrontMcpInstance.createFetchHandler>>;
    try {
      handler = await FrontMcpInstance.createFetchHandler(config);
    } finally {
      delete globals['EdgeRuntime'];
    }

    const res = await handler(mcpRequestAt('/', INITIALIZE));

    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, string>;
    expect(body['error']).toBe('server_misconfigured');
    expect(body['code']).toBe('JWT_SECRET_REQUIRED');
    expect(body['message']).toContain('JWT_SECRET');
  });

  it('refuses to create the handler where the runtime lets it build the scope right away', async () => {
    process.env['NODE_ENV'] = 'production';
    delete process.env['JWT_SECRET'];

    await expect(FrontMcpInstance.createFetchHandler(config)).rejects.toMatchObject({ code: 'JWT_SECRET_REQUIRED' });
  });
});

describe('runMatchingHttpFlowWeb worker context (#536)', () => {
  /**
   * Non-entry-path requests (auth, well-known, OAuth) are dispatched through
   * `runMatchingHttpFlowWeb`, not `http:request`. It used to build the
   * `ServerRequest` without `ctx`/`env`, so exactly the flows most likely to
   * need a KV-backed store saw `undefined` bindings while `http:request` had
   * them.
   */
  function scopeCapturingServerRequest(): {
    scope: Scope;
    captured: () => Record<symbol, unknown> | undefined;
  } {
    let seen: Record<symbol, unknown> | undefined;
    const scope = {
      findHttpFlowName: async (serverRequest: Record<symbol, unknown>) => {
        seen = serverRequest;
        return 'well-known.oauth-protected-resource';
      },
      runFlow: async () => undefined,
    } as unknown as Scope;
    return { scope, captured: () => seen };
  }

  it('carries the worker ctx and env into the dispatched flow request', async () => {
    const { scope, captured } = scopeCapturingServerRequest();
    const ctx = { waitUntil: () => undefined };
    const env = { MY_KV: { get: async () => null } };

    await runMatchingHttpFlowWeb(scope, new Request('https://worker.example.com/.well-known/x'), { ctx, env });

    const serverRequest = captured();
    expect(serverRequest?.[ServerRequestTokens.webCtx]).toBe(ctx);
    expect(serverRequest?.[ServerRequestTokens.webEnv]).toBe(env);
  });

  it('leaves both undefined when the caller has neither', async () => {
    const { scope, captured } = scopeCapturingServerRequest();

    await runMatchingHttpFlowWeb(scope, new Request('https://worker.example.com/.well-known/x'));

    const serverRequest = captured();
    expect(serverRequest?.[ServerRequestTokens.webCtx]).toBeUndefined();
    expect(serverRequest?.[ServerRequestTokens.webEnv]).toBeUndefined();
  });
});
