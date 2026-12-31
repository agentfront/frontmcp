/**
 * `createEdgeMcp()` serves every endpoint of a server where `createFetchHandler()` does: a `standalone` app and each app
 * of a `splitByApp` server at a path of its own, with their routes and discovery documents.
 */
import 'reflect-metadata';

import { randomUUID } from 'node:crypto';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';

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

  describe('with a sign-in of its own for each app', () => {
    const environment = { ...process.env };
    beforeAll(() => {
      process.env['FRONTMCP_PUBLIC_URL'] = ORIGIN;
      process.env['JWT_SECRET'] = 's'.repeat(64);
    });
    afterAll(() => {
      for (const name of ['FRONTMCP_PUBLIC_URL', 'JWT_SECRET']) {
        if (environment[name] === undefined) delete process.env[name];
        else process.env[name] = environment[name];
      }
    });

    const assertionFor = (audience: string, key: CryptoKey) =>
      new SignJWT({ iss: 'robot', sub: 'robot', aud: audience, jti: randomUUID() })
        .setProtectedHeader({ alg: 'ES256' })
        .setIssuedAt()
        .setExpirationTime('60s')
        .sign(key);

    it('takes the assertion of a client for the issuer of its app only, and announces the grant there', async () => {
      const { privateKey, publicKey } = await generateKeyPair('ES256');
      const robot = {
        clientId: 'robot',
        tokenEndpointAuthMethod: 'private_key_jwt',
        jwks: { keys: [await exportJWK(publicKey)] },
        grantTypes: ['client_credentials'],
      };
      const signInOf = (extra: object) => ({ mode: 'local', allowDefaultPublic: false, ...extra }) as never;
      @App({
        id: 'reports',
        name: 'Reports',
        tools: [namedTool('read_report')],
        auth: signInOf({ clientCredentials: true, dcr: { clients: [robot] } }),
      })
      class ReportsApp {}
      @App({
        id: 'desk',
        name: 'Desk',
        tools: [namedTool('open_desk')],
        auth: signInOf({ login: { unverified: true } }),
      })
      class DeskApp {}
      const edge = createEdgeMcp(configOf({ apps: [ReportsApp, DeskApp], splitByApp: true }));
      const metadataOf = async (path: string) => {
        const url = `${ORIGIN}/.well-known/oauth-authorization-server${path}`;
        return (await (await edge.fetch(new Request(url))).json()) as Record<string, string>;
      };
      const [reports, desk] = [await metadataOf('/reports'), await metadataOf('/desk')];
      const answerTo = async (audience: string) => {
        const form = {
          grant_type: 'client_credentials',
          client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
          client_assertion: await assertionFor(audience, privateKey),
        };
        const request = new Request(reports['token_endpoint'], { method: 'POST', body: new URLSearchParams(form) });
        const answer = await edge.fetch(request);
        return { status: answer.status, body: (await answer.json()) as Record<string, string> };
      };

      expect([reports['issuer'], desk['issuer']]).toEqual([`${ORIGIN}/reports`, `${ORIGIN}/desk`]);
      expect((await answerTo(desk['issuer'])).status).toBe(401);
      expect((await answerTo(ORIGIN)).status).toBe(401);
      const { status, body } = await answerTo(reports['issuer']);
      expect(status).toBe(200);

      const initialize = jsonRpc('/reports', 'initialize', INITIALIZE);
      initialize.headers.set('authorization', `Bearer ${body['access_token']}`);
      const announced = await (await edge.fetch(initialize)).text();
      expect(announced).toContain('io.modelcontextprotocol/oauth-client-credentials');
      const elsewhere = jsonRpc('/desk', 'initialize', INITIALIZE);
      elsewhere.headers.set('authorization', `Bearer ${body['access_token']}`);
      expect((await edge.fetch(elsewhere)).status).toBe(401);
    });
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
