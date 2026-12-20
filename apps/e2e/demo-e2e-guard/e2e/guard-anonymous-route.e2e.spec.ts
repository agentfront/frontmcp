/**
 * A bearer `@HttpRoute` with `allowAnonymous` under a limit per user: by default and with
 * `throttle.global.unauthenticated: 'ip'` each anonymous caller counts under its client IP, as on the MCP endpoint;
 * with `'none'` they share one budget.
 */
import { expect, TestServer } from '@frontmcp/testing';

function startServer(unauthenticated?: 'ip' | 'none'): Promise<TestServer> {
  return TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-guard/src/main-anonymous-route.ts',
    project: 'demo-e2e-guard',
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    env: { FRONTMCP_TRUST_PROXY: 'true', ...(unauthenticated && { UNAUTHENTICATED: unauthenticated }) },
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

describe.each<[string, 'ip' | undefined]>([
  ['by default', undefined],
  ["with throttle.global.unauthenticated: 'ip'", 'ip'],
])('an anonymous bearer route %s', (_label, unauthenticated) => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer(unauthenticated);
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

describe("an anonymous bearer route with throttle.global.unauthenticated: 'none'", () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer('none');
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('counts anonymous callers in one shared budget, as in 1.x', async () => {
    const baseUrl = server.info.baseUrl;

    expect(await statuses(() => statusAs(baseUrl, '198.51.100.21'), 3)).toEqual([200, 200, 200]);
    expect((await statusAs(baseUrl, '198.51.100.22')).status).toBe(429);
  });
});
