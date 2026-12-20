// Incremental authorization keeps the claims of the sign-in, so the caller's tenant is the same after adding an app.
import { expect, TestServer } from '@frontmcp/testing';
import { base64urlDecode, generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { browserFetch } from './browser-fetch';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-orchestrated/src/main.incremental-tenant.ts';
const REDIRECT_URI = 'http://127.0.0.1:9877/callback';
const CLIENT_ID = 'incremental-tenant-client';
const API_KEY = 'sk-test-tenant-key';

function claimsOf(jwt: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(base64urlDecode(jwt.split('.')[1]))) as Record<string, unknown>;
}

/** Authorize, complete the callback with `fields`, and exchange the code for an access token. */
async function signIn(
  baseUrl: string,
  params: Record<string, string>,
  fields: Record<string, string> = {},
): Promise<string> {
  const verifier = generateCodeVerifier();
  const authorize = new URL(`${baseUrl}/oauth/authorize`);
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    code_challenge: sha256Base64url(verifier),
    code_challenge_method: 'S256',
    scope: 'read write',
    ...params,
  }).toString();
  const page = await browserFetch(authorize.toString(), { redirect: 'manual' });
  expect(page.status).toBe(200);
  const pendingAuthId = /name="pending_auth_id"\s+value="([^"]+)"/.exec(await page.text())?.[1] ?? '';
  expect(pendingAuthId).not.toBe('');

  const callback = new URL(`${baseUrl}/oauth/callback`);
  callback.search = new URLSearchParams({ pending_auth_id: pendingAuthId, ...fields }).toString();
  const redirect = await browserFetch(callback.toString(), { redirect: 'manual' });
  expect([302, 303]).toContain(redirect.status);
  const code = new URL(redirect.headers.get('location') ?? baseUrl).searchParams.get('code') ?? '';

  const token = await browserFetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      code_verifier: verifier,
    }).toString(),
  });
  expect(token.status).toBe(200);
  return ((await token.json()) as { access_token: string }).access_token;
}

async function rpc(baseUrl: string, token: string, body: unknown, sessionId?: string): Promise<Response> {
  return browserFetch(`${baseUrl}/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function callTool(baseUrl: string, token: string, name: string, args: Record<string, unknown>): Promise<any> {
  const init = await rpc(baseUrl, token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tenant-e2e', version: '1.0' } },
  });
  const sessionId = init.headers.get('mcp-session-id') ?? '';
  const res = await rpc(
    baseUrl,
    token,
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
    sessionId,
  );
  const text = await res.text();
  const data = text.split('\n').find((line) => line.startsWith('data:'));
  return JSON.parse(data ? data.slice('data:'.length) : text);
}

describe('Incremental authorization on a server with auth.tenant', () => {
  let server: TestServer;
  let baseUrl: string;

  beforeAll(async () => {
    server = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-orchestrated',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
    });
    baseUrl = server.info.baseUrl;
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('keeps the tenant claim of the sign-in in the token that adds an app', async () => {
    const first = await signIn(baseUrl, { apps: 'Notes' }, { apiKey: API_KEY });
    expect(claimsOf(first)).toMatchObject({ org_id: 'acme', plan: 'enterprise', authorized_apps: ['Notes'] });

    const denied = await callTool(baseUrl, first, 'create-task', { title: 'needs Tasks' });
    expect(denied.result?._meta?.['code']).toBe('AUTHORIZATION_REQUIRED');
    const ticket = new URL(String(denied.result._meta['authUrl']), baseUrl).searchParams.get('ticket') ?? '';
    expect(ticket).not.toBe('');

    const expanded = await signIn(baseUrl, { ticket });
    expect(claimsOf(expanded)).toMatchObject({ org_id: 'acme', plan: 'enterprise' });
    expect(new Set(claimsOf(expanded)['authorized_apps'] as string[])).toEqual(new Set(['Notes', 'Tasks']));

    const allowed = await callTool(baseUrl, expanded, 'create-task', { title: 'now allowed' });
    expect(allowed.error).toBeUndefined();
    expect(allowed.result?.isError).toBeFalsy();
  }, 60000);
});
