/**
 * `throttle.global.unauthenticated` over a real socket: with a limit per user, requests without a verified caller (MCP
 * requests answered 401, discovery, the landing page) count under the client IP by default and with `'ip'`, and not
 * with `'none'`.
 */
import { expect, TestServer } from '@frontmcp/testing';

const NOTE = 'requests without a verified caller';

function startServer(unauthenticated?: 'ip' | 'none'): Promise<TestServer> {
  return TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-guard/src/main-unauthenticated.ts',
    project: 'demo-e2e-guard',
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    env: { FRONTMCP_TRUST_PROXY: 'true', ...(unauthenticated && { UNAUTHENTICATED: unauthenticated }) },
  });
}

function initializeAs(baseUrl: string, clientIp: string): Promise<Response> {
  return fetch(`${baseUrl}/`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: 'Bearer not-a-token',
      'x-forwarded-for': clientIp,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'guard-e2e', version: '1' } },
    }),
  });
}

function landingPageAs(baseUrl: string, clientIp: string): Promise<Response> {
  return fetch(`${baseUrl}/`, { headers: { accept: 'text/html', 'x-forwarded-for': clientIp } });
}

async function statuses(send: () => Promise<Response>, times: number): Promise<number[]> {
  const result: number[] = [];
  for (let i = 0; i < times; i++) result.push((await send()).status);
  return result;
}

describe.each<[string, 'ip' | undefined]>([
  ['by default', undefined],
  ["with unauthenticated: 'ip'", 'ip'],
])('a limit per user %s', (_label, unauthenticated) => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer(unauthenticated);
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('counts MCP requests answered 401 under the client IP', async () => {
    const baseUrl = server.info.baseUrl;

    expect(await statuses(() => initializeAs(baseUrl, '198.51.100.1'), 4)).toEqual([401, 401, 401, 429]);
    expect((await initializeAs(baseUrl, '198.51.100.2')).status).toBe(401);
  });

  it('counts discovery requests under the client IP', async () => {
    const discovery = () =>
      fetch(`${server.info.baseUrl}/.well-known/oauth-protected-resource`, {
        headers: { 'x-forwarded-for': '198.51.100.3' },
      });

    expect(await statuses(discovery, 4)).toEqual([200, 200, 200, 429]);
  });

  it('counts landing page requests under the client IP', async () => {
    const baseUrl = server.info.baseUrl;

    expect(await statuses(() => landingPageAs(baseUrl, '198.51.100.4'), 4)).toEqual([200, 200, 200, 429]);
    expect((await landingPageAs(baseUrl, '198.51.100.5')).status).toBe(200);
  });

  it('logs no startup warning', () => {
    expect(server.getLogs().filter((line) => line.includes(NOTE))).toEqual([]);
  });
});

describe("a limit per user with unauthenticated: 'none'", () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer('none');
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('logs no startup warning', () => {
    expect(server.getLogs().filter((line) => line.includes(NOTE))).toEqual([]);
  });

  it('leaves discovery requests uncounted', async () => {
    const discovery = () =>
      fetch(`${server.info.baseUrl}/.well-known/oauth-protected-resource`, {
        headers: { 'x-forwarded-for': '198.51.100.3' },
      });

    expect(await statuses(discovery, 4)).toEqual([200, 200, 200, 200]);
  });

  it('leaves landing page requests uncounted', async () => {
    expect(await statuses(() => landingPageAs(server.info.baseUrl, '198.51.100.4'), 4)).toEqual([200, 200, 200, 200]);
  });
});
