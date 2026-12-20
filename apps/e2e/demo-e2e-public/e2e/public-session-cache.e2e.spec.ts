/**
 * The server keeps decrypted session ids for a few seconds and at most 10,000 of them. A session whose id left
 * that cache, because it was idle or because many newer sessions came after it, still works: its id is read again.
 */
import { expect, test } from '@frontmcp/testing';

const HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const SESSIONS_PAST_CACHE = 10_500;

async function rpc(baseUrl: string, body: unknown, sessionId?: string): Promise<Response> {
  return fetch(`${baseUrl}/`, {
    method: 'POST',
    headers: sessionId ? { ...HEADERS, 'mcp-session-id': sessionId } : HEADERS,
    body: JSON.stringify(body),
  });
}

async function openSession(baseUrl: string): Promise<string> {
  const initialize = await rpc(baseUrl, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'cache-e2e', version: '1' } },
  });
  await initialize.text();
  const sessionId = initialize.headers.get('mcp-session-id') ?? '';
  expect(sessionId).not.toBe('');
  await (await rpc(baseUrl, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId)).text();
  return sessionId;
}

async function listsTools(baseUrl: string, sessionId: string): Promise<boolean> {
  const response = await rpc(baseUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, sessionId);
  return response.status === 200 && (await response.text()).includes('list-notes');
}

test.describe('Public mode: session ids past the decrypted-id cache', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-public/src/main.ts',
    project: 'demo-e2e-public',
    publicMode: true,
    env: { JWT_SECRET: 'public-e2e-shared-secret-0123456789abc' },
  });

  test('a session keeps working after 10,500 newer sessions and an idle pause', async ({ server }) => {
    const baseUrl = server.info.baseUrl;
    const kept = await openSession(baseUrl);
    expect(await listsTools(baseUrl, kept)).toBe(true);

    for (let opened = 0; opened < SESSIONS_PAST_CACHE; opened += 50) {
      await Promise.all(
        Array.from({ length: 50 }, async () => {
          const sessionId = await openSession(baseUrl);
          const ended = await fetch(`${baseUrl}/`, { method: 'DELETE', headers: { 'mcp-session-id': sessionId } });
          await ended.arrayBuffer();
        }),
      );
    }
    expect(await listsTools(baseUrl, kept)).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 5500));
    expect(await listsTools(baseUrl, kept)).toBe(true);
    expect(await listsTools(baseUrl, await openSession(baseUrl))).toBe(true);
  }, 300_000);
});
