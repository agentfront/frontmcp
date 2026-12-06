/**
 * E2E: every refusal on the MCP endpoint is a JSON-RPC error envelope with `data.code`, answered through the
 * `http:request` flow (#1704): a 401 with its `WWW-Authenticate` challenge, a 415, an unknown session's 404, and an
 * error thrown out of the flow, which answered `{ error: message }` or a plain-text 500 in 1.x. A hook that answers
 * a request itself and calls `handled()` is the answer. The health route keeps its own format.
 */
import { expect, StreamableHttpTransport, test } from '@frontmcp/testing';

const SERVER = 'apps/e2e/demo-e2e-errors/src/main.refusals.ts';
const PROJECT = 'demo-e2e-errors';
const STATIC_KEY = 'refusals-static-key-0123456789';
// Production masks an internal error's message, and refuses the development session secret fallback
const PRODUCTION = { NODE_ENV: 'production', MCP_SESSION_SECRET: 'refusals-e2e-session-secret-0123456789abcdef' };
const TOOLS_LIST = { jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} };
const INITIALIZE = {
  jsonrpc: '2.0' as const,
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

test.describe('refusals on the MCP endpoint of a public server in production', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true, env: PRODUCTION });

  test('answers a POST that is not JSON 415 with -32600 UNSUPPORTED_MEDIA_TYPE and id null', async ({ server }) => {
    const response = await post(server.info.baseUrl, JSON.stringify(TOOLS_LIST), { 'content-type': 'text/plain' });

    expect(response.status).toBe(415);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, data: { code: 'UNSUPPORTED_MEDIA_TYPE', errorId: expect.any(String) } },
    });
  });

  test('answers a session it does not hold 404 with -32600 SESSION_NOT_FOUND and the request id', async ({
    server,
  }) => {
    const response = await post(server.info.baseUrl, TOOLS_LIST, { 'mcp-session-id': 'not-a-session-it-issued' });

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 11,
      error: { code: -32600, message: 'Session not found', data: { code: 'SESSION_NOT_FOUND' } },
    });
  });

  test('answers a DELETE of a session it does not hold 404 as JSON-RPC, not text/plain', async ({ server }) => {
    const response = await fetch(`${server.info.baseUrl}/`, {
      method: 'DELETE',
      headers: { 'mcp-session-id': 'not-a-session-it-issued' },
    });

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, data: { code: 'SESSION_NOT_FOUND' } },
    });
  });

  test('answers a PublicMcpError thrown out of the flow at its status as JSON-RPC, not { error: message }', async ({
    server,
  }) => {
    const response = await post(server.info.baseUrl, TOOLS_LIST, { 'x-probe': 'public' });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 11,
      error: { code: -32603, message: 'The desk is closed today', data: { code: 'DESK_CLOSED' } },
    });
  });

  test('answers any other error thrown out of the flow 500, masked, not text/plain', async ({ server }) => {
    const response = await post(server.info.baseUrl, TOOLS_LIST, { 'x-probe': 'internal' });

    expect(response.status).toBe(500);
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({
      jsonrpc: '2.0',
      id: 11,
      error: { code: -32603, data: { code: 'SERVER_ERROR', errorId: expect.any(String) } },
    });
    expect(text).not.toContain('hunter2');
  });

  test('answers with what a hook wrote before handled(), and serves the next request', async ({ server }) => {
    const handled = await post(server.info.baseUrl, TOOLS_LIST, { 'x-probe': 'handled' });

    expect(handled.status).toBe(200);
    expect(await handled.json()).toEqual({ answeredBy: 'refusal-probe' });
    expect((await post(server.info.baseUrl, INITIALIZE)).status).toBe(200);
  });

  test('keeps the health route’s own format', async ({ server }) => {
    const response = await fetch(`${server.info.baseUrl}/health`);

    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty('jsonrpc');
  });
});

test.describe('refusals on the MCP endpoint of a static-key server', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true, env: { REFUSALS_STATIC_KEY: STATIC_KEY } });

  test('answers a call without the key 401 with -32001 UNAUTHORIZED and a WWW-Authenticate challenge', async ({
    server,
  }) => {
    const response = await post(server.info.baseUrl, INITIALIZE);

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toMatch(/^Bearer/);
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32001, data: { code: 'UNAUTHORIZED' } },
    });
  });

  test('@frontmcp/testing hands a test the 401 with data.code, its message starting HTTP 401', async ({ server }) => {
    const transport = new StreamableHttpTransport({ baseUrl: server.info.baseUrl, publicMode: true });
    await transport.connect();
    try {
      const response = await transport.request(INITIALIZE);

      expect(response.error).toMatchObject({ code: -32001, data: { code: 'UNAUTHORIZED' } });
      expect(response.error?.message).toMatch(/^HTTP 401: /);
    } finally {
      await transport.close();
    }
  });
});
