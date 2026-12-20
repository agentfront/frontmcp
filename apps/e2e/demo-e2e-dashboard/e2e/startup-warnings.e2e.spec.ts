/**
 * E2E: a server bound beyond loopback with NODE_ENV unset names the production safeguards that are off, and a
 * dashboard on without its own auth is named too. On loopback with NODE_ENV=test and a dashboard token, neither is.
 */
import { expect, TestServer } from '@frontmcp/testing';

const NODE_ENV_NOTE = 'NODE_ENV_NOT_PRODUCTION';
const DASHBOARD_NOTE = 'is on without auth';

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

describe('startup warnings of a reachable server outside production', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer('main.open.ts', { NODE_ENV: '', FRONTMCP_BIND_ADDRESS: 'all' });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('names the safeguards NODE_ENV leaves off', () => {
    const lines = linesWith(server, NODE_ENV_NOTE);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('NODE_ENV is not set');
    expect(lines[0]).toContain('Set NODE_ENV=production.');
  });

  it('names the dashboard that is on without auth', () => {
    expect(linesWith(server, DASHBOARD_NOTE)).toHaveLength(1);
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
