/**
 * E2E: `this.fetch(url, { credentials: { provider } })` sends a provider's credential only to the origins it lists
 * (#1693, BC2-010). A provider without `origins` is refused with CREDENTIAL_ORIGIN_NOT_ALLOWED, and nothing is sent.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { expect, test, type McpTestClient } from '@frontmcp/testing';

const UPSTREAM_PORT = 50719;
const UPSTREAM_ORIGIN = `http://127.0.0.1:${UPSTREAM_PORT}`;
const receivedAuthorizations: Array<string | undefined> = [];

let upstream: Server;

beforeAll(async () => {
  upstream = createServer((request, response) => {
    receivedAuthorizations.push(request.headers.authorization);
    response.end('upstream answer');
  });
  await new Promise<void>((resolve) => upstream.listen(UPSTREAM_PORT, '127.0.0.1', resolve));
  expect((upstream.address() as AddressInfo).port).toBe(UPSTREAM_PORT);
});

afterAll(async () => {
  await new Promise((resolve) => upstream.close(resolve));
});

async function fetchWithProvider(mcp: McpTestClient, provider: string) {
  const result = await mcp.tools.call('fetch_with_provider', { url: `${UPSTREAM_ORIGIN}/me`, provider });
  return { result, code: (result.raw._meta as { code?: unknown } | undefined)?.code };
}

test.describe('auth providers with and without origins', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-secure-defaults/src/main.ts',
    project: 'demo-e2e-secure-defaults',
    publicMode: true,
    env: { NODE_ENV: 'development', EGRESS_ALLOW_PRIVATE: 'true', PROVIDER_ORIGIN: UPSTREAM_ORIGIN },
  });

  test('sends the credential of a provider that lists the origin', async ({ mcp }) => {
    receivedAuthorizations.length = 0;
    const { result } = await fetchWithProvider(mcp, 'listed');

    expect(result).toBeSuccessful();
    expect(receivedAuthorizations).toEqual(['Bearer listed-token']);
  });

  test('refuses a provider without origins with CREDENTIAL_ORIGIN_NOT_ALLOWED, sending nothing', async ({ mcp }) => {
    receivedAuthorizations.length = 0;
    const { result, code } = await fetchWithProvider(mcp, 'unlisted');

    expect(result.isError).toBe(true);
    expect(code).toBe('CREDENTIAL_ORIGIN_NOT_ALLOWED');
    expect(receivedAuthorizations).toEqual([]);
  });
});
