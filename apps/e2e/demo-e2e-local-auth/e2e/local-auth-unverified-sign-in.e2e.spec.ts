/**
 * E2E: a local server without an `authenticate` verifier says at startup that the typed email names the user, and
 * marks that email `email_verified: false` in the token. A server with a verifier says nothing.
 */
import { expect, TestServer } from '@frontmcp/testing';
import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { browserFetch } from './browser-fetch';

const NOTE = 'the email typed on the sign-in page names the user';
const REDIRECT_URI = 'http://127.0.0.1:65013/callback';

function startServer(entry: string): Promise<TestServer> {
  return TestServer.start({
    command: `npx tsx apps/e2e/demo-e2e-local-auth/src/${entry}`,
    project: 'demo-e2e-local-auth',
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    env: { JWT_SECRET: 'local-auth-unverified-e2e-secret-32-bytes', REQUIRE_EMAIL: 'true' },
  });
}

describe('local sign-in without a verifier', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer('main.ts');
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('says at startup that the typed email names the user', () => {
    expect(server.getLogs().filter((line) => line.includes(NOTE))).toHaveLength(1);
  });

  it('marks the typed email unverified in the token', async () => {
    const verifier = generateCodeVerifier();
    const authorizeUrl = new URL(`${server.info.baseUrl}/oauth/authorize`);
    authorizeUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: 'e2e-unverified',
      redirect_uri: REDIRECT_URI,
      code_challenge: sha256Base64url(verifier),
      code_challenge_method: 'S256',
      scope: 'read',
    }).toString();
    const page = await browserFetch(authorizeUrl.toString(), { method: 'GET', redirect: 'manual' });
    const pendingAuthId = (await page.text()).match(/name="pending_auth_id"\s+value="([^"]+)"/)?.[1] ?? '';

    const callbackUrl = new URL(`${server.info.baseUrl}/oauth/callback`);
    callbackUrl.search = new URLSearchParams({ pending_auth_id: pendingAuthId, email: 'admin@example.com' }).toString();
    const callback = await browserFetch(callbackUrl.toString(), { method: 'GET', redirect: 'manual' });
    const code = new URL(callback.headers.get('location') ?? server.info.baseUrl).searchParams.get('code') ?? '';

    const tokenResponse = await browserFetch(`${server.info.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        client_id: 'e2e-unverified',
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenResponse.status).toBe(200);
    const token = ((await tokenResponse.json()) as { access_token: string }).access_token;
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

    expect(claims.email).toBe('admin@example.com');
    expect(claims.email_verified).toBe(false);
  });
});

describe('local sign-in with an authenticate verifier', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer('main.authenticate.ts');
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('says nothing about the typed email at startup', () => {
    expect(server.getLogs().filter((line) => line.includes(NOTE))).toEqual([]);
  });
});
