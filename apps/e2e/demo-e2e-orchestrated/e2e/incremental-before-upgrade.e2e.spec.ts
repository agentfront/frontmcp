// Local mode with providers: an incremental authorization kept from before its record named who named its user.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createTokenStorageAdapter,
  signIncrementalAuthTicket,
  StorageAuthorizationStore,
  tokenStorageKeyHashSecret,
} from '@frontmcp/auth';
import { expect, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';
import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { browserFetch } from './browser-fetch';
import { ticketAudienceOf } from './ticket-audience';

const JWT_SECRET = 'orchestrated-before-upgrade-e2e-secret-0123456789';

/** The pending authorization an incremental authorize for the GitHub app keeps for `user-1`. */
async function incrementalPendingAuthId(baseUrl: string): Promise<string> {
  const ticket = signIncrementalAuthTicket(
    { sub: 'user-1', appId: 'github', subjectOrigin: 'server', audience: ticketAudienceOf(baseUrl) },
    JWT_SECRET,
  );
  const authorize = new URL(`${baseUrl}/oauth/authorize`);
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: 'e2e-client',
    redirect_uri: 'http://127.0.0.1:65000/callback',
    code_challenge: sha256Base64url(generateCodeVerifier()),
    code_challenge_method: 'S256',
    scope: 'openid',
    state: 'e2e-state',
    mode: 'incremental',
    app: 'github',
    ticket,
  }).toString();
  const page = await browserFetch(authorize.toString(), { redirect: 'manual' });
  const html = await page.text();
  expect(html).toContain('Authorization Required');
  return /name="pending_auth_id" value="([^"]+)"/.exec(html)?.[1] ?? '';
}

/** Remove who named the user from a kept pending authorization, as one stored before the upgrade was. */
async function forgetOriginOf(sqlitePath: string, pendingAuthId: string): Promise<void> {
  const config = { sqlite: { path: sqlitePath } };
  const storage = await createTokenStorageAdapter(config);
  try {
    const store = new StorageAuthorizationStore(storage, {
      keyHashSecret: tokenStorageKeyHashSecret(config, JWT_SECRET),
      serverName: 'Demo Multi-Provider Orchestrated Auth',
    });
    const pending = await store.getPendingAuthorization(pendingAuthId);
    if (!pending) throw new Error('The pending authorization is not kept');
    delete pending.incrementalSubjectOrigin;
    await store.storePendingAuthorization(pending);
  } finally {
    await storage.disconnect();
  }
}

function callbackOf(baseUrl: string, pendingAuthId: string): Promise<Response> {
  const callback = new URL(`${baseUrl}/oauth/callback`);
  callback.searchParams.set('pending_auth_id', pendingAuthId);
  return browserFetch(callback.toString(), { redirect: 'manual' });
}

describe('Local mode with providers, for an incremental authorization kept from before the upgrade', () => {
  let directory: string;
  let github: MockOAuthServer;
  let server: TestServer;
  let sqlitePath: string;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'frontmcp-incremental-before-upgrade-'));
    sqlitePath = join(directory, 'tokens.sqlite');
    github = new MockOAuthServer(new TestTokenFactory({ issuer: 'https://github.mock.local' }), {
      autoApprove: true,
      testUser: { sub: 'github-user-123' },
      clientId: 'github-client',
      validRedirectUris: ['http://localhost:*/oauth/provider/github/callback'],
    });
    await github.start();
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-orchestrated/src/main-multi-provider.ts',
      project: 'demo-e2e-orchestrated',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
      env: {
        JWT_SECRET,
        PROVIDER_STEPS: '1',
        INCREMENTAL_SIGN_IN: '0',
        GITHUB_ISSUER: github.info.issuer,
        GITHUB_CLIENT_ID: 'github-client',
        TOKEN_STORAGE_SQLITE_PATH: sqlitePath,
      },
    });
  }, 120000);

  afterAll(async () => {
    await server?.stop();
    await github?.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  it('asks the user to sign in again before the consent screen', async () => {
    const pendingAuthId = await incrementalPendingAuthId(server.info.baseUrl);
    await forgetOriginOf(sqlitePath, pendingAuthId);

    const page = await callbackOf(server.info.baseUrl, pendingAuthId);

    expect(page.status).toBe(400);
    expect(await page.text()).toContain('Sign in again');
  });

  it('still shows the consent screen for an incremental authorization that names who named its user', async () => {
    const pendingAuthId = await incrementalPendingAuthId(server.info.baseUrl);

    const page = await callbackOf(server.info.baseUrl, pendingAuthId);

    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain('Sign in again');
  });
});
