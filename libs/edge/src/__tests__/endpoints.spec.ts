/**
 * `createEdgeMcp()` serves every endpoint of a server where `createFetchHandler()` does: a `standalone` app and each app
 * of a `splitByApp` server at a path of its own, with their routes and discovery documents.
 */
import 'reflect-metadata';

import {
  App,
  FrontMcpInstance,
  HttpRoute,
  HttpRouteContext,
  LogLevel,
  Tool,
  ToolContext,
  type ServerRequest,
  type ServerResponse,
} from '@frontmcp/sdk';

import { createEdgeMcp, type EdgeMcpConfig } from '../index';

const ORIGIN = 'https://worker.example.com';

function namedTool(name: string) {
  @Tool({ name, inputSchema: {} })
  class NamedTool extends ToolContext {
    async execute() {
      return { tool: name };
    }
  }
  return NamedTool;
}

@HttpRoute({ method: 'GET', path: '/console/status', auth: 'public' })
class ConsoleStatusRoute extends HttpRouteContext {
  handle() {
    return { queue: 'idle' };
  }
}

@App({ id: 'billing', name: 'Billing', tools: [namedTool('charge')] })
class BillingApp {}

@App({ id: 'support', name: 'Support', tools: [namedTool('open_ticket')] })
class SupportApp {}

@App({
  id: 'console',
  name: 'Console',
  standalone: true,
  tools: [namedTool('inspect')],
  routes: [ConsoleStatusRoute],
})
class ConsoleApp {}

const SIGN_IN = {
  mode: 'local',
  requireRegisteredClients: false,
  allowDefaultPublic: false,
  login: { unverified: true },
};

function configOf(config: Record<string, unknown>): EdgeMcpConfig {
  return {
    info: { name: 'edge-endpoints', version: '1.0.0' },
    tasks: { enabled: false },
    logging: { level: LogLevel.Off },
    ...config,
  } as EdgeMcpConfig;
}

function jsonRpc(path: string, method: string, params: Record<string, unknown> = {}): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

const INITIALIZE = {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'edge-endpoints-spec', version: '1.0.0' },
};

async function toolNamesAt(server: { fetch(request: Request): Promise<Response> }, path: string): Promise<string[]> {
  const text = await (await server.fetch(jsonRpc(path, 'tools/list'))).text();
  const message = text.split('\n').find((line) => line.startsWith('data:'));
  const { result } = JSON.parse(message ? message.slice('data:'.length) : text) as {
    result: { tools: Array<{ name: string }> };
  };
  return result.tools.map((tool) => tool.name);
}

describe('createEdgeMcp() with several endpoints', () => {
  it('serves a standalone app at its own path, next to the server', async () => {
    const edge = createEdgeMcp(configOf({ apps: [BillingApp, ConsoleApp], http: { entryPath: '/mcp' } }));

    await expect(toolNamesAt(edge, '/mcp')).resolves.toEqual(['charge']);
    await expect(toolNamesAt(edge, '/mcp/console')).resolves.toEqual(['inspect']);
  });

  it('serves the routes of a standalone app', async () => {
    const edge = createEdgeMcp(configOf({ apps: [BillingApp, ConsoleApp] }));

    const response = await edge.fetch(new Request(`${ORIGIN}/console/status`));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ queue: 'idle' });
  });

  it('serves every app of a splitByApp server at its own path, and nothing at the entry path', async () => {
    const edge = createEdgeMcp(configOf({ apps: [BillingApp, SupportApp], splitByApp: true }));

    await expect(toolNamesAt(edge, '/billing')).resolves.toEqual(['charge']);
    await expect(toolNamesAt(edge, '/support')).resolves.toEqual(['open_ticket']);
    const atEntryPath = await edge.fetch(jsonRpc('/', 'tools/list'));
    expect(atEntryPath.status).toBe(404);
    await expect(atEntryPath.json()).resolves.toEqual({ error: 'Not Found', entryPaths: ['/billing', '/support'] });
  });

  it("serves only the server's own tools at the entry path when every app is standalone", async () => {
    const edge = createEdgeMcp(configOf({ apps: [ConsoleApp], tools: [namedTool('server_status')] }));

    await expect(toolNamesAt(edge, '/')).resolves.toEqual(['server_status']);
    await expect(toolNamesAt(edge, '/console')).resolves.toContain('inspect');
  });

  it("asks for the server's sign-in at a standalone app, and serves the documents its challenge names", async () => {
    const edge = createEdgeMcp(configOf({ apps: [BillingApp, ConsoleApp], auth: SIGN_IN }));

    const challenge = await edge.fetch(jsonRpc('/console', 'tools/list'));
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge.headers.get('www-authenticate') ?? '')?.[1] ?? '';
    const metadata = await edge.fetch(new Request(metadataUrl));

    expect(challenge.status).toBe(401);
    expect(metadata.status).toBe(200);
    await expect(metadata.json()).resolves.toMatchObject({ resource: `${ORIGIN}/console` });
  });

  it('opens a session only at the endpoint that has sessions', async () => {
    const openedSessions: string[] = [];
    const sessions = {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        fetch: async (request: Request) => {
          openedSessions.push(new URL(request.url).pathname);
          return new Response(null, { headers: { 'mcp-session-id': name } });
        },
      }),
    };
    const edge = createEdgeMcp(configOf({ apps: [BillingApp, ConsoleApp], sessions: {} }));
    const env = { FRONTMCP_SESSIONS: sessions };

    const atServer = await edge.fetch(jsonRpc('/', 'initialize', INITIALIZE), env);
    const atConsole = await edge.fetch(jsonRpc('/console', 'initialize', INITIALIZE), env);

    expect(atServer.headers.get('mcp-session-id')).toBeTruthy();
    expect([atConsole.status, atConsole.headers.get('mcp-session-id')]).toEqual([200, null]);
    expect(openedSessions).toEqual(['/']);
  });
});

describe('createEdgeMcp() with metrics', () => {
  const METRICS_TOKEN = 'edge-endpoints-spec-token';
  const metrics = { enabled: true, auth: { token: METRICS_TOKEN } };

  it('serves the scrape at /metrics to the token, and counts the calls of the isolate', async () => {
    const edge = createEdgeMcp(configOf({ apps: [BillingApp], metrics }));
    await (await edge.fetch(jsonRpc('/', 'tools/call', { name: 'charge', arguments: {} }))).text();

    const refused = await edge.fetch(new Request(`${ORIGIN}/metrics`));
    const scrape = await edge.fetch(
      new Request(`${ORIGIN}/metrics`, { headers: { authorization: `Bearer ${METRICS_TOKEN}` } }),
    );

    expect([refused.status, scrape.status]).toEqual([401, 200]);
    await expect(scrape.text()).resolves.toContain('frontmcp_tool_calls_total{');
  });

  it('serves no /metrics while metrics is off', async () => {
    const edge = createEdgeMcp(configOf({ apps: [BillingApp], metrics: { enabled: false } }));

    expect((await edge.fetch(new Request(`${ORIGIN}/metrics`))).status).toBe(404);
  });

  it.each([
    ['whose token is not in the environment', { metrics: { enabled: true, auth: 'token', tokenEnv: 'UNSET_TOKEN' } }],
    ['whose path is an endpoint of the server', { metrics, http: { entryPath: '/metrics' } }],
    ["whose path is an app's endpoint", { metrics: { ...metrics, path: '/billing' }, splitByApp: true }],
  ])('refuses to start with a metrics endpoint %s', async (_case, config) => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const edge = createEdgeMcp(configOf({ apps: [BillingApp], ...config }));

      const refused = await edge.fetch(new Request(`${ORIGIN}/healthz`));

      expect(refused.status).toBeGreaterThanOrEqual(500);
      expect(String(logged.mock.calls[0]?.[1])).toContain('metrics.');
    } finally {
      logged.mockRestore();
    }
  });

  it('closes what the server opened when it refuses to start', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const onShutdown = jest.fn();
    const connection = { name: 'connection', provide: Symbol('connection'), useValue: { onShutdown } };
    try {
      const metricsWithoutToken = { enabled: true, auth: 'token', tokenEnv: 'UNSET_TOKEN' };
      const edge = createEdgeMcp(
        configOf({ apps: [BillingApp], providers: [connection], metrics: metricsWithoutToken }),
      );

      await edge.fetch(new Request(`${ORIGIN}/healthz`));

      expect(onShutdown).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });
});

describe('createEdgeMcp() and createFetchHandler() with one configuration', () => {
  const layouts: Array<[string, Record<string, unknown>]> = [
    ['one endpoint', { apps: [BillingApp] }],
    ['a standalone app', { apps: [BillingApp, ConsoleApp] }],
    ['only standalone apps', { apps: [ConsoleApp] }],
    ['splitByApp', { apps: [BillingApp, SupportApp], splitByApp: true }],
  ];
  const requests: Array<() => Request> = [
    ...['/', '/billing', '/support', '/console'].map((path) => () => jsonRpc(path, 'tools/list')),
    ...[
      '/',
      '/healthz',
      '/readyz',
      '/metrics',
      '/hello',
      '/console/status',
      '/oauth/authorize',
      '/console/oauth/authorize',
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/console',
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-authorization-server/billing',
      '/console/.well-known/jwks.json',
    ].map((path) => () => new Request(`${ORIGIN}${path}`)),
    () => new Request(`${ORIGIN}/console`, { method: 'OPTIONS', headers: { origin: 'https://app.example.com' } }),
    () => new Request(`${ORIGIN}/console`, { method: 'POST', body: 'x'.repeat(5000) }),
    () => new Request(`${ORIGIN}/console`, { headers: { 'x-forwarded-host': 'elsewhere.example' } }),
  ];

  it.each(
    layouts.flatMap(([layout, config]) =>
      [{ mode: 'public' }, SIGN_IN].map((auth) => [layout, auth.mode, { ...config, auth }] as const),
    ),
  )('answer alike with %s and %s auth', async (_layout, _mode, config) => {
    const shared = configOf({
      ...config,
      metrics: { enabled: true, auth: { token: 'edge-endpoints-spec-token' } },
      http: {
        bodyLimit: '4kb',
        cors: { origin: ['https://app.example.com'] },
        security: { dnsRebindingProtection: { enabled: true, allowedHosts: ['worker.example.com'] } },
        routes: [
          {
            method: 'GET',
            path: '/hello',
            handler: (_request: ServerRequest, response: ServerResponse) => response.status(200).json({ hello: 1 }),
          },
        ],
      },
    });
    const edge = createEdgeMcp(shared);
    const fetchHandler = await FrontMcpInstance.createFetchHandler(shared);
    const summaryOf = async (response: Response) => ({
      status: response.status,
      challenge: response.headers.get('www-authenticate'),
      allowedOrigin: response.headers.get('access-control-allow-origin'),
      type: response.headers.get('content-type'),
    });

    for (const makeRequest of requests) {
      const request = makeRequest();
      const label = `${request.method} ${new URL(request.url).pathname}`;
      const [atEdge, atHandler] = [await edge.fetch(request), await fetchHandler(makeRequest())];
      expect({ label, ...(await summaryOf(atEdge)) }).toEqual({ label, ...(await summaryOf(atHandler)) });
    }
  });
});
