/**
 * With the default in-memory token storage, the server keeps at most 10,000 sign-ins waiting at once (the oldest
 * goes first), and `/oauth/authorize` refuses a `state` or `scope` longer than 4,096 characters.
 */
import { expect, TestServer } from '@frontmcp/testing';
import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { browserFetch } from './browser-fetch';

const REDIRECT_URI = 'http://127.0.0.1:9876/callback';
const CLIENT_ID = 'local-test-client';
const PENDING_LIMIT = 10_000;
const PARAM_LIMIT = 4096;

function authorizeUrl(baseUrl: string, params: { state?: string; scope?: string } = {}): string {
  const url = new URL(`${baseUrl}/oauth/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', CLIENT_ID);
  url.searchParams.set('redirect_uri', REDIRECT_URI);
  url.searchParams.set('code_challenge', sha256Base64url(generateCodeVerifier()));
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('scope', params.scope ?? 'read');
  if (params.state) url.searchParams.set('state', params.state);
  return url.toString();
}

async function startSignIn(baseUrl: string): Promise<string> {
  const page = await browserFetch(authorizeUrl(baseUrl), { redirect: 'manual' });
  expect(page.status).toBe(200);
  return (await page.text()).match(/name="pending_auth_id"\s+value="([^"]+)"/)?.[1] ?? '';
}

function completeSignIn(baseUrl: string, pendingAuthId: string): Promise<Response> {
  const url = new URL(`${baseUrl}/oauth/callback`);
  url.searchParams.set('pending_auth_id', pendingAuthId);
  return browserFetch(url.toString(), { redirect: 'manual' });
}

describe('LOCAL-mode auth: waiting sign-ins and parameter lengths', () => {
  let server: TestServer;
  let baseUrl: string;

  beforeAll(async () => {
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-local-auth/src/main.ts',
      project: 'demo-e2e-local-auth',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
    });
    baseUrl = server.info.baseUrl;
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('shows the login page for a state and a scope of 4,096 characters', async () => {
    const response = await fetch(
      authorizeUrl(baseUrl, { state: 's'.repeat(PARAM_LIMIT), scope: `read ${'r'.repeat(PARAM_LIMIT - 5)}` }),
      { redirect: 'manual' },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('name="pending_auth_id"');
  });

  it('refuses a state longer than 4,096 characters with invalid_request', async () => {
    const response = await fetch(authorizeUrl(baseUrl, { state: 's'.repeat(PARAM_LIMIT + 1) }), { redirect: 'manual' });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('invalid_request');
  });

  it('refuses a scope longer than 4,096 characters with invalid_request', async () => {
    const response = await fetch(authorizeUrl(baseUrl, { scope: `read ${'r'.repeat(PARAM_LIMIT)}` }), {
      redirect: 'manual',
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('invalid_request');
  });

  it('drops the oldest waiting sign-in once 10,000 newer ones wait, and later sign-ins still complete', async () => {
    const oldest = await startSignIn(baseUrl);
    expect(oldest).not.toBe('');

    for (let sent = 0; sent < PENDING_LIMIT; sent += 50) {
      const statuses = await Promise.all(
        Array.from({ length: 50 }, async () => {
          const response = await fetch(authorizeUrl(baseUrl), { redirect: 'manual' });
          await response.arrayBuffer();
          return response.status;
        }),
      );
      expect(statuses.every((status) => status === 200)).toBe(true);
    }

    const dropped = await completeSignIn(baseUrl, oldest);
    expect(dropped.status).toBe(400);
    expect(await dropped.text()).toContain('expired');

    const fresh = await completeSignIn(baseUrl, await startSignIn(baseUrl));
    expect([302, 303]).toContain(fresh.status);
    expect(new URL(fresh.headers.get('location') ?? baseUrl).searchParams.get('code')).toBeTruthy();
  }, 300_000);
});
