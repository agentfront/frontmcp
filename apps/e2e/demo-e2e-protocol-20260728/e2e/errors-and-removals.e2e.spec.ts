/**
 * Removed methods, removed HTTP verbs, and renumbered error codes.
 *
 * 2026-07-28 removes `ping`, `logging/setLevel`, `notifications/roots/list_changed`,
 * `resources/subscribe`, `resources/unsubscribe`, and `initialize`; it also
 * moves resource-not-found from `-32002` to `-32602`.
 */
import { expect, test } from '@frontmcp/testing';

import { LISTING_NEEDS_AUTHORIZATION_META } from '../src/apps/proto/plugins/listing-authorization.plugin';
import { INVALID_PARAMS, mcpStatelessFetch, METHOD_NOT_FOUND, PROTOCOL_20260728 } from './helpers/mcp-stateless-client';

/** GET and DELETE under 2026-07-28: a JSON-RPC refusal with data.code, as every refusal on the MCP endpoint (#1704). */
const METHOD_NOT_ALLOWED = {
  jsonrpc: '2.0',
  id: null,
  error: { code: -32600, data: { code: 'METHOD_NOT_ALLOWED' } },
};

const REMOVED_METHODS = [
  'ping',
  'logging/setLevel',
  'resources/subscribe',
  'resources/unsubscribe',
  'initialize',
  'tasks/result',
  'tasks/list',
];

test.describe('protocol 2026-07-28 — removals and error codes', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-protocol-20260728/src/main.ts',
    project: 'demo-e2e-protocol-20260728',
    publicMode: true,
  });

  for (const [index, method] of REMOVED_METHODS.entries()) {
    test(`${method} is gone — 404 + -32601`, async ({ server }) => {
      const res = await mcpStatelessFetch(server.info.baseUrl, {
        method,
        id: 600 + index,
        params: method === 'resources/subscribe' ? { uri: 'proto://config' } : {},
      });

      // Spec: an unimplemented RPC method MUST answer `404 Not Found` with a
      // JSON-RPC `-32601`, so clients can tell it apart from a legacy 404.
      expect(res.status).toBe(404);
      expect(res.json().error.code).toBe(METHOD_NOT_FOUND);
    });
  }

  test('resource not found now returns -32602, not -32002', async ({ server }) => {
    const res = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'resources/read',
      id: 700,
      params: { uri: 'proto://does-not-exist' },
    });

    const { error } = res.json();
    expect(error).toBeDefined();
    expect(error.code).toBe(INVALID_PARAMS);
    expect(error.code).not.toBe(-32002);
    // The same data a 2025-era session gets (#1704): the class's code, the error id and the uri
    expect(error.data).toMatchObject({
      code: 'RESOURCE_NOT_FOUND',
      errorId: expect.any(String),
      timestamp: expect.any(String),
      uri: 'proto://does-not-exist',
    });
  });

  test('HTTP GET on the MCP endpoint returns 405', async ({ server }) => {
    const res = await fetch(server.info.baseUrl, {
      method: 'GET',
      headers: {
        accept: 'text/event-stream',
        'mcp-protocol-version': PROTOCOL_20260728,
      },
    });

    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
    expect(await res.json()).toMatchObject(METHOD_NOT_ALLOWED);
  });

  test('HTTP DELETE on the MCP endpoint returns 405', async ({ server }) => {
    const res = await fetch(server.info.baseUrl, {
      method: 'DELETE',
      headers: {
        'mcp-protocol-version': PROTOCOL_20260728,
        'mcp-session-id': 'anything',
      },
    });

    expect(res.status).toBe(405);
    expect(await res.json()).toMatchObject(METHOD_NOT_ALLOWED);
  });

  test('a POST that is not JSON is refused 415 with a JSON-RPC error and id null', async ({ server }) => {
    const res = await fetch(server.info.baseUrl, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_20260728,
        'mcp-method': 'tools/list',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 702, method: 'tools/list', params: {} }),
    });

    expect(res.status).toBe(415);
    expect(await res.json()).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, data: { code: 'UNSUPPORTED_MEDIA_TYPE', errorId: expect.any(String) } },
    });
  });

  test('an unknown method still returns 404 + -32601', async ({ server }) => {
    const res = await mcpStatelessFetch(server.info.baseUrl, { method: 'totally/unknown', id: 701 });

    expect(res.status).toBe(404);
    expect(res.json().error.code).toBe(METHOD_NOT_FOUND);
  });

  test('a JSON-RPC notification POST is accepted with 202 and no body', async ({ server }) => {
    const res = await fetch(server.info.baseUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_20260728,
        'mcp-method': 'notifications/cancelled',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 1, reason: 'user cancelled' },
      }),
    });

    expect(res.status).toBe(202);
    expect((await res.text()).trim()).toBe('');
  });

  test('a request its method schema refuses answers -32602 with data.code, data.errorId and the issues', async ({
    server,
  }) => {
    const res = await mcpStatelessFetch(server.info.baseUrl, { method: 'tools/list', id: 703, params: { cursor: 42 } });

    expect(res.status).toBe(200);
    expect(res.json().error).toMatchObject({
      code: INVALID_PARAMS,
      message: expect.stringMatching(/^Invalid params: params.cursor: /),
      data: {
        code: 'INVALID_REQUEST_PARAMS',
        errorId: expect.any(String),
        timestamp: expect.any(String),
        issues: [{ path: 'params.cursor', message: expect.any(String) }],
      },
    });
  });

  test('a tools/list error the user must act on answers -32003 with its data, even to a URL-mode client', async ({
    server,
  }) => {
    const res = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/list',
      id: 704,
      clientCapabilities: { elicitation: { url: {} } },
      meta: { [LISTING_NEEDS_AUTHORIZATION_META]: true },
    });

    expect(res.status).toBe(200);
    expect(res.json().error).toMatchObject({
      code: -32003,
      data: {
        code: 'AUTHORIZATION_REQUIRED',
        app: 'reports',
        authUrl: 'https://proto.example.com/oauth/authorize?app=reports',
        errorId: expect.any(String),
      },
    });
  });

  test('does not emit notifications/message when no logLevel was requested', async ({ server }) => {
    const res = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 702,
      params: { name: 'echo', arguments: { message: 'quiet' } },
      accept: 'text/event-stream',
    });

    expect(res.status).toBe(200);
    // Whether the server answers with JSON or SSE, no log notification may
    // appear for a request that did not opt in via `_meta` logLevel.
    expect(res.text).not.toContain('notifications/message');
  });
});
