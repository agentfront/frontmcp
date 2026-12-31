// An "authorize this app" link in remote mode: the user it was made for signs in at the provider and gets a grant of
// both apps, next to the grant of the first sign-in. Each grant keeps the provider token of its own sign-in.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { decodeJwt } from 'jose';

import { expect, MockOAuthServer, test, TestTokenFactory, type McpTestClient } from '@frontmcp/testing';
import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { browserFetch, clearBrowserCookies } from './browser-fetch';

const UPSTREAM_CLIENT_ID = 'remote-proxy-client';
const CLIENT_ID = 'e2e-app-links-client';
const CLIENT_REDIRECT = 'http://127.0.0.1:65012/callback';
const ADA = 'employee-ada';
const BOB = 'employee-bob';

interface TestedServer {
  info: { baseUrl: string };
  createClient(options: { token: string }): Promise<McpTestClient>;
}

interface Tokens {
  access: string;
  refresh: string;
}

let upstreamServer: MockOAuthServer;

/** The provider's account API: answers with the user and the sign-in the bearer token was issued for. */
const accountApi = createServer((request, response) => {
  const { sub, sign_in: signIn } = decodeJwt((request.headers.authorization ?? '').replace('Bearer ', ''));
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify({ sub, signIn }));
});

beforeAll(async () => {
  upstreamServer = new MockOAuthServer(new TestTokenFactory({ audience: UPSTREAM_CLIENT_ID }), {
    autoApprove: true,
    clientId: UPSTREAM_CLIENT_ID,
    validRedirectUris: ['http://localhost:*/oauth/provider/upstream/callback'],
    debug: process.env['DEBUG'] === '1',
  });
  await upstreamServer.start();
  await new Promise<void>((resolve) => accountApi.listen(0, '127.0.0.1', resolve));
  process.env['UPSTREAM_ISSUER'] = upstreamServer.info.issuer;
  process.env['UPSTREAM_CLIENT_ID'] = UPSTREAM_CLIENT_ID;
  process.env['UPSTREAM_ACCOUNT_API'] = `http://127.0.0.1:${(accountApi.address() as AddressInfo).port}/account`;
});

afterAll(async () => {
  delete process.env['UPSTREAM_ISSUER'];
  delete process.env['UPSTREAM_CLIENT_ID'];
  delete process.env['UPSTREAM_ACCOUNT_API'];
  await new Promise((resolve) => accountApi.close(resolve));
  await upstreamServer?.stop();
});

/** Make the provider sign the next user in as `sub`; its tokens name the sign-in `signIn`. */
function signInNextAs(sub: string, signIn: string): void {
  upstreamServer.setTestUser({ sub, email: `${sub}@example.com`, claims: { sign_in: signIn } });
}

function postForm(url: string, form: Record<string, string>): Promise<Response> {
  return browserFetch(url, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
}

function approveClient(pageUrl: string, html: string): Promise<Response> {
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? '';
  const action = /<form method="POST" action="([^"]*)"/.exec(html)?.[1] ?? '';
  return postForm(new URL(action, pageUrl).toString(), {
    csrf: field('csrf'),
    consent_session: field('consent_session'),
  });
}

/** Open `/oauth/authorize` with `params` and go through the provider: ends at the client's code, or on a page. */
async function openSignIn(baseUrl: string, params: Record<string, string>) {
  const verifier = generateCodeVerifier();
  const authorize = new URL(`${baseUrl}/oauth/authorize`);
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: CLIENT_REDIRECT,
    code_challenge: sha256Base64url(verifier),
    code_challenge_method: 'S256',
    scope: 'openid profile email',
    ...params,
  }).toString();

  const visited: string[] = [];
  let current = authorize.toString();
  for (let hop = 0; hop < 10; hop++) {
    visited.push(new URL(current).origin);
    let response = await browserFetch(current, { redirect: 'manual' });
    let html = await response.text();
    if (html.includes('Approve this app')) {
      response = await approveClient(current, html);
      html = await response.text();
    }
    const location = response.headers.get('location');
    const atProvider = visited.includes(upstreamServer.info.baseUrl);
    if (!location) return { atProvider, status: response.status, html, code: null, verifier };
    const next = new URL(location, current);
    if (`${next.origin}${next.pathname}` === CLIENT_REDIRECT) {
      return { atProvider, status: response.status, html, code: next.searchParams.get('code'), verifier };
    }
    current = next.toString();
  }
  throw new Error('The sign-in reached neither the client nor a page');
}

async function tokensFrom(baseUrl: string, form: Record<string, string>): Promise<Tokens> {
  const response = await postForm(`${baseUrl}/oauth/token`, { client_id: CLIENT_ID, ...form });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { access_token: string; refresh_token: string };
  return { access: body.access_token, refresh: body.refresh_token };
}

async function signIn(baseUrl: string, params: Record<string, string>): Promise<Tokens> {
  const { atProvider, code, verifier } = await openSignIn(baseUrl, params);
  expect({ atProvider, code }).toEqual({ atProvider: true, code: expect.any(String) });
  return tokensFrom(baseUrl, {
    grant_type: 'authorization_code',
    code: String(code),
    redirect_uri: CLIENT_REDIRECT,
    code_verifier: verifier,
  });
}

const refresh = (baseUrl: string, { refresh: refreshToken }: Tokens) =>
  tokensFrom(baseUrl, { grant_type: 'refresh_token', refresh_token: refreshToken });

async function callTool(server: TestedServer, { access }: Tokens, name: string, args: Record<string, unknown> = {}) {
  const client = await server.createClient({ token: access });
  try {
    return await client.tools.call(name, args);
  } finally {
    await client.disconnect();
  }
}

/** What the provider's account API answers to the Profile app when it is called with `tokens`. */
async function accountOf(server: TestedServer, tokens: Tokens): Promise<unknown> {
  const result = await callTool(server, tokens, 'account');
  expect(result).toBeSuccessful();
  return result.json();
}

/** The parameters of the link a tool of the Notes app answers with, for a token that doesn't cover the app. */
async function linkToNotes(server: TestedServer, tokens: Tokens): Promise<Record<string, string>> {
  const refused = await callTool(server, tokens, 'read-note');
  expect(refused.raw._meta).toMatchObject({ code: 'AUTHORIZATION_REQUIRED', authUrl: expect.any(String) });
  const link = new URL(String(refused.raw._meta?.['authUrl']), server.info.baseUrl);
  expect(link.searchParams.get('ticket')).toBeTruthy();
  return Object.fromEntries(link.searchParams);
}

const appsOf = ({ access }: Tokens) => [...(decodeJwt(access)['authorized_apps'] as string[])].sort();

test.describe('An "authorize this app" link in remote mode', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote-proxy/src/main.ts',
    project: 'demo-e2e-remote-proxy',
    env: { JWT_SECRET: 'remote-proxy-e2e-shared-secret-0123456789', INCREMENTAL_AUTH: '1' },
  });

  beforeEach(() => clearBrowserCookies());

  for (const browser of ['the browser of the first sign-in', 'another browser']) {
    test(`adds the app after a sign-in at the provider, opened in ${browser}`, async ({ server }) => {
      const { baseUrl } = server.info;
      signInNextAs(ADA, 'first');
      const first = await signIn(baseUrl, { apps: 'profile' });
      expect(appsOf(first)).toEqual(['profile']);
      expect(await accountOf(server, first)).toEqual({ sub: ADA, signIn: 'first' });

      const link = await linkToNotes(server, first);
      if (browser === 'another browser') clearBrowserCookies();
      signInNextAs(ADA, 'second');
      const both = await signIn(baseUrl, link);

      expect(appsOf(both)).toEqual(['notes', 'profile']);
      expect(await callTool(server, both, 'keep-note', { note: browser })).toBeSuccessful();
      expect((await callTool(server, both, 'read-note')).json()).toMatchObject({ note: browser });
      expect(await accountOf(server, both)).toEqual({ sub: ADA, signIn: 'second' });
      expect(await accountOf(server, first)).toEqual({ sub: ADA, signIn: 'first' });

      const firstRefreshed = await refresh(baseUrl, first);
      const bothRefreshed = await refresh(baseUrl, both);

      expect(appsOf(firstRefreshed)).toEqual(['profile']);
      expect(await accountOf(server, firstRefreshed)).toEqual({ sub: ADA, signIn: 'first' });
      expect(appsOf(bothRefreshed)).toEqual(['notes', 'profile']);
      expect((await callTool(server, bothRefreshed, 'read-note')).json()).toMatchObject({ note: browser });
      expect(await accountOf(server, bothRefreshed)).toEqual({ sub: ADA, signIn: 'second' });
    });
  }

  test('gives another user at the provider no code, and leaves the grant of its own user as it is', async ({
    server,
  }) => {
    const { baseUrl } = server.info;
    signInNextAs(ADA, 'first');
    const ada = await signIn(baseUrl, { apps: 'profile' });
    const link = await linkToNotes(server, ada);

    clearBrowserCookies();
    signInNextAs(BOB, 'second');
    const answer = await openSignIn(baseUrl, link);

    expect(answer).toMatchObject({ atProvider: true, status: 400, code: null });
    expect(answer.html).toContain('This link adds an app for another account');
    await linkToNotes(server, ada);
    const refreshed = await refresh(baseUrl, ada);
    expect(appsOf(refreshed)).toEqual(['profile']);
    expect(await accountOf(server, refreshed)).toEqual({ sub: ADA, signIn: 'first' });

    const bob = await signIn(baseUrl, { apps: 'profile' });
    expect(appsOf(bob)).toEqual(['profile']);
    expect(await accountOf(server, bob)).toEqual({ sub: BOB, signIn: 'second' });
  });
});
