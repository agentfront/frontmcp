/**
 * E2E: a local server whose `login.fields` replace the email input, with no `authenticate` verifier, no field named
 * `email` and the email still required. Nothing on its login page can give an email, so it says so at startup, and a
 * sign-in is still refused with `400 Email is required`: who may sign in is unchanged.
 */
import { expect, TestServer } from '@frontmcp/testing';
import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { browserFetch } from './browser-fetch';

const NOTE = 'auth.login.fields replace the email input';

function startServer(env: Record<string, string>): Promise<TestServer> {
  return TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-local-auth/src/main.ts',
    project: 'demo-e2e-local-auth',
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    env: { JWT_SECRET: 'local-auth-login-fields-e2e-secret-32bytes', REQUIRE_EMAIL: 'true', ...env },
  });
}

describe('login.fields with no way to give an email', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer({ LOGIN_API_KEY_FIELDS: '1' });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('says so in a warning at startup', () => {
    expect(server.getLogs().filter((line) => line.includes(NOTE))).toHaveLength(1);
  });

  it('shows the custom field in place of the email input, and still refuses the sign-in', async () => {
    const authorizeUrl = new URL(`${server.info.baseUrl}/oauth/authorize`);
    authorizeUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: 'e2e-login-fields',
      redirect_uri: 'http://127.0.0.1:65011/callback',
      code_challenge: sha256Base64url(generateCodeVerifier()),
      code_challenge_method: 'S256',
      scope: 'read',
    }).toString();
    const loginPage = await browserFetch(authorizeUrl.toString(), { method: 'GET', redirect: 'manual' });
    const html = await loginPage.text();
    expect(loginPage.status).toBe(200);
    expect(html).toContain('name="apiKey"');
    expect(html).not.toContain('name="email"');

    const pendingAuthId = html.match(/name="pending_auth_id"\s+value="([^"]+)"/)?.[1] ?? '';
    const callbackUrl = new URL(`${server.info.baseUrl}/oauth/callback`);
    callbackUrl.search = new URLSearchParams({ pending_auth_id: pendingAuthId, apiKey: 'sk-anything' }).toString();
    const callback = await browserFetch(callbackUrl.toString(), { method: 'GET', redirect: 'manual' });

    expect(callback.status).toBe(400);
    expect(await callback.text()).toContain('Email is required');
  });
});

describe('a local server without login.fields', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer({});
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('logs no such warning', () => {
    expect(server.getLogs().filter((line) => line.includes(NOTE))).toHaveLength(0);
  });
});
