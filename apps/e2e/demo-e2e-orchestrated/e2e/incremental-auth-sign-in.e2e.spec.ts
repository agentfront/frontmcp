// By default an "authorize this app" link asks for a sign-in outside the browser that signed its user in, and adds the
// app only for its user and only for the client whose session got the link.
import { expect, TestServer } from '@frontmcp/testing';
import { base64urlDecode, generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { browserFetch, clearBrowserCookies } from './browser-fetch';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-orchestrated/src/main.incremental-sign-in.ts';
const REDIRECT_URI = 'http://127.0.0.1:9878/callback';
const CLIENT_ID = 'incremental-sign-in-client';
const OTHER_CLIENT_ID = 'incremental-sign-in-other-client';
const ADA_KEY = 'sk-test-ada';
const BOB_KEY = 'sk-test-bob';

function claimsOf(jwt: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(base64urlDecode(jwt.split('.')[1]))) as Record<string, unknown>;
}

/** Open `/oauth/authorize` as `clientId`; returns the page and its PKCE verifier. */
async function openAuthorize(baseUrl: string, clientId: string, params: Record<string, string>) {
  const verifier = generateCodeVerifier();
  const authorize = new URL(`${baseUrl}/oauth/authorize`);
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: sha256Base64url(verifier),
    code_challenge_method: 'S256',
    scope: 'read write',
    ...params,
  }).toString();
  const page = await browserFetch(authorize.toString(), { redirect: 'manual' });
  expect(page.status).toBe(200);
  const html = await page.text();
  const pendingAuthId = /name="pending_auth_id"\s+value="([^"]+)"/.exec(html)?.[1] ?? '';
  expect(pendingAuthId).not.toBe('');
  return { html, pendingAuthId, verifier };
}

function submitSignIn(baseUrl: string, pendingAuthId: string, fields: Record<string, string>): Promise<Response> {
  const callback = new URL(`${baseUrl}/oauth/callback`);
  callback.search = new URLSearchParams({ pending_auth_id: pendingAuthId, ...fields }).toString();
  return browserFetch(callback.toString(), { redirect: 'manual' });
}

const setsBrowserCookie = (response: Response) =>
  response.headers.getSetCookie().some((cookie) => cookie.includes('frontmcp_browser='));

async function exchange(baseUrl: string, clientId: string, redirect: Response, verifier: string): Promise<string> {
  expect([302, 303]).toContain(redirect.status);
  const code = new URL(redirect.headers.get('location') ?? baseUrl).searchParams.get('code') ?? '';
  const token = await browserFetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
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
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sign-in-e2e', version: '1.0' } },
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

describe('Incremental authorization with incrementalAuth.requireSignIn by default', () => {
  let server: TestServer;
  let baseUrl: string;
  let adaToken: string;

  /** A fresh "authorize this app" ticket for Tasks, from a tool call Ada's token does not cover. */
  async function ticketForAda(): Promise<string> {
    const denied = await callTool(baseUrl, adaToken, 'create-task', { title: 'needs Tasks' });
    expect(denied.result?._meta?.['code']).toBe('AUTHORIZATION_REQUIRED');
    const ticket = new URL(String(denied.result._meta['authUrl']), baseUrl).searchParams.get('ticket') ?? '';
    expect(ticket).not.toBe('');
    return ticket;
  }

  beforeAll(async () => {
    server = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-orchestrated',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
    });
    baseUrl = server.info.baseUrl;
    const first = await openAuthorize(baseUrl, CLIENT_ID, { apps: 'Notes' });
    adaToken = await exchange(
      baseUrl,
      CLIENT_ID,
      await submitSignIn(baseUrl, first.pendingAuthId, { apiKey: ADA_KEY }),
      first.verifier,
    );
    expect(claimsOf(adaToken)).toMatchObject({ sub: 'user-ada', authorized_apps: ['Notes'] });
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('refuses a ticket presented by another client than the one whose session got it', async () => {
    const authorize = new URL(`${baseUrl}/oauth/authorize`);
    authorize.search = new URLSearchParams({
      response_type: 'code',
      client_id: OTHER_CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code_challenge: sha256Base64url(generateCodeVerifier()),
      code_challenge_method: 'S256',
      scope: 'read write',
      ticket: await ticketForAda(),
    }).toString();

    const refused = await browserFetch(authorize.toString(), { redirect: 'manual' });

    expect(refused.status).toBe(400);
    const html = await refused.text();
    expect(html).toContain('This link was made for another app');
    expect(html).not.toContain('pending_auth_id');
  }, 60000);

  it('adds the app without a sign-in in the browser that signed its user in, and sets no browser cookie', async () => {
    const { html, pendingAuthId, verifier } = await openAuthorize(baseUrl, CLIENT_ID, { ticket: await ticketForAda() });
    expect(html).toContain('Authorization Required');
    expect(html).not.toContain('name="apiKey"');

    const authorized = await submitSignIn(baseUrl, pendingAuthId, {});
    expect(setsBrowserCookie(authorized)).toBe(false);
    const expanded = await exchange(baseUrl, CLIENT_ID, authorized, verifier);

    expect(claimsOf(expanded)).toMatchObject({ sub: 'user-ada', client_id: CLIENT_ID });
    expect(new Set(claimsOf(expanded)['authorized_apps'] as string[])).toEqual(new Set(['Notes', 'Tasks']));
  }, 60000);

  describe('in another browser', () => {
    let ticket: string;

    beforeEach(async () => {
      ticket = await ticketForAda();
      clearBrowserCookies();
    });

    it('shows the sign-in page, and gives no code without one', async () => {
      const { html, pendingAuthId } = await openAuthorize(baseUrl, CLIENT_ID, { ticket });
      expect(html).toContain('name="apiKey"');
      expect(html).not.toContain('Authorization Required');

      const submitted = await submitSignIn(baseUrl, pendingAuthId, {});

      expect(submitted.status).toBe(200);
      expect(submitted.headers.get('location')).toBeNull();
    }, 60000);

    it('refuses a sign-in as another user, with no code', async () => {
      const { pendingAuthId } = await openAuthorize(baseUrl, CLIENT_ID, { ticket });

      const refused = await submitSignIn(baseUrl, pendingAuthId, { apiKey: BOB_KEY });

      expect(refused.status).toBe(400);
      expect(refused.headers.get('location')).toBeNull();
      expect(await refused.text()).toContain('another account than the one you signed in with');
    }, 60000);

    it('adds the app when the same user signs in, and sets no browser cookie', async () => {
      const { pendingAuthId, verifier } = await openAuthorize(baseUrl, CLIENT_ID, { ticket });

      const signedIn = await submitSignIn(baseUrl, pendingAuthId, { apiKey: ADA_KEY });
      expect(setsBrowserCookie(signedIn)).toBe(false);
      const expanded = await exchange(baseUrl, CLIENT_ID, signedIn, verifier);

      expect(claimsOf(expanded)['sub']).toBe('user-ada');
      expect(new Set(claimsOf(expanded)['authorized_apps'] as string[])).toEqual(new Set(['Notes', 'Tasks']));
      const allowed = await callTool(baseUrl, expanded, 'create-task', { title: 'now allowed' });
      expect(allowed.error).toBeUndefined();
      expect(allowed.result?.isError).toBeFalsy();
    }, 60000);
  });
});

describe('Incremental authorization with connect.requireSignedInBrowser: false', () => {
  let server: TestServer;
  let baseUrl: string;

  beforeAll(async () => {
    clearBrowserCookies();
    server = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-orchestrated',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
      env: { REQUIRE_SIGNED_IN_BROWSER: 'false' },
    });
    baseUrl = server.info.baseUrl;
  }, 90000);

  afterAll(async () => {
    clearBrowserCookies();
    if (server) await server.stop();
  });

  it('adds the app without a second sign-in in the browser that signed its user in', async () => {
    const first = await openAuthorize(baseUrl, CLIENT_ID, { apps: 'Notes' });
    const signedIn = await submitSignIn(baseUrl, first.pendingAuthId, { apiKey: ADA_KEY });
    expect(setsBrowserCookie(signedIn)).toBe(true);
    const adaToken = await exchange(baseUrl, CLIENT_ID, signedIn, first.verifier);
    const denied = await callTool(baseUrl, adaToken, 'create-task', { title: 'needs Tasks' });
    const ticket = new URL(String(denied.result?._meta?.['authUrl']), baseUrl).searchParams.get('ticket') ?? '';
    expect(ticket).not.toBe('');

    const { html, pendingAuthId, verifier } = await openAuthorize(baseUrl, CLIENT_ID, { ticket });
    expect(html).toContain('Authorization Required');
    expect(html).not.toContain('name="apiKey"');
    const authorized = await submitSignIn(baseUrl, pendingAuthId, {});
    expect(setsBrowserCookie(authorized)).toBe(false);
    const expanded = await exchange(baseUrl, CLIENT_ID, authorized, verifier);

    expect(claimsOf(expanded)['sub']).toBe('user-ada');
    expect(new Set(claimsOf(expanded)['authorized_apps'] as string[])).toEqual(new Set(['Notes', 'Tasks']));
  }, 60000);
});
