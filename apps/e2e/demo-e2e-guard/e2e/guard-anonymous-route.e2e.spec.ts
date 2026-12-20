/**
 * A bearer `@HttpRoute` with `allowAnonymous` under a limit per user: with `throttle.global.unauthenticated: 'ip'`
 * each anonymous caller counts under its client IP, as on the MCP endpoint; without it they share one budget.
 */
import { expect, TestServer } from '@frontmcp/testing';

function startServer(countByIp: boolean): Promise<TestServer> {
  return TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-guard/src/main-anonymous-route.ts',
    project: 'demo-e2e-guard',
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    env: { FRONTMCP_TRUST_PROXY: 'true', ...(countByIp && { UNAUTHENTICATED_IP: '1' }) },
  });
}

function statusAs(baseUrl: string, clientIp: string): Promise<Response> {
  return fetch(`${baseUrl}/status`, { headers: { 'x-forwarded-for': clientIp } });
}

async function statuses(send: () => Promise<Response>, times: number): Promise<number[]> {
  const result: number[] = [];
  for (let i = 0; i < times; i++) result.push((await send()).status);
  return result;
}

describe("an anonymous bearer route with throttle.global.unauthenticated: 'ip'", () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer(true);
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('counts each anonymous caller under its client IP', async () => {
    const baseUrl = server.info.baseUrl;

    expect(await statuses(() => statusAs(baseUrl, '198.51.100.11'), 4)).toEqual([200, 200, 200, 429]);
    expect((await statusAs(baseUrl, '198.51.100.12')).status).toBe(200);
  });
});

describe('an anonymous bearer route without the option', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer(false);
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('counts anonymous callers in one shared budget, as before', async () => {
    const baseUrl = server.info.baseUrl;

    expect(await statuses(() => statusAs(baseUrl, '198.51.100.21'), 3)).toEqual([200, 200, 200]);
    expect((await statusAs(baseUrl, '198.51.100.22')).status).toBe(429);
  });
});
