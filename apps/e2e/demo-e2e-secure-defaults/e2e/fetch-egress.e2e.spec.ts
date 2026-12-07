/**
 * E2E: `this.fetch()` refuses loopback, private, link-local and cloud metadata destinations by default (#1645,
 * BC2-028), before anything is sent. `fetch: { egress: { allowPrivate: true } }` reaches a local upstream, and still
 * refuses a cloud metadata address.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { expect, test, type McpTestClient } from '@frontmcp/testing';

const SERVER = 'apps/e2e/demo-e2e-secure-defaults/src/main.ts';
const PROJECT = 'demo-e2e-secure-defaults';
const METADATA_URL = 'http://169.254.169.254/latest/meta-data/';

let upstream: Server;
let upstreamPort = 0;
let upstreamRequests = 0;

beforeAll(async () => {
  upstream = createServer((_request, response) => {
    upstreamRequests += 1;
    response.end('internal answer');
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  upstreamPort = (upstream.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((resolve) => upstream.close(resolve));
});

async function fetchThroughTool(mcp: McpTestClient, url: string) {
  const result = await mcp.tools.call('fetch_url', { url });
  return { result, code: (result.raw._meta as { code?: unknown } | undefined)?.code };
}

test.describe('a server with no fetch.egress', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true, env: { NODE_ENV: 'development' } });

  test('refuses a loopback upstream and a cloud metadata address with EGRESS_DENIED, sending nothing', async ({
    mcp,
  }) => {
    const requestsBefore = upstreamRequests;
    for (const url of [`http://127.0.0.1:${upstreamPort}/`, `http://localhost:${upstreamPort}/`, METADATA_URL]) {
      const { result, code } = await fetchThroughTool(mcp, url);
      expect(result.isError).toBe(true);
      expect(code).toBe('EGRESS_DENIED');
    }
    expect(upstreamRequests).toBe(requestsBefore);
  });
});

test.describe('a server with fetch: { egress: { allowPrivate: true } }', () => {
  test.use({
    server: SERVER,
    project: PROJECT,
    publicMode: true,
    env: { NODE_ENV: 'development', EGRESS_ALLOW_PRIVATE: 'true' },
  });

  test('reaches the local upstream', async ({ mcp }) => {
    const { result } = await fetchThroughTool(mcp, `http://127.0.0.1:${upstreamPort}/`);

    expect(result).toBeSuccessful();
    expect(result.json()).toEqual({ status: 200, body: 'internal answer' });
  });

  test('still refuses a cloud metadata address', async ({ mcp }) => {
    expect((await fetchThroughTool(mcp, METADATA_URL)).code).toBe('EGRESS_DENIED');
  });
});
