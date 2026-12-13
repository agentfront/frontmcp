/**
 * Playwright Browser E2E Tests for Guard
 *
 * Tests that guard errors are properly returned when requests come from
 * a browser client via raw HTTP JSON-RPC calls to the MCP endpoint.
 *
 * Uses Playwright's `request` API fixture for HTTP testing (no DOM needed).
 */
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test';

// The MCP endpoint is the server's root; a Streamable HTTP client accepts JSON and an event stream
const MCP_ENDPOINT = '/';
const MCP_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

/** The JSON-RPC message of a response, sent as JSON or as the one event of an event stream. */
async function rpcBody(response: APIResponse) {
  const text = await response.text();
  const data = /^data: (.*)$/m.exec(text);
  return JSON.parse(data ? data[1] : text);
}

/**
 * Initialize an MCP session and return the session ID from the response header.
 */
async function initializeSession(request: APIRequestContext) {
  const response = await request.post(MCP_ENDPOINT, {
    data: {
      jsonrpc: '2.0',
      id: 'init-1',
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'playwright-test', version: '1.0.0' },
      },
    },
    headers: MCP_HEADERS,
  });

  expect(response.ok()).toBe(true);
  const body = await rpcBody(response);
  expect(body.error).toBeUndefined();

  const sessionId = response.headers()['mcp-session-id'];
  expect(sessionId).toBeTruthy();
  return { response, sessionId };
}

// The rate-limited tool allows 3 calls per 5 s sliding window for the whole server: the calls of another test weigh
// in until two windows have passed since the last of them
let lastRateLimitedCall = 0;

/**
 * Call a tool via raw JSON-RPC POST.
 */
async function callTool(
  request: APIRequestContext,
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
  id: string | number = 'call-1',
) {
  if (toolName === 'rate-limited') lastRateLimitedCall = Date.now();
  return request.post(MCP_ENDPOINT, {
    data: {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    },
    headers: { ...MCP_HEADERS, 'mcp-session-id': sessionId },
  });
}

async function freshRateLimitWindow() {
  const wait = lastRateLimitedCall + 10_100 - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}

async function warmUpRateLimited(request: APIRequestContext, sessionId: string, count: number, idPrefix = 'call') {
  await freshRateLimitWindow();
  for (let i = 0; i < count; i++) {
    const response = await callTool(request, sessionId, 'rate-limited', { message: `req-${i}` }, `${idPrefix}-${i}`);
    expect(response.status()).toBe(200);
    const body = await rpcBody(response);
    expect(body.result?.isError).not.toBe(true);
  }
}

test.describe('Guard Browser E2E', () => {
  test('should call tool successfully via browser HTTP', async ({ request }) => {
    const { sessionId } = await initializeSession(request);
    expect(sessionId).toBeTruthy();

    const response = await callTool(request, sessionId, 'unguarded', { value: 'browser-test' });
    expect(response.status()).toBe(200);

    const body = await rpcBody(response);
    expect(body.result).toBeDefined();
    expect(body.result.isError).not.toBe(true);
  });

  test('should receive rate limit error after exceeding limit', async ({ request }) => {
    const { sessionId } = await initializeSession(request);

    // Send 3 requests (within limit)
    await warmUpRateLimited(request, sessionId, 3);

    // 4th request should trigger rate limit
    const response = await callTool(request, sessionId, 'rate-limited', { message: 'over-limit' }, 'call-blocked');
    expect(response.status()).toBe(200);
    const body = await rpcBody(response);

    // Rate limit errors surface as isError: true in the tool result
    expect(body.result?.isError).toBe(true);
    const content = JSON.stringify(body.result?.content ?? []);
    expect(content.toLowerCase()).toMatch(/rate.limit|retry|too.many/i);
  });

  test('should receive timeout error for slow execution', async ({ request }) => {
    const { sessionId } = await initializeSession(request);

    // timeout-tool has 500ms timeout, 1000ms delay exceeds it
    const response = await callTool(request, sessionId, 'timeout-tool', { delayMs: 1000 }, 'call-timeout');
    expect(response.status()).toBe(200);
    const body = await rpcBody(response);

    expect(body.result?.isError).toBe(true);
    const content = JSON.stringify(body.result?.content ?? []);
    expect(content.toLowerCase()).toMatch(/timeout|timed.out/i);
  });

  test('should call multiple tools and maintain rate limit state via HTTP', async ({ request }) => {
    const { sessionId } = await initializeSession(request);

    // Call rate-limited tool 3 times (within limit)
    await warmUpRateLimited(request, sessionId, 3);

    // 4th call should hit the per-tool rate limit
    const response = await callTool(request, sessionId, 'rate-limited', { message: 'over' }, 'call-blocked');
    expect(response.status()).toBe(200); // MCP returns 200 with error in body
    const body = await rpcBody(response);
    expect(body.result?.isError).toBe(true);
  });
});
