// Remote mode with a provider of two issuers: a sign-in kept from before the issuer of its user was recorded.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createTokenStorageAdapter,
  grantSubjectOf,
  providerNamesOtherIssuers,
  StorageFederatedAuthSessionStore,
} from '@frontmcp/auth';
import { expect, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';
import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { browserFetch } from './browser-fetch';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-remote-proxy/src/main.ts';
const JWT_SECRET = 'remote-proxy-before-upgrade-e2e-secret-0123456789';
const PARTNER_ISSUER = 'https://partner.example.com';
const SUBJECT = 'employee-2002';
const UPSTREAM_CLIENT_ID = 'remote-proxy-client';
const CLIENT_REDIRECT = 'http://127.0.0.1:65012/callback';

/** Walk a sign-in of the client until a page answers; returns that page and its URL. */
async function signInToPage(baseUrl: string): Promise<{ page: Response; url: string }> {
  const authorize = new URL(`${baseUrl}/oauth/authorize`);
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: 'e2e-before-upgrade-client',
    redirect_uri: CLIENT_REDIRECT,
    code_challenge: sha256Base64url(generateCodeVerifier()),
    code_challenge_method: 'S256',
    scope: 'openid profile email',
    state: 'e2e-before-upgrade-state',
  }).toString();
  let current = authorize.toString();
  for (let hop = 0; hop < 10; hop++) {
    const response = await browserFetch(current, { redirect: 'manual' });
    const location = response.headers.get('location');
    if (location === null) return { page: response, url: current };
    current = new URL(location, current).toString();
  }
  throw new Error('The sign-in did not reach a page');
}

function fieldOf(html: string, name: string): string {
  return new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? '';
}

/** Remove the issuer of the user from a kept sign-in, as a sign-in started before the upgrade was stored. */
async function forgetIssuerOf(sqlitePath: string, sessionId: string): Promise<void> {
  const storage = await createTokenStorageAdapter({ sqlite: { path: sqlitePath } });
  try {
    const sessions = new StorageFederatedAuthSessionStore(storage, {
      encryptionKey: new TextEncoder().encode(JWT_SECRET),
      serverName: 'Demo Remote OAuth Proxy',
    });
    const session = await sessions.get(sessionId);
    if (!session) throw new Error('The sign-in is not kept');
    delete session.userInfo.subjectIssuer;
    delete session.userInfo.subjectOrigin;
    await sessions.update(session);
  } finally {
    await storage.disconnect();
  }
}

describe('Remote mode with a provider of two issuers, for a sign-in kept from before the upgrade', () => {
  let directory: string;
  let upstream: MockOAuthServer;
  let server: TestServer;
  let sqlitePath: string;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'frontmcp-remote-before-upgrade-'));
    sqlitePath = join(directory, 'tokens.sqlite');
    upstream = new MockOAuthServer(new TestTokenFactory({ audience: UPSTREAM_CLIENT_ID }), {
      autoApprove: true,
      testUser: { sub: SUBJECT },
      clientId: UPSTREAM_CLIENT_ID,
      validRedirectUris: ['http://localhost:*/oauth/provider/upstream/callback'],
      debug: process.env['DEBUG'] === '1',
    });
    await upstream.start();
    server = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-remote-proxy',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
      env: {
        JWT_SECRET,
        UPSTREAM_ISSUER: upstream.info.issuer,
        UPSTREAM_CLIENT_ID,
        UPSTREAM_ADDITIONAL_ISSUERS: PARTNER_ISSUER,
        TOKEN_STORAGE_SQLITE_PATH: sqlitePath,
      },
    });
  }, 120000);

  afterAll(async () => {
    await server?.stop();
    await upstream?.stop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it('asks the user to sign in again before the client approval is remembered', async () => {
    upstream.setTestUser({ sub: SUBJECT, email: `${SUBJECT}@example.com`, claims: { iss: PARTNER_ISSUER } });
    const { page, url } = await signInToPage(server.info.baseUrl);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Approve this app');
    await forgetIssuerOf(sqlitePath, fieldOf(html, 'consent_session'));

    const action = /<form method="POST" action="([^"]*)"/.exec(html)?.[1] ?? '';
    const submitted = await browserFetch(new URL(action, url).toString(), {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        csrf: fieldOf(html, 'csrf'),
        consent_session: fieldOf(html, 'consent_session'),
      }).toString(),
    });

    expect(submitted.status).toBe(400);
    expect(await submitted.text()).toContain('Sign in again');

    upstream.setTestUser({ sub: SUBJECT, email: `${SUBJECT}@example.com`, claims: { iss: upstream.info.issuer } });
    const ownIssuerUser = await signInToPage(server.info.baseUrl);
    expect(ownIssuerUser.page.status).toBe(200);
    expect(await ownIssuerUser.page.text()).toContain('Approve this app');
  });

  it('refuses it as grantSubjectOf of @frontmcp/auth decides for this provider, and keeps an issuer it names', () => {
    const provider = { additionalIssuers: [PARTNER_ISSUER] };
    const policy = {
      mode: 'remote' as const,
      providerIssuer: upstream.info.issuer,
      providerNamesOtherIssuers: providerNamesOtherIssuers(provider, upstream.info.issuer),
    };

    expect(grantSubjectOf({}, policy)).toBe('sign_in_again');
    expect(grantSubjectOf({ subjectIssuer: PARTNER_ISSUER }, policy)).toEqual({
      subjectIssuer: PARTNER_ISSUER,
      subjectOrigin: 'issuer',
    });
  });
});
