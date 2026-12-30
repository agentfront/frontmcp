/**
 * E2E: two servers of different names on one SQLite file.
 *
 * - They share their sessions, and the one that starts second says so and names `future.storesPerServer`.
 * - With `future.storesPerServer` a session goes on at the server that opened it, also after a restart, and the other
 *   server does not know it. Neither server says anything about the store.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, TestServer } from '@frontmcp/testing';
import { mkdtemp, rm } from '@frontmcp/utils';

const ENTRY = 'npx tsx apps/e2e/demo-e2e-local-auth/src/main.stores-per-server.ts';
const SHARED_STORE_NOTE = 'Servers of one store share tool approvals';
const HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

let directory: string;
const running: TestServer[] = [];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'stores-per-server-'));
});

afterEach(async () => {
  await Promise.allSettled(running.splice(0).map((server) => server.stop()));
  await rm(directory, { recursive: true, force: true });
});

async function startServer(name: string, storesPerServer: boolean): Promise<TestServer> {
  const server = await TestServer.start({
    command: ENTRY,
    project: 'demo-e2e-local-auth',
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    env: {
      SERVER_NAME: name,
      STORE_PATH: join(directory, 'shared.sqlite'),
      STORES_PER_SERVER: storesPerServer ? '1' : '0',
      FRONTMCP_PUBLIC_URL: 'https://tools.example.com',
      JWT_SECRET: 'stores-per-server-e2e-0123456789abcdef',
      MCP_SESSION_SECRET: 'stores-per-server-sessions-0123456789',
    },
  });
  running.push(server);
  return server;
}

async function anonymousToken(server: TestServer): Promise<string> {
  const answer = await fetch(`${server.info.baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'anonymous', client_id: 'e2e' }).toString(),
  });
  expect(answer.status).toBe(200);
  return ((await answer.json()) as { access_token: string }).access_token;
}

function post(server: TestServer, token: string, body: object, sessionId?: string): Promise<Response> {
  return fetch(server.info.baseUrl, {
    method: 'POST',
    headers: { ...HEADERS, authorization: `Bearer ${token}`, ...(sessionId && { 'mcp-session-id': sessionId }) },
    body: JSON.stringify({ jsonrpc: '2.0', ...body }),
  });
}

async function openSession(server: TestServer, token: string): Promise<string> {
  const params = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } };
  const opened = await post(server, token, { id: 1, method: 'initialize', params });
  await opened.text();
  const sessionId = opened.headers.get('mcp-session-id');
  if (!sessionId) throw new Error(`no session was opened: ${opened.status}`);
  await (await post(server, token, { method: 'notifications/initialized' }, sessionId)).text();
  return sessionId;
}

async function listsTools(server: TestServer, token: string, sessionId: string): Promise<number> {
  const answer = await post(server, token, { id: 2, method: 'tools/list', params: {} }, sessionId);
  await answer.text();
  return answer.status;
}

const logsOf = (server: TestServer) => server.getLogs().join('\n');

describe('two servers on one store', () => {
  it('share their sessions by default, and the second one says so', async () => {
    const desk = await startServer('desk', false);
    const billing = await startServer('billing', false);
    const token = await anonymousToken(desk);
    const sessionId = await openSession(desk, token);

    expect(await listsTools(billing, token, sessionId)).toBe(200);
    expect(logsOf(desk)).not.toContain(SHARED_STORE_NOTE);
    expect(logsOf(billing)).toContain(SHARED_STORE_NOTE);
    expect(logsOf(billing)).toContain('future: { storesPerServer: true }');
  }, 120_000);

  it('keep their sessions apart with future.storesPerServer', async () => {
    const desk = await startServer('desk', true);
    const billing = await startServer('billing', true);
    const token = await anonymousToken(desk);
    const sessionId = await openSession(desk, token);

    expect(await listsTools(billing, token, sessionId)).toBe(404);
    expect(await listsTools(desk, token, sessionId)).toBe(200);
    expect(logsOf(billing)).not.toContain(SHARED_STORE_NOTE);

    await desk.stop();
    expect(await listsTools(await startServer('desk', true), token, sessionId)).toBe(200);
  }, 120_000);
});
