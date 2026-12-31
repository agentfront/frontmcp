/**
 * Remote mode with a SQLite `tokenStorage`: how long the provider's tokens are kept in it, what a change of the
 * provider's issuer does to them, and how servers that share it renew them.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTokenStorageAdapter, deriveAuthorizationId, StorageOrchestratedTokenStore } from '@frontmcp/auth';
import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';
import { generateCodeVerifier, sha256Base64url, type StorageAdapter } from '@frontmcp/utils';

import { browserFetch } from './browser-fetch';

const JWT_SECRET = 'remote-proxy-provider-tokens-e2e-secret-0123456789';
const UPSTREAM_CLIENT_ID = 'remote-proxy-client';
const CLIENT_ID = 'e2e-provider-tokens-client';
const CLIENT_REDIRECT = 'http://127.0.0.1:65013/callback';
const DAY_SECONDS = 24 * 60 * 60;

interface ClientTokens {
  access_token: string;
  refresh_token: string;
}

type TokenEndpoint = (request: IncomingMessage, response: ServerResponse) => Promise<void>;

/** Make the provider's token endpoint answer through `wrap`, which gets the original one. */
function wrapTokenEndpoint(provider: MockOAuthServer, wrap: (original: TokenEndpoint) => TokenEndpoint): void {
  const mock = provider as unknown as { handleTokenEndpoint: TokenEndpoint };
  mock.handleTokenEndpoint = wrap(mock.handleTokenEndpoint.bind(mock));
}

async function startProvider(): Promise<MockOAuthServer> {
  const provider = new MockOAuthServer(new TestTokenFactory({ audience: UPSTREAM_CLIENT_ID }), {
    autoApprove: true,
    testUser: { sub: 'employee-3003', email: 'employee-3003@example.com' },
    clientId: UPSTREAM_CLIENT_ID,
    validRedirectUris: ['http://localhost:*/oauth/provider/upstream/callback'],
  });
  await provider.start();
  return provider;
}

function requestTokens(baseUrl: string, form: Record<string, string>): Promise<Response> {
  return browserFetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...form }).toString(),
  });
}

async function approve(pageUrl: string, html: string): Promise<Response> {
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? '';
  const action = /<form method="POST" action="([^"]*)"/.exec(html)?.[1] ?? '';
  return browserFetch(new URL(action, pageUrl).toString(), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: field('csrf'), consent_session: field('consent_session') }).toString(),
  });
}

/** Sign in through the provider, approving the client when asked; the client's tokens. */
async function signIn(baseUrl: string): Promise<ClientTokens> {
  const verifier = generateCodeVerifier();
  let current = `${baseUrl}/oauth/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: CLIENT_REDIRECT,
    code_challenge: sha256Base64url(verifier),
    code_challenge_method: 'S256',
    scope: 'openid profile email',
    state: 'e2e-provider-tokens-state',
  })}`;
  for (let hop = 0; hop < 10; hop++) {
    let response = await browserFetch(current, { redirect: 'manual' });
    if (response.status === 200) response = await approve(current, await response.text());
    const next = new URL(response.headers.get('location') ?? '', current);
    if (`${next.origin}${next.pathname}` === CLIENT_REDIRECT) {
      const code = next.searchParams.get('code') ?? '';
      const grant = { grant_type: 'authorization_code', code, redirect_uri: CLIENT_REDIRECT, code_verifier: verifier };
      const tokens = await requestTokens(baseUrl, grant);
      expect(tokens.status).toBe(200);
      return (await tokens.json()) as ClientTokens;
    }
    current = next.toString();
  }
  throw new Error('The sign-in did not reach the client');
}

/** Whether a tool called with `token` reads the provider's token. */
async function readsProviderToken(server: TestServer, token: string): Promise<boolean> {
  const client = await McpTestClient.create({ baseUrl: server.info.baseUrl, auth: { token } }).buildAndConnect();
  try {
    return (await client.tools.call('whoami', {})).json<{ tokenReceived: boolean }>().tokenReceived;
  } finally {
    await client.disconnect();
  }
}

describe('Remote mode with the provider tokens in a SQLite token storage', () => {
  let directory: string;
  let sqlitePath: string;
  let provider: MockOAuthServer;
  let storage: StorageAdapter;
  let servers: TestServer[];

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'frontmcp-remote-provider-tokens-'));
    sqlitePath = join(directory, 'tokens.sqlite');
    storage = await createTokenStorageAdapter({ sqlite: { path: sqlitePath } });
    provider = await startProvider();
    servers = [];
  });

  afterEach(async () => {
    await Promise.all(servers.map((server) => server.stop()));
    await provider.stop();
    await storage.disconnect();
    rmSync(directory, { recursive: true, force: true });
  });

  async function startServer(env: Record<string, string> = {}, port?: number): Promise<TestServer> {
    const server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-remote-proxy/src/main.ts',
      project: 'demo-e2e-remote-proxy',
      ...(port !== undefined && { port }),
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
      env: {
        JWT_SECRET,
        UPSTREAM_ISSUER: provider.info.issuer,
        UPSTREAM_CLIENT_ID,
        TOKEN_STORAGE_SQLITE_PATH: sqlitePath,
        ...env,
      },
    });
    servers.push(server);
    return server;
  }

  /** The store the servers keep provider tokens in. */
  function providerTokens(): StorageOrchestratedTokenStore {
    return new StorageOrchestratedTokenStore(storage, { encryptionKey: new TextEncoder().encode(JWT_SECRET) });
  }

  function recordKeyOf(accessToken: string): string {
    return `otok:${deriveAuthorizationId(accessToken)}:upstream`;
  }

  it('drops a token that names no expiry 30 days after its session was last renewed', async () => {
    wrapTokenEndpoint(provider, (original) => async (request, response) => {
      const end = response.end.bind(response) as (body: string) => ServerResponse;
      response.end = ((body: string) => {
        const { access_token, token_type } = JSON.parse(body) as Record<string, string>;
        return end(JSON.stringify({ access_token, token_type }));
      }) as typeof response.end;
      await original(request, response);
    });
    const server = await startServer();
    const signedIn = await signIn(server.info.baseUrl);
    const fullTtl = 30 * DAY_SECONDS;
    expect(await storage.ttl(recordKeyOf(signedIn.access_token))).toBeGreaterThan(fullTtl - DAY_SECONDS);

    // 20 days pass without a renewal
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() - 20 * DAY_SECONDS * 1000);
    const authorizationId = deriveAuthorizationId(signedIn.access_token);
    await providerTokens().storeTokens(authorizationId, 'upstream', { accessToken: 'kept-for-20-days' });
    now.mockRestore();
    expect(await storage.ttl(recordKeyOf(signedIn.access_token))).toBeLessThan(11 * DAY_SECONDS);

    const refresh = { grant_type: 'refresh_token', refresh_token: signedIn.refresh_token };
    const renewed = (await (await requestTokens(server.info.baseUrl, refresh)).json()) as ClientTokens;

    expect(await storage.ttl(recordKeyOf(renewed.access_token))).toBeGreaterThan(fullTtl - DAY_SECONDS);
    expect(await readsProviderToken(server, renewed.access_token)).toBe(true);
  }, 120000);

  it('deletes the tokens of a provider whose issuer changed at the next request of the user', async () => {
    const server = await startServer();
    const { access_token } = await signIn(server.info.baseUrl);
    expect(await readsProviderToken(server, access_token)).toBe(true);
    await server.stop();
    const otherProvider = await startProvider();

    try {
      const { port } = server.info;
      const restarted = await startServer({ UPSTREAM_ISSUER: otherProvider.info.issuer }, port);
      expect(restarted.info.port).toBe(port);
      expect(await storage.exists(recordKeyOf(access_token))).toBe(true);

      expect(await readsProviderToken(restarted, access_token)).toBe(false);
      expect(await storage.exists(recordKeyOf(access_token))).toBe(false);
    } finally {
      await otherProvider.stop();
    }
  }, 120000);

  it('renews an expired token on one of two servers that share the storage, and both read the new one', async () => {
    const renewals: string[] = [];
    wrapTokenEndpoint(provider, (original) => async (request, response) => {
      const end = response.end.bind(response) as (body: string) => ServerResponse;
      response.end = ((body: string) => {
        renewals.push(String((JSON.parse(body) as { error?: string }).error ?? 'renewed'));
        return end(body);
      }) as typeof response.end;
      // Slow enough that both servers find the token expired
      await new Promise((resolve) => setTimeout(resolve, 300));
      await original(request, response);
    });
    const first = await startServer();
    const second = await startServer({ FRONTMCP_PUBLIC_URL: first.info.baseUrl });
    const { access_token } = await signIn(first.info.baseUrl);
    const authorizationId = deriveAuthorizationId(access_token);
    const refreshToken = (await providerTokens().getRefreshToken(authorizationId, 'upstream')) ?? '';
    const expired = { accessToken: 'expired', refreshToken, expiresAt: Date.now() - 1000 };
    await providerTokens().storeTokens(authorizationId, 'upstream', expired);
    renewals.length = 0;

    const read = await Promise.all([first, second].map((server) => readsProviderToken(server, access_token)));

    expect(read).toEqual([true, true]);
    expect(renewals).toEqual(['renewed']);
  }, 120000);
});
