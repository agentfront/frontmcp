/**
 * E2E: every endpoint of a `createEdgeMcp()` server in workerd: the server's own, a standalone app, the dashboard and
 * each app of a `splitByApp` server, with their routes, their sign-in and an origin function for CORS.
 */
import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { runDashboardPage } from '../../../../plugins/plugin-dashboard/src/__test-utils__/run-dashboard-page';
import { EdgeWorkers } from './helpers/edge-workers';

const ORIGIN = 'https://worker.example.com';
const DASHBOARD_TOKEN = 'e2e-dashboard-token';
const METRICS_TOKEN = 'e2e-metrics-token';
const CLIENT_ID = 'edge-endpoints-e2e';
const REDIRECT_URI = 'http://localhost:3000/callback';
const SESSIONS = { FRONTMCP_SESSIONS: 'FrontMcpSession' };
const SECRETS = {
  MCP_SESSION_SECRET: 'e2e-only-session-secret-0123456789abcdef',
  JWT_SECRET: 'e2e-only-signing-secret-0123456789abcdef',
  DASHBOARD_TOKEN,
  FRONTMCP_METRICS_TOKEN: METRICS_TOKEN,
};
const WITHOUT_SECRET = { DASHBOARD_TOKEN, FRONTMCP_METRICS_TOKEN: METRICS_TOKEN, LAYOUT: 'mixed', AUTH_MODE: 'public' };
const INITIALIZE = {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: CLIENT_ID, version: '1.0.0' },
};

let workers: EdgeWorkers;

beforeAll(async () => {
  const workerWith = (LAYOUT: string, AUTH_MODE: string) => ({
    bindings: { ...SECRETS, LAYOUT, AUTH_MODE },
    durableObjects: SESSIONS,
  });
  workers = await EdgeWorkers.start('fixture-edge-endpoints', {
    open: workerWith('mixed', 'public'),
    'signed-in': workerWith('mixed', 'local'),
    split: workerWith('split', 'public'),
    'no-secret': { bindings: { ...WITHOUT_SECRET, SESSIONS: 'on' }, durableObjects: SESSIONS },
    'no-secret-no-binding': { bindings: { ...WITHOUT_SECRET, SESSIONS: 'on' } },
    'no-secret-no-sessions': { bindings: { ...WITHOUT_SECRET, SESSIONS: 'off' } },
  });
}, 170_000);

afterAll(async () => {
  await workers?.dispose();
});

async function toolNamesAt(worker: string, path: string): Promise<string[]> {
  const { result } = await workers.call<{ tools: Array<{ name: string }> }>(worker, `${ORIGIN}${path}`, 'tools/list');
  return (result?.tools ?? []).map((tool) => tool.name);
}

describe('createEdgeMcp() with several endpoints (workerd)', () => {
  it('serves a standalone app and its route next to the server', async () => {
    await expect(toolNamesAt('open', '/')).resolves.toEqual(['charge']);
    await expect(toolNamesAt('open', '/console')).resolves.toEqual(['inspect']);
    const status = await workers.fetch('open', `${ORIGIN}/console/status`);
    await expect(status.json()).resolves.toEqual({ queue: 'idle' });
  });

  it('serves each app of a splitByApp server at its own path, and lists them at the entry path', async () => {
    await expect(toolNamesAt('split', '/billing')).resolves.toEqual(['charge']);
    await expect(toolNamesAt('split', '/console')).resolves.toEqual(['inspect']);
    const atEntryPath = await workers.fetch('split', `${ORIGIN}/`, { method: 'POST', body: '{}' });
    expect(atEntryPath.status).toBe(404);
    await expect(atEntryPath.json()).resolves.toMatchObject({ entryPaths: ['/billing', '/console'] });
  });

  it('serves the dashboard page and its graph to the token, and neither without it', async () => {
    const withoutToken = await workers.fetch('open', `${ORIGIN}/dashboard`);
    const page = await workers.fetch('open', `${ORIGIN}/dashboard`, {
      headers: { authorization: `Bearer ${DASHBOARD_TOKEN}` },
    });
    const cookie = page.headers.get('set-cookie')?.split(';')[0] ?? '';
    const html = await page.text();
    const openPageWith = (visitorHeaders: Record<string, string>) =>
      runDashboardPage(html, (path, init) =>
        workers.fetch('open', `${ORIGIN}${path}`, { ...init, headers: { ...init?.headers, ...visitorHeaders } }),
      );

    expect([withoutToken.status, page.status]).toEqual([401, 200]);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect((await openPageWith({ cookie })).text).toContain('charge');
    const refused = await openPageWith({});
    expect(refused.text).toContain('Connection Failed');
    expect(refused.text).not.toContain('charge');
  });

  it("signs a user in at a standalone app's own sign-in pages", async () => {
    const endpoint = `${ORIGIN}/console`;
    const challenge = await workers.call('signed-in', endpoint, 'tools/list');
    expect(challenge.response.status).toBe(401);
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(
      challenge.response.headers.get('www-authenticate') ?? '',
    )?.[1];
    const resource = (await (await workers.fetch('signed-in', metadataUrl ?? '')).json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(resource).toMatchObject({ resource: endpoint, authorization_servers: [endpoint] });

    const codeVerifier = generateCodeVerifier();
    const loginPage = await workers.fetch(
      'signed-in',
      `${endpoint}/oauth/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        code_challenge: sha256Base64url(codeVerifier),
        code_challenge_method: 'S256',
        scope: 'read',
      })}`,
    );
    const pendingAuthId = /name="pending_auth_id"\s+value="([^"]+)"/.exec(await loginPage.text())?.[1] ?? '';
    const cookie = loginPage.headers
      .getSetCookie()
      .map((setCookie) => setCookie.split(';')[0])
      .join('; ');
    const callback = await workers.fetch(
      'signed-in',
      `${endpoint}/oauth/callback?${new URLSearchParams({ pending_auth_id: pendingAuthId, email: 'nour@example.com' })}`,
      { headers: { cookie } },
    );
    const code = new URL(callback.headers.get('location') ?? ORIGIN).searchParams.get('code') ?? '';
    const exchange = await workers.fetch('signed-in', `${endpoint}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        client_id: CLIENT_ID,
        code_verifier: codeVerifier,
      }).toString(),
    });
    const { access_token: accessToken } = (await exchange.json()) as { access_token: string };
    const signedIn = { authorization: `Bearer ${accessToken}` };

    const listed = await workers.call('signed-in', endpoint, 'tools/list', {}, signedIn);
    expect(JSON.stringify(listed.result)).toContain('inspect');
    // The dashboard asks for its own token on top of the sign-in
    const graph = { name: 'dashboard.graph', arguments: {} };
    const dashboard = await workers.call('signed-in', `${ORIGIN}/dashboard`, 'tools/call', graph, signedIn);
    expect(dashboard.response.status).toBe(401);
  });

  it("keeps the server's sessions in the Durable Object, and serves a standalone app without one", async () => {
    const opened = await workers.call('open', `${ORIGIN}/`, 'initialize', INITIALIZE);
    const sessionId = opened.response.headers.get('mcp-session-id') ?? '';
    const inSession = { 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-06-18' };

    expect(sessionId).not.toBe('');
    const listed = await workers.call('open', `${ORIGIN}/`, 'tools/list', {}, inSession);
    expect(JSON.stringify(listed.result)).toContain('charge');
    const atConsole = await workers.call('open', `${ORIGIN}/console`, 'initialize', INITIALIZE);
    expect([atConsole.response.status, atConsole.response.headers.get('mcp-session-id')]).toEqual([200, null]);
  });

  it('asks for MCP_SESSION_SECRET only where it keeps sessions, and serves older clients without them', async () => {
    const answersOf = async (worker: string) => {
      const readiness = await workers.fetch(worker, `${ORIGIN}/readyz`);
      const { probes } = (await readiness.json()) as { probes?: Record<string, { status: string }> };
      const initialized = await workers.fetch(worker, `${ORIGIN}/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INITIALIZE }),
      });
      await initialized.text();
      return [readiness.status, probes?.['session-secret']?.status, initialized.status];
    };

    await expect(answersOf('no-secret-no-sessions')).resolves.toEqual([200, undefined, 200]);
    expect(workers.log).not.toContain('no Durable Object bound');
    await expect(answersOf('no-secret-no-binding')).resolves.toEqual([200, undefined, 200]);
    expect(workers.log).toContain('no Durable Object bound as "FRONTMCP_SESSIONS"');
    expect(workers.log).not.toContain('MCP_SESSION_SECRET is not set');
    await expect(answersOf('no-secret')).resolves.toEqual([200, 'degraded', 500]);
    expect(workers.log).toContain('MCP_SESSION_SECRET is not set');
  });

  it('refuses a denied address and an oversized body at every endpoint', async () => {
    for (const path of ['/', '/console', '/dashboard', '/console/status']) {
      const denied = await workers.fetch('open', `${ORIGIN}${path}`, {
        headers: { 'cf-connecting-ip': '203.0.113.9' },
      });
      expect([path, denied.status]).toEqual([path, 403]);
    }
    for (const path of ['/', '/console', '/dashboard']) {
      const oversized = await workers.fetch('open', `${ORIGIN}${path}`, { method: 'POST', body: 'x'.repeat(5000) });
      expect([path, oversized.status]).toEqual([path, 413]);
    }
  });

  it('serves /metrics to its token, with the calls that the isolate answered', async () => {
    await workers.call('split', `${ORIGIN}/console`, 'tools/call', { name: 'inspect', arguments: {} });

    const refused = await workers.fetch('split', `${ORIGIN}/metrics`);
    const scrape = await workers.fetch('split', `${ORIGIN}/metrics`, {
      headers: { authorization: `Bearer ${METRICS_TOKEN}` },
    });

    expect([refused.status, scrape.status]).toEqual([401, 200]);
    expect(scrape.headers.get('content-type')).toContain('text/plain');
    await expect(scrape.text()).resolves.toMatch(/frontmcp_tool_calls_total\{[^}]*tool="[^"]*inspect"[^}]*\} 1/);
  });

  it('asks the origin function of http.cors for each origin', async () => {
    const allowedFor = async (origin: string) => {
      const preflight = await workers.fetchFirst('/console', { method: 'OPTIONS', headers: { origin } });
      return preflight.headers.get('access-control-allow-origin');
    };

    await expect(allowedFor('https://inspector.example')).resolves.toBe('https://inspector.example');
    await expect(allowedFor('https://elsewhere.example')).resolves.toBeNull();
  });
});
