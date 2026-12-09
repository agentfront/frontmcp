/**
 * E2E: what a session kept ends with it. A DELETE erases the session's Remember memory before it answers, and an
 * initialize that names an ended anonymous session's id gets a new session, not the ended one back.
 */
import { expect, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } },
};

type JsonRpcAnswer = { result?: Record<string, unknown>; error?: { code: number } };

async function post(
  baseUrl: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; sessionId: string | null; answer?: JsonRpcAnswer }> {
  const response = await fetch(`${baseUrl}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const json = text.startsWith('{')
    ? text
    : text
        .split('\n')
        .find((line) => line.startsWith('data: '))
        ?.slice(6);
  return {
    status: response.status,
    sessionId: response.headers.get('mcp-session-id'),
    answer: json ? (JSON.parse(json) as JsonRpcAnswer) : undefined,
  };
}

async function open(baseUrl: string, headers: Record<string, string> = {}): Promise<string> {
  const initialized = await post(baseUrl, INITIALIZE, headers);
  expect(initialized.status).toBe(200);
  const sessionId = initialized.sessionId as string;
  expect(sessionId).toBeTruthy();
  await post(
    baseUrl,
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { ...headers, 'mcp-session-id': sessionId },
  );
  return sessionId;
}

async function callTool(
  baseUrl: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  const called = await post(
    baseUrl,
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } },
    { ...headers, 'mcp-session-id': sessionId },
  );
  expect(called.status).toBe(200);
  return called.answer?.result?.['structuredContent'] as Record<string, unknown>;
}

async function end(baseUrl: string, sessionId: string, headers: Record<string, string> = {}): Promise<number> {
  const response = await fetch(`${baseUrl}/`, {
    method: 'DELETE',
    headers: { ...headers, 'mcp-session-id': sessionId },
  });
  return response.status;
}

describe('an anonymous session that ended (public mode)', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-remember/src/main.ts',
      project: 'demo-e2e-remember',
      startupTimeout: 60000,
      debug: false,
    });
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('is not opened again by an initialize that names its id', async () => {
    const baseUrl = server.info.baseUrl;
    const sessionId = await open(baseUrl);
    expect(
      await callTool(baseUrl, sessionId, 'remember-value', { key: 'draft', value: 'kept by the first caller' }),
    ).toMatchObject({ success: true });

    expect(await end(baseUrl, sessionId)).toBe(204);

    const again = await post(baseUrl, INITIALIZE, { 'mcp-session-id': sessionId });
    expect(again.status).toBe(200);
    expect(again.sessionId).toBeTruthy();
    expect(again.sessionId).not.toBe(sessionId);

    const stale = await post(baseUrl, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { 'mcp-session-id': sessionId });
    expect(stale.status).toBe(404);

    const fresh = again.sessionId as string;
    await post(baseUrl, { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-session-id': fresh });
    expect(await callTool(baseUrl, fresh, 'recall-value', { key: 'draft' })).toMatchObject({ found: false });
  });
});

describe('a signed-in session that ended (transparent mode)', () => {
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let server: TestServer;

  beforeAll(async () => {
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const oauthInfo = await mockOAuth.start();
    await mockOAuth.stop();

    tokenFactory = new TestTokenFactory({ issuer: oauthInfo.issuer, audience: oauthInfo.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: oauthInfo.port });
    const finalOauthInfo = await mockOAuth.start();

    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-remember/src/main.erasure.ts',
      project: 'demo-e2e-remember',
      env: { IDP_PROVIDER_URL: finalOauthInfo.baseUrl, IDP_EXPECTED_AUDIENCE: finalOauthInfo.issuer },
      startupTimeout: 60000,
      debug: false,
    });
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
    if (mockOAuth) await mockOAuth.stop();
  });

  it("loses its session memory when it ends, and keeps the user's memory", async () => {
    const baseUrl = server.info.baseUrl;
    const token = await tokenFactory.createTestToken({ sub: 'session-end-dave', claims: { org: 'acme' } });
    const auth = { authorization: `Bearer ${token}` };
    const sessionId = await open(baseUrl, auth);
    expect(await callTool(baseUrl, sessionId, 'remember-value', { key: 'draft', value: 'v1' }, auth)).toMatchObject({
      success: true,
    });
    expect(
      await callTool(baseUrl, sessionId, 'remember-value', { key: 'theme', value: 'dark', scope: 'user' }, auth),
    ).toMatchObject({ success: true });

    expect(await end(baseUrl, sessionId, auth)).toBe(204);

    // The same token holder may initialize the ended id again; what the session kept is gone
    const again = await post(baseUrl, INITIALIZE, { ...auth, 'mcp-session-id': sessionId });
    expect(again.status).toBe(200);
    const reopened = again.sessionId ?? sessionId;
    await post(
      baseUrl,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { ...auth, 'mcp-session-id': reopened },
    );
    expect(await callTool(baseUrl, reopened, 'recall-value', { key: 'draft' }, auth)).toMatchObject({ found: false });
    expect(await callTool(baseUrl, reopened, 'recall-value', { key: 'theme', scope: 'user' }, auth)).toMatchObject({
      found: true,
    });
  });
});
