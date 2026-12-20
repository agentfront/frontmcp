/**
 * E2E: `/metrics` with a token answers the right token only, and a server bound beyond loopback that serves `/metrics`
 * to every caller says so at startup.
 */
import { expect, TestServer } from '@frontmcp/testing';

const NOTE = 'METRICS_PUBLIC';

function startServer(env: Record<string, string>): Promise<TestServer> {
  return TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-standalone/src/main-telemetry.ts',
    project: 'demo-e2e-standalone',
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    // Empty means unset: a FRONTMCP_METRICS_TOKEN or FRONTMCP_BIND_ADDRESS in the runner's env does not reach the server
    env: { FRONTMCP_METRICS_TOKEN: '', FRONTMCP_BIND_ADDRESS: '', ...env },
  });
}

describe('/metrics with a token', () => {
  let server: TestServer;
  const scrape = (token: string) =>
    fetch(`${server.info.baseUrl}/metrics`, { headers: { authorization: `Bearer ${token}` } });

  beforeAll(async () => {
    server = await startServer({ FRONTMCP_METRICS_TOKEN: 'metrics-reader-token', FRONTMCP_BIND_ADDRESS: 'all' });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('answers the right token, and 403 to a wrong one, a prefix or a longer one', async () => {
    const statuses = await Promise.all(
      ['metrics-reader-token', 'metrics-reader-tokem', 'metrics', 'metrics-reader-token-x'].map(
        async (token) => (await scrape(token)).status,
      ),
    );

    expect(statuses).toEqual([200, 403, 403, 403]);
  });

  it('logs no warning about /metrics', () => {
    expect(server.getLogs().filter((line) => line.includes(NOTE))).toEqual([]);
  });
});

describe('/metrics for every caller', () => {
  it('is named at startup on a server bound beyond loopback', async () => {
    const server = await startServer({ FRONTMCP_BIND_ADDRESS: 'all' });
    try {
      expect(server.getLogs().filter((line) => line.includes(NOTE))).toHaveLength(1);
    } finally {
      await server.stop();
    }
  }, 90000);

  it('is not named on loopback', async () => {
    const server = await startServer({});
    try {
      expect(server.getLogs().filter((line) => line.includes(NOTE))).toEqual([]);
    } finally {
      await server.stop();
    }
  }, 90000);
});
