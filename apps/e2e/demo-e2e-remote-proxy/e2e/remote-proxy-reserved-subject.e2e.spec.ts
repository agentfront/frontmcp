/**
 * E2E: a remote-mode sign-in whose upstream user has a subject in the `wag:` namespace is refused at the provider
 * callback, and the upstream tokens the callback stored for it are deleted from the SQLite auth.tokenStorage.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTokenStorageAdapter } from '@frontmcp/auth';
import { expect, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';
import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { browserFetch } from './browser-fetch';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-remote-proxy/src/main.ts';
const UPSTREAM_CLIENT_ID = 'remote-proxy-client';
const REDIRECT_URI = 'http://127.0.0.1:65010/callback';

describe('a remote-mode sign-in for a reserved subject', () => {
  let directory: string;
  let upstream: MockOAuthServer;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'frontmcp-remote-reserved-'));
    upstream = new MockOAuthServer(new TestTokenFactory({ issuer: 'https://upstream.mock.local' }), {
      autoApprove: true,
      testUser: { sub: 'wag:acme:agent-1', email: 'agent@acme.example', name: 'Agent' },
      clientId: UPSTREAM_CLIENT_ID,
      validRedirectUris: ['http://localhost:*/oauth/provider/upstream/callback'],
      debug: process.env['DEBUG'] === '1',
    });
    await upstream.start();
  });

  afterAll(async () => {
    await upstream?.stop();
    rmSync(directory, { recursive: true, force: true });
  });

  it('is refused at the provider callback, and leaves no upstream token in the token storage', async () => {
    const sqlitePath = join(directory, 'tokens.sqlite');
    const server = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-remote-proxy',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
      env: {
        JWT_SECRET: 'remote-reserved-e2e-jwt-secret-32-bytes',
        UPSTREAM_ISSUER: upstream.info.issuer,
        UPSTREAM_CLIENT_ID,
        TOKEN_STORAGE_SQLITE_PATH: sqlitePath,
      },
    });
    let refusal: Response | undefined;
    try {
      const authorizeUrl = new URL(`${server.info.baseUrl}/oauth/authorize`);
      authorizeUrl.search = new URLSearchParams({
        response_type: 'code',
        client_id: 'e2e-client',
        redirect_uri: REDIRECT_URI,
        code_challenge: sha256Base64url(generateCodeVerifier()),
        code_challenge_method: 'S256',
        scope: 'openid profile email',
        state: 'client-state',
      }).toString();
      let current = authorizeUrl.toString();
      for (let hop = 0; hop < 6 && refusal === undefined; hop++) {
        const response = await browserFetch(current, { redirect: 'manual' });
        const location = response.headers.get('location');
        if (location === null) refusal = response;
        else current = new URL(location, current).toString();
      }
    } finally {
      await server.stop();
    }

    expect(refusal?.status).toBe(400);
    expect(await refusal?.text()).toContain('This account cannot sign in here');
    const storage = await createTokenStorageAdapter({ sqlite: { path: sqlitePath } });
    try {
      expect(await storage.keys('otok:pending:*')).toEqual([]);
    } finally {
      await storage.disconnect();
    }
  }, 180000);
});
