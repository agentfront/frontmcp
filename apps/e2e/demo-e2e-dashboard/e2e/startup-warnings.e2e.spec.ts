/**
 * E2E: development is NODE_ENV `development` or `test`, or FRONTMCP_DEV=1; anything else, unset included, is
 * production. A reachable server in development names the production safeguards that are off. With NODE_ENV unset the
 * server runs as in production: no such note, and the dashboard is off unless turned on.
 */
import { expect, TestServer } from '@frontmcp/testing';

const NODE_ENV_NOTE = 'NODE_ENV_NOT_PRODUCTION';
const DASHBOARD_NOTE = 'is on without auth';
const SESSION_SECRET = 'dashboard-e2e-session-secret-0123456789abcdef';

function startServer(entry: string, env: Record<string, string>): Promise<TestServer> {
  return TestServer.start({
    command: `npx tsx apps/e2e/demo-e2e-dashboard/src/${entry}`,
    project: 'demo-e2e-dashboard',
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    env,
  });
}

const linesWith = (server: TestServer, text: string) => server.getLogs().filter((line) => line.includes(text));

describe('startup warnings of a reachable server in development (FRONTMCP_DEV=1)', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer('main.open.ts', { NODE_ENV: '', FRONTMCP_DEV: '1', FRONTMCP_BIND_ADDRESS: 'all' });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('names the safeguards development leaves off', () => {
    const lines = linesWith(server, NODE_ENV_NOTE);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('FRONTMCP_DEV is set');
  });

  it('serves the dashboard, which is on in development, without a warning', async () => {
    expect(linesWith(server, DASHBOARD_NOTE)).toEqual([]);
    expect((await fetch(`${server.info.baseUrl}/dashboard`)).status).toBe(200);
  });
});

describe('a server with NODE_ENV unset runs as in production', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer('main.open.ts', { NODE_ENV: '', FRONTMCP_DEV: '', MCP_SESSION_SECRET: SESSION_SECRET });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('gives no development note, and keeps the dashboard off', async () => {
    expect(linesWith(server, NODE_ENV_NOTE)).toEqual([]);
    expect(linesWith(server, DASHBOARD_NOTE)).toEqual([]);
    expect((await fetch(`${server.info.baseUrl}/dashboard`)).status).toBe(404);
  });
});

describe('startup warnings of a loopback server in test with a dashboard token', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer('main.ts', { NODE_ENV: 'test' });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('says neither', () => {
    expect(linesWith(server, NODE_ENV_NOTE)).toEqual([]);
    expect(linesWith(server, DASHBOARD_NOTE)).toEqual([]);
  });
});
