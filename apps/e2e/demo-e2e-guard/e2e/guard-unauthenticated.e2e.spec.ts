/**
 * `throttle.global.unauthenticated: 'ip'` over a real socket: with a limit per user, requests without a verified
 * caller (MCP requests answered 401, discovery) count under the client IP, and a startup warning names the option.
 */
import { expect, TestServer } from '@frontmcp/testing';

const NOTE = 'requests without a verified caller are not limited per caller';

function startServer(countByIp: boolean): Promise<TestServer> {
  return TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-guard/src/main-unauthenticated.ts',
    project: 'demo-e2e-guard',
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    env: { FRONTMCP_TRUST_PROXY: 'true', ...(countByIp && { UNAUTHENTICATED_IP: '1' }) },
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

async function statuses(send: () => Promise<Response>, times: number): Promise<number[]> {
  const result: number[] = [];
  for (let i = 0; i < times; i++) result.push((await send()).status);
  return result;
}

describe("throttle.global.unauthenticated: 'ip'", () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer(true);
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

  it('logs no startup warning', () => {
    expect(server.getLogs().filter((line) => line.includes(NOTE))).toEqual([]);
  });
});

describe('a limit per user without the option', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer(false);
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('names the option at startup', () => {
    const lines = server.getLogs().filter((line) => line.includes(NOTE));

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("throttle.global.unauthenticated: 'ip'");
  });

  it('leaves discovery requests uncounted, as before', async () => {
    const discovery = () =>
      fetch(`${server.info.baseUrl}/.well-known/oauth-protected-resource`, {
        headers: { 'x-forwarded-for': '198.51.100.3' },
      });

    expect(await statuses(discovery, 4)).toEqual([200, 200, 200, 200]);
  });
});
