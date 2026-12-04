/**
 * E2E: every refusal on the MCP endpoint is a JSON-RPC error envelope with `data.code` (#1704), over a real server:
 * an unknown or ended session (HTTP 404, `SESSION_NOT_FOUND`, so clients re-initialize), a DELETE of one, a POST that
 * is not JSON (415). In 1.x a DELETE answered `text/plain` "Session not found" and a session not found was `-32001`.
 * OAuth endpoints keep RFC 6749 errors and health its own format. The 401 is covered by demo-e2e-transparent.
 */
import { expect, test } from '@frontmcp/testing';

const JWT_SECRET = 'public-e2e-shared-secret-0123456789abc';
const TOOLS_LIST = { jsonrpc: '2.0', id: 21, method: 'tools/list', params: {} };
const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } },
};

function post(baseUrl: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${baseUrl}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function sessionNotFound(id: number | null) {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32600,
      message: 'Session not found',
      data: { code: 'SESSION_NOT_FOUND', errorId: expect.any(String) },
    },
  };
}

test.describe('refusals on the MCP endpoint', () => {
  // publicMode: the test's own client sends no token, so a DELETE without one ends its session
  test.use({
    server: 'apps/e2e/demo-e2e-public/src/main.ts',
    project: 'demo-e2e-public',
    env: { JWT_SECRET },
    publicMode: true,
  });

  test('a session the server never issued is 404 with -32600 SESSION_NOT_FOUND', async ({ server }) => {
    const response = await post(server.info.baseUrl, TOOLS_LIST, { 'mcp-session-id': 'not-issued-by-this-server' });

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toMatchObject(sessionNotFound(21));
  });

  test('a session ended by DELETE is 404 SESSION_NOT_FOUND, and a second DELETE too, as JSON-RPC', async ({
    server,
  }) => {
    const initialized = await post(server.info.baseUrl, INITIALIZE);
    const sessionId = initialized.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    const del = () => fetch(`${server.info.baseUrl}/`, { method: 'DELETE', headers: { 'mcp-session-id': sessionId! } });

    expect((await del()).status).toBe(204);
    const again = await del();
    const after = await post(server.info.baseUrl, TOOLS_LIST, { 'mcp-session-id': sessionId! });

    expect(again.status).toBe(404);
    expect(again.headers.get('content-type')).toContain('application/json');
    expect(await again.json()).toMatchObject(sessionNotFound(null));
    expect(after.status).toBe(404);
    expect(await after.json()).toMatchObject(sessionNotFound(21));
  });

  test('@frontmcp/testing hands a test the refusal of an ended session, data.code included', async ({ server }) => {
    const client = await server.createClient();
    try {
      await fetch(`${server.info.baseUrl}/`, { method: 'DELETE', headers: { 'mcp-session-id': client.sessionId } });

      const response = await client.raw.request({ jsonrpc: '2.0', id: 31, method: 'tools/list', params: {} });

      expect(response.error).toMatchObject({ code: -32600, data: { code: 'SESSION_NOT_FOUND' } });
    } finally {
      await client.disconnect();
    }
  });

  test('a POST that is not JSON is 415 with -32600 UNSUPPORTED_MEDIA_TYPE and id null', async ({ server }) => {
    const response = await post(server.info.baseUrl, JSON.stringify(TOOLS_LIST), { 'content-type': 'text/plain' });

    expect(response.status).toBe(415);
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, data: { code: 'UNSUPPORTED_MEDIA_TYPE' } },
    });
  });

  test('the OAuth token endpoint keeps its RFC 6749 error, and health its own format', async ({ server }) => {
    const token = await fetch(`${server.info.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=not_a_grant',
    });
    const health = await fetch(`${server.info.baseUrl}/health`);

    expect(token.status).toBeGreaterThanOrEqual(400);
    const tokenBody = (await token.json()) as Record<string, unknown>;
    expect(typeof tokenBody['error']).toBe('string');
    expect(tokenBody).not.toHaveProperty('jsonrpc');
    expect(await health.json()).not.toHaveProperty('jsonrpc');
  });
});
