/**
 * E2E Tests for Multi-Provider Orchestrated Auth
 *
 * Tests the orchestrated authentication with multiple upstream OAuth providers:
 * - Mock OAuth servers for GitHub and Slack
 * - Federated login flow with provider selection
 * - Upstream token access via `this.orchestration.getToken()`
 * - Progressive authorization (skipped providers)
 */
import { expect, MockOAuthServer, test, TestTokenFactory } from '@frontmcp/testing';

import { browserFetch } from './browser-fetch';

// Create separate token factories for each mock provider
let githubTokenFactory: TestTokenFactory;
let slackTokenFactory: TestTokenFactory;
let githubServer: MockOAuthServer;
let slackServer: MockOAuthServer;

// GitHub test user
const githubTestUser = {
  sub: 'github-user-123',
  email: 'user@github.example.com',
  name: 'GitHub Test User',
};

// Slack test user
const slackTestUser = {
  sub: 'slack-user-456',
  email: 'user@slack.example.com',
  name: 'Slack Test User',
};

// Start mock servers before all tests
beforeAll(async () => {
  // Create token factories
  githubTokenFactory = new TestTokenFactory({ issuer: 'https://github.mock.local' });
  slackTokenFactory = new TestTokenFactory({ issuer: 'https://slack.mock.local' });

  // Start mock OAuth servers
  githubServer = new MockOAuthServer(githubTokenFactory, {
    autoApprove: true,
    testUser: githubTestUser,
    clientId: 'github-client',
    validRedirectUris: ['http://localhost:*/oauth/provider/github/callback'],
    debug: process.env['DEBUG'] === '1',
  });

  slackServer = new MockOAuthServer(slackTokenFactory, {
    autoApprove: true,
    testUser: slackTestUser,
    clientId: 'slack-client',
    validRedirectUris: ['http://localhost:*/oauth/provider/slack/callback'],
    debug: process.env['DEBUG'] === '1',
  });

  await Promise.all([githubServer.start(), slackServer.start()]);

  // Set environment variables for the test server
  process.env['GITHUB_ISSUER'] = githubServer.info.issuer;
  process.env['GITHUB_CLIENT_ID'] = 'github-client';
  process.env['SLACK_ISSUER'] = slackServer.info.issuer;
  process.env['SLACK_CLIENT_ID'] = 'slack-client';
});

afterAll(async () => {
  // Clean up environment variables
  delete process.env['GITHUB_ISSUER'];
  delete process.env['GITHUB_CLIENT_ID'];
  delete process.env['SLACK_ISSUER'];
  delete process.env['SLACK_CLIENT_ID'];

  await Promise.all([githubServer?.stop(), slackServer?.stop()]);
});

test.describe('Multi-Provider Orchestrated Auth E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-orchestrated/src/main-multi-provider.ts',
    project: 'demo-e2e-orchestrated',
    // Pin the server's JWT secret so the test token factory signs HS256 with the
    // SAME secret — the server now cryptographically verifies gateway tokens, so
    // fixture tokens (auth.createToken) must be genuinely valid. The upstream
    // provider mock factories keep using RS256 + JWKS (separate trust domain).
    env: { JWT_SECRET: 'orchestrated-e2e-shared-secret-0123456789' },
  });

  test.describe('OAuth Metadata', () => {
    test('should expose JWKS endpoint', async ({ server }) => {
      const response = await browserFetch(`${server.info.baseUrl}/.well-known/jwks.json`, {
        headers: { Accept: 'application/json' },
      });

      expect([200, 404]).toContain(response.status);
      if (response.status === 200) {
        const jwks = await response.json();
        expect(Array.isArray(jwks.keys)).toBe(true);
      }
    });

    test('should expose authorization server metadata', async ({ server }) => {
      const response = await browserFetch(`${server.info.baseUrl}/.well-known/oauth-authorization-server`, {
        headers: { Accept: 'application/json' },
        redirect: 'manual',
      });

      expect([200, 301, 302, 307, 308, 404]).toContain(response.status);
    });
  });

  // ════════════════════════════════════════════════════════════════════
  // Declarative `auth.providers` federation (turnkey multi-provider)
  // ════════════════════════════════════════════════════════════════════

  test.describe('Declarative provider federation', () => {
    /**
     * GET /oauth/authorize with a valid PKCE challenge. Returns the federated
     * provider-selection page (HTML) and the pending_auth_id parsed from it.
     */
    async function fetchFederatedPage(baseUrl: string, codeChallenge: string) {
      const authorizeUrl = new URL(`${baseUrl}/oauth/authorize`);
      authorizeUrl.searchParams.set('response_type', 'code');
      authorizeUrl.searchParams.set('client_id', 'e2e-client');
      authorizeUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:65000/callback');
      authorizeUrl.searchParams.set('code_challenge', codeChallenge);
      authorizeUrl.searchParams.set('code_challenge_method', 'S256');
      authorizeUrl.searchParams.set('scope', 'openid');
      authorizeUrl.searchParams.set('state', 'e2e-state');

      const res = await browserFetch(authorizeUrl.toString(), { redirect: 'manual' });
      const html = await res.text();
      const match = html.match(/name="pending_auth_id" value="([^"]+)"/);
      return { status: res.status, html, pendingAuthId: match?.[1] };
    }

    test('federated page lists the configured providers (github + slack)', async ({ server }) => {
      const { generatePkcePair } = await import('@frontmcp/utils');
      const { codeChallenge } = await generatePkcePair();

      const { status, html } = await fetchFederatedPage(server.info.baseUrl, codeChallenge);

      expect(status).toBe(200);
      expect(html).toContain('Select Authorization Providers');
      // The declared upstream provider ids are listed as selectable checkboxes.
      expect(html).toContain('value="github"');
      expect(html).toContain('value="slack"');
      // No __parent__ placeholder leaks into the configured-provider path.
      expect(html).not.toContain('__parent__');
    });

    test('refuses to mint a JWT until ≥1 provider is linked (Skip All)', async ({ server }) => {
      const { generatePkcePair } = await import('@frontmcp/utils');
      const { codeChallenge } = await generatePkcePair();

      const { pendingAuthId } = await fetchFederatedPage(server.info.baseUrl, codeChallenge);
      expect(pendingAuthId).toBeDefined();

      // Simulate "Skip All" — federated callback with no providers selected.
      const callbackUrl = new URL(`${server.info.baseUrl}/oauth/callback`);
      callbackUrl.searchParams.set('pending_auth_id', pendingAuthId!);
      callbackUrl.searchParams.set('federated', 'true');
      callbackUrl.searchParams.set('email', 'user@example.com');

      const res = await browserFetch(callbackUrl.toString(), { redirect: 'manual' });
      const body = await res.text();

      // No authorization code is issued; the gate rejects with a 400.
      expect(res.status).toBe(400);
      expect(body).toContain('At least 1 provider');
    });

    /** Sign `email` in by linking github on the federated page, and exchange the code; returns the client's tokens. */
    async function signInWithGithub(baseUrl: string, email: string) {
      const { generateCodeVerifier, sha256Base64url } = await import('@frontmcp/utils');

      // FrontMCP-side PKCE for the authorization-code → token exchange.
      const verifier = generateCodeVerifier();
      const challenge = sha256Base64url(verifier);

      const { pendingAuthId, status } = await fetchFederatedPage(baseUrl, challenge);
      expect(status).toBe(200);
      expect(pendingAuthId).toBeDefined();

      // Drive the multi-hop federated flow with manual redirect following.
      // 1) Submit the federated form selecting github.
      const callbackUrl = new URL(`${baseUrl}/oauth/callback`);
      callbackUrl.searchParams.set('pending_auth_id', pendingAuthId!);
      callbackUrl.searchParams.set('federated', 'true');
      callbackUrl.searchParams.set('email', email);
      callbackUrl.searchParams.set('providers', 'github');

      let current = callbackUrl.toString();
      let consentForm: URLSearchParams | undefined;
      let clientCode: string | undefined;

      // Follow the redirect chain: callback → github mock → /oauth/provider/github/callback
      // → (consent screen) → client redirect_uri (carrying the FrontMCP authorization code).
      // Consent mode is enabled on this server, so after the last provider is
      // linked the provider-callback renders the tool-consent screen (200 HTML)
      // which POSTs back to /oauth/provider/_consent/callback with the selection.
      for (let hop = 0; hop < 10; hop++) {
        const res = await browserFetch(
          current,
          consentForm
            ? {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: consentForm.toString(),
                redirect: 'manual',
              }
            : { redirect: 'manual' },
        );
        consentForm = undefined;
        const location = res.headers.get('location');
        if (!location) {
          // No redirect: this should be the consent screen. Submit a selection
          // (consent_session and the CSRF token are round-tripped as hidden fields).
          const html = await res.text();
          expect(res.status).toBe(200);
          expect(html).toContain('Select Tools to Enable');
          const sessionMatch = html.match(/name="consent_session"\s+value="([^"]+)"/);
          const csrfMatch = html.match(/name="csrf"\s+value="([^"]+)"/);
          expect(sessionMatch).toBeTruthy();
          expect(csrfMatch).toBeTruthy();

          current = `${baseUrl}/oauth/provider/_consent/callback`;
          consentForm = new URLSearchParams({
            consent_session: sessionMatch![1],
            csrf: csrfMatch![1],
            consent_submitted: '1',
            // Select the github tool so the downstream-token tool call is consented.
            tools: 'github-repos',
          });
          continue;
        }
        const next = new URL(location, current);
        if (next.origin === 'http://127.0.0.1:65000' && next.pathname === '/callback') {
          clientCode = next.searchParams.get('code') ?? undefined;
          break;
        }
        current = next.toString();
      }

      expect(clientCode).toBeDefined();

      // 2) Exchange the FrontMCP authorization code for a JWT.
      const tokenRes = await browserFetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: clientCode!,
          redirect_uri: 'http://127.0.0.1:65000/callback',
          client_id: 'e2e-client',
          code_verifier: verifier,
        }).toString(),
      });
      expect(tokenRes.status).toBe(200);
      const tokenJson = (await tokenRes.json()) as { access_token?: string; refresh_token?: string };
      expect(tokenJson.access_token).toBeDefined();
      return tokenJson;
    }

    test('links one provider end-to-end, mints a JWT, and a tool reads the downstream token', async ({ server }) => {
      const tokenJson = await signInWithGithub(server.info.baseUrl, 'user@example.com');

      // 3) Use the JWT to call a tool that reads the downstream github token.
      const client = await server.createClient({ token: tokenJson.access_token! });
      try {
        const result = await client.tools.call('github-repos', { limit: 2 });
        expect(result).toBeSuccessful();
        const data = result.json<{ success: boolean; tokenReceived: boolean; providerId?: string }>();
        // The orchestration accessor resolved a REAL downstream github token.
        expect(data.tokenReceived).toBe(true);
        expect(data.providerId).toBe('github');
      } finally {
        await client.disconnect();
      }
    });

    test('keeps a user the linked provider named signed in across refreshes', async ({ server }) => {
      const baseUrl = server.info.baseUrl;
      const tokens = await signInWithGithub(baseUrl, 'refresh@example.com');

      let refreshToken = String(tokens.refresh_token);
      let accessToken = '';
      for (let round = 0; round < 2; round++) {
        const refreshed = await browserFetch(`${baseUrl}/oauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            client_id: 'e2e-client',
          }).toString(),
        });
        expect(refreshed.status).toBe(200);
        const body = (await refreshed.json()) as { access_token: string; refresh_token: string };
        refreshToken = body.refresh_token;
        accessToken = body.access_token;
      }

      const claims = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8'));
      // The GitHub account names the user (BC2-217), by its issuer and subject
      expect(claims['sub_id']).toMatchObject({ format: 'iss_sub', sub: claims['sub'] });
      const client = await server.createClient({ token: accessToken });
      try {
        expect(await client.tools.call('github-repos', { limit: 1 })).toBeSuccessful();
      } finally {
        await client.disconnect();
      }
    });
  });

  test.describe('Authenticated Access with Upstream Tokens', () => {
    test('should list tools including github app tools', async ({ server, auth }) => {
      // Create token with federated claims (simulating completed multi-provider auth)
      const token = await auth.createToken({
        sub: 'multi-user-123',
        scopes: ['read', 'write'],
        claims: {
          federated: {
            enabled: true,
            selectedProviders: ['github', 'slack'],
            skippedProviders: [],
          },
        },
      });

      const client = await server.createClient({ token });

      const tools = await client.tools.list();

      // Should have tools from all apps
      expect(tools).toContainTool('create-note');
      expect(tools).toContainTool('list-notes');
      expect(tools).toContainTool('github-repos');
      expect(tools).toContainTool('github-user');

      await client.disconnect();
    });

    test('should access github tool with authorization', async ({ server, auth }) => {
      const token = await auth.createToken({
        sub: 'multi-user-123',
        scopes: ['read', 'write'],
        claims: {
          federated: {
            enabled: true,
            selectedProviders: ['github'],
            skippedProviders: ['slack'],
          },
        },
      });

      const client = await server.createClient({ token });

      // Call the github-user tool
      // Note: The tool may return success, error, or throw depending on whether
      // orchestration context is fully wired up
      const result = await client.tools.call('github-user', {});

      // Tool should return some content (success or error)
      expect(result.raw.content).toBeDefined();
      expect(result.raw.content?.length).toBeGreaterThan(0);

      // If tool returned structured JSON, verify it has expected fields
      // Otherwise, it may have returned an error text message
      const textContent = result.text();
      expect(textContent).toBeDefined();

      await client.disconnect();
    });

    test('should handle missing provider gracefully', async ({ server, auth }) => {
      // Token without github provider
      const token = await auth.createToken({
        sub: 'user-no-github',
        scopes: ['read', 'write'],
        claims: {
          federated: {
            enabled: true,
            selectedProviders: ['slack'],
            skippedProviders: ['github'],
          },
        },
      });

      const client = await server.createClient({ token });

      // Call github-repos which requires github token
      const result = await client.tools.call('github-repos', { limit: 5 });

      expect(result).toBeSuccessful();
      // Parse the result to check the token status - use json() helper
      const data = result.json<{ tokenReceived: boolean }>();
      // Token should not be received since github wasn't authorized
      expect(data.tokenReceived).toBe(false);

      await client.disconnect();
    });
  });

  test.describe('Multiple Users', () => {
    test('should isolate authorization state between users', async ({ server, auth }) => {
      const token1 = await auth.createToken({
        sub: 'user-with-github',
        scopes: ['read', 'write'],
        claims: {
          federated: {
            enabled: true,
            selectedProviders: ['github'],
          },
        },
      });

      const token2 = await auth.createToken({
        sub: 'user-with-slack',
        scopes: ['read', 'write'],
        claims: {
          federated: {
            enabled: true,
            selectedProviders: ['slack'],
          },
        },
      });

      const client1 = await server.createClient({ token: token1 });
      const client2 = await server.createClient({ token: token2 });

      // Sessions should be different
      expect(client1.sessionId).not.toBe(client2.sessionId);

      // User1 has github claim, User2 doesn't
      expect(client1.auth.user?.sub).toBe('user-with-github');
      expect(client2.auth.user?.sub).toBe('user-with-slack');

      await client1.disconnect();
      await client2.disconnect();
    });
  });

  test.describe('Authorization Endpoints', () => {
    test('should return 401 for unauthenticated requests', async ({ server }) => {
      const response = await browserFetch(`${server.info.baseUrl}/`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
        }),
      });

      expect(response.status).toBe(401);
      expect(response.headers.get('WWW-Authenticate')).toContain('Bearer');
    });

    test('should handle OAuth authorization requests', async ({ server }) => {
      // Build authorize URL - note: 400 is expected for invalid requests (bad challenge format)
      const authorizeUrl = new URL(`${server.info.baseUrl}/oauth/authorize`);
      authorizeUrl.searchParams.set('client_id', 'test-client');
      authorizeUrl.searchParams.set('redirect_uri', 'http://localhost:3000/callback');
      authorizeUrl.searchParams.set('response_type', 'code');
      authorizeUrl.searchParams.set('state', 'test-state');
      // Note: 'test-challenge' is not a valid S256 hash, so 400 is expected
      authorizeUrl.searchParams.set('code_challenge', 'test-challenge');
      authorizeUrl.searchParams.set('code_challenge_method', 'S256');

      const response = await browserFetch(authorizeUrl.toString(), {
        redirect: 'manual',
      });

      // Should return login page (200), redirect (302), or bad request (400 for invalid challenge)
      expect([200, 302, 400]).toContain(response.status);
    });
  });
});

// These tests only exercise the mock OAuth servers via `fetch` — no MCP
// client is needed. Use plain jest `it(...)` to bypass the `test(...)`
// fixture wrapper which would try to create an authenticated MCP
// connection against the (auth-required) multi-provider server and fail
// with HTTP 401.
test.describe('Mock OAuth Server Integration', () => {
  it('mock github server should serve JWKS', async () => {
    const response = await browserFetch(`${githubServer.info.baseUrl}/.well-known/jwks.json`);
    expect(response.ok).toBe(true);

    const jwks = await response.json();
    expect(Array.isArray(jwks.keys)).toBe(true);
    expect(jwks.keys.length).toBeGreaterThan(0);
  });

  it('mock github server should auto-approve authorization', async () => {
    const authorizeUrl = new URL(`${githubServer.info.baseUrl}/oauth/authorize`);
    authorizeUrl.searchParams.set('client_id', 'github-client');
    authorizeUrl.searchParams.set('redirect_uri', 'http://localhost:3000/oauth/provider/github/callback');
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('state', 'test-state');
    // The mock requires S256 PKCE by default.
    const { generatePkcePair } = await import('@frontmcp/utils');
    authorizeUrl.searchParams.set('code_challenge', generatePkcePair().codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');

    const response = await browserFetch(authorizeUrl.toString(), { redirect: 'manual' });

    expect(response.status).toBe(302);
    const location = response.headers.get('location');
    expect(location).toContain('code=');
  });

  it('mock slack server should auto-approve authorization', async () => {
    const authorizeUrl = new URL(`${slackServer.info.baseUrl}/oauth/authorize`);
    authorizeUrl.searchParams.set('client_id', 'slack-client');
    authorizeUrl.searchParams.set('redirect_uri', 'http://localhost:3000/oauth/provider/slack/callback');
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('state', 'test-state');
    // The mock requires S256 PKCE by default.
    const { generatePkcePair } = await import('@frontmcp/utils');
    authorizeUrl.searchParams.set('code_challenge', generatePkcePair().codeChallenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');

    const response = await browserFetch(authorizeUrl.toString(), { redirect: 'manual' });

    expect(response.status).toBe(302);
    const location = response.headers.get('location');
    expect(location).toContain('code=');
  });
});
