/**
 * E2E: a production server that keeps no sessions needs no MCP_SESSION_SECRET. It starts without one and serves clients
 * before MCP 2026-07-28 too, without a session id. `node-env-unset.e2e.spec.ts` has the server that keeps sessions, which still refuses to start.
 */
import { expect, test } from '@frontmcp/testing';

const PROJECT = 'demo-e2e-secure-defaults';
const NO_SECRET = { NODE_ENV: 'production', MCP_SESSION_SECRET: '' };

async function olderClientPost(baseUrl: string, method: string, params: object): Promise<Response> {
  return fetch(baseUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

for (const { name, server, env } of [
  {
    name: 'a fetch handler, as in a Next.js route',
    server: 'apps/e2e/demo-e2e-secure-defaults/src/fetch-handler.ts',
    env: NO_SECRET,
  },
  {
    name: "a Node server on 'stateless-api'",
    server: 'apps/e2e/demo-e2e-secure-defaults/src/main.ts',
    env: { ...NO_SECRET, STATELESS_API: 'true' },
  },
]) {
  test.describe(`${name}, in production without MCP_SESSION_SECRET`, () => {
    test.use({ server, project: PROJECT, publicMode: true, env });

    test('serves an MCP client', async ({ mcp }) => {
      expect(await mcp.tools.call('ping', {})).toBeSuccessful();
    });

    test('serves a client before MCP 2026-07-28, and sends it no session id', async ({ server: running }) => {
      const url = running.info.baseUrl;
      const initialized = await olderClientPost(url, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'older-client', version: '1.0.0' },
      });
      const called = await olderClientPost(url, 'tools/call', { name: 'ping', arguments: {} });

      expect(initialized.status).toBe(200);
      expect(initialized.headers.get('mcp-session-id')).toBeNull();
      expect(await initialized.text()).toContain('"protocolVersion":"2025-11-25"');
      expect(called.status).toBe(200);
      expect(await called.text()).toContain('"result"');
    });
  });
}

test.describe('a Node server that falls back to MCP 2026-07-28, in production without MCP_SESSION_SECRET', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-secure-defaults/src/main.ts',
    project: PROJECT,
    publicMode: true,
    protocolVersion: '2026-07-28',
    env: { ...NO_SECRET, STATELESS_ONLY: 'true', REPORT_ROUTE: 'true' },
  });

  test('asks the caller of a route with `auth: true` to sign in', async ({ server: running }) => {
    const response = await fetch(new URL('/report', running.info.baseUrl));

    expect(response.status).toBe(401);
  });
});
