/**
 * E2E: Remote OAuth Proxy (`mode: 'remote'`)
 *
 * Proves the REAL upstream-OAuth proxy contract for remote mode:
 *  1. `/oauth/authorize` REDIRECTS straight to the upstream IdP — there is NO
 *     in-tree login page and NO provider-selection page.
 *  2. The full code-exchange round-trip (FrontMCP → upstream IdP →
 *     `/oauth/provider/upstream/callback` → approval page → client) mints a
 *     FrontMCP token whose identity (`sub`) is derived from the UPSTREAM user,
 *     not an in-tree form. The client is not listed, so the user approves it once.
 *  3. A tool reads the stored upstream token via
 *     `this.orchestration.getToken('upstream')`.
 *
 * The upstream IdP is a per-test `MockOAuthServer` (auto-approve), mirroring the
 * `demo-e2e-orchestrated` harness.
 */
import { decodeJwt } from 'jose';

import { expect, MockOAuthServer, test, TestTokenFactory, type McpTestClient } from '@frontmcp/testing';

import { browserFetch } from './browser-fetch';

let upstreamTokenFactory: TestTokenFactory;
let upstreamServer: MockOAuthServer;

// The upstream IdP user. The minted FrontMCP token's `sub` must derive from this.
const upstreamUser = {
  sub: 'upstream-user-789',
  email: 'employee@enterprise.example.com',
  name: 'Enterprise Employee',
};

beforeAll(async () => {
  upstreamTokenFactory = new TestTokenFactory({ issuer: 'https://upstream.mock.local' });

  upstreamServer = new MockOAuthServer(upstreamTokenFactory, {
    autoApprove: true,
    testUser: upstreamUser,
    clientId: 'remote-proxy-client',
    // FrontMCP's per-provider callback (issuer is http://localhost:<port>).
    validRedirectUris: ['http://localhost:*/oauth/provider/upstream/callback'],
    debug: process.env['DEBUG'] === '1',
  });

  await upstreamServer.start();

  process.env['UPSTREAM_ISSUER'] = upstreamServer.info.issuer;
  process.env['UPSTREAM_CLIENT_ID'] = 'remote-proxy-client';
});

afterAll(async () => {
  delete process.env['UPSTREAM_ISSUER'];
  delete process.env['UPSTREAM_CLIENT_ID'];
  await upstreamServer?.stop();
});

test.describe('Remote OAuth Proxy E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote-proxy/src/main.ts',
    project: 'demo-e2e-remote-proxy',
    // Pin the server JWT secret for deterministic HS256 signing/verification of
    // the FrontMCP session token (the server both mints and verifies it).
    env: { JWT_SECRET: 'remote-proxy-e2e-shared-secret-0123456789' },
  });

  /**
   * GET /oauth/authorize with a valid PKCE challenge. In remote mode this MUST
   * 302 straight to the upstream IdP's /oauth/authorize.
   */
  async function authorize(baseUrl: string, codeChallenge: string, clientId = 'e2e-client') {
    const url = new URL(`${baseUrl}/oauth/authorize`);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', 'http://127.0.0.1:65010/callback');
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('scope', 'openid profile email');
    url.searchParams.set('state', 'e2e-remote-state');
    return browserFetch(url.toString(), { redirect: 'manual' });
  }

  /** Approve the client on FrontMCP's approval page, as the user would; returns the answer. */
  async function approveClient(pageUrl: string, page: Response) {
    const html = await page.text();
    expect(html).toContain('Approve this app');
    expect(html).toContain('127.0.0.1:65010');
    return answerApprovalPage(pageUrl, html);
  }

  /** Post the approval page's form as the user's browser would, with `extra` fields (`action: 'deny'` denies). */
  function answerApprovalPage(pageUrl: string, html: string, extra: Record<string, string> = {}) {
    const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? '';
    const action = /<form method="POST" action="([^"]*)"/.exec(html)?.[1] ?? '';
    return browserFetch(new URL(action, pageUrl).toString(), {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        csrf: field('csrf'),
        consent_session: field('consent_session'),
        ...extra,
      }).toString(),
    });
  }

  test('GET /oauth/authorize redirects straight to the upstream IdP (no in-tree login page)', async ({ server }) => {
    const { generatePkcePair } = await import('@frontmcp/utils');
    const { codeChallenge } = await generatePkcePair();

    const res = await authorize(server.info.baseUrl, codeChallenge);

    // It is a redirect to the upstream IdP — NOT a 200 HTML login/selection page.
    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toBeTruthy();
    const target = new URL(location!);
    // Points at the upstream MockOAuthServer's authorize endpoint.
    expect(`${target.origin}${target.pathname}`).toBe(`${upstreamServer.info.baseUrl}/oauth/authorize`);
    // Carries the per-provider callback redirect_uri + federated state + PKCE.
    expect(target.searchParams.get('redirect_uri')).toContain('/oauth/provider/upstream/callback');
    expect(target.searchParams.get('state')).toMatch(/^federated:/);
    expect(target.searchParams.get('code_challenge')).toBeTruthy();
    expect(target.searchParams.get('client_id')).toBe('remote-proxy-client');
  });

  test('full round-trip mints a FrontMCP token whose identity comes from the upstream user, and a tool reads the upstream token', async ({
    server,
  }) => {
    const { generateCodeVerifier, sha256Base64url } = await import('@frontmcp/utils');

    // FrontMCP-side PKCE for the authorization-code → token exchange.
    const verifier = generateCodeVerifier();
    const challenge = sha256Base64url(verifier);

    // 1) /oauth/authorize → upstream IdP redirect.
    let current = (await authorize(server.info.baseUrl, challenge)).headers.get('location');
    expect(current).toBeTruthy();

    // 2) Follow the redirect chain: upstream IdP auto-approves → redirects to
    //    /oauth/provider/upstream/callback → FrontMCP completes the exchange, asks
    //    the user to approve the client, and redirects to the client redirect_uri
    //    carrying the FrontMCP code.
    let clientCode: string | undefined;
    for (let hop = 0; hop < 10; hop++) {
      let res = await browserFetch(current!, { redirect: 'manual' });
      if (res.status === 200) res = await approveClient(current!, res);
      const location = res.headers.get('location');
      if (!location) {
        // No further redirect — surface the body to aid debugging on failure.
        const body = await res.text();
        throw new Error(`Expected a redirect at hop ${hop} but got ${res.status}: ${body.slice(0, 200)}`);
      }
      const next = new URL(location, current!);
      if (next.origin === 'http://127.0.0.1:65010' && next.pathname === '/callback') {
        clientCode = next.searchParams.get('code') ?? undefined;
        // The original client state is round-tripped back.
        expect(next.searchParams.get('state')).toBe('e2e-remote-state');
        break;
      }
      current = next.toString();
    }
    expect(clientCode).toBeDefined();

    // 3) Exchange the FrontMCP authorization code for a FrontMCP token.
    const tokenRes = await browserFetch(`${server.info.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: clientCode!,
        redirect_uri: 'http://127.0.0.1:65010/callback',
        client_id: 'e2e-client',
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    expect(tokenJson.access_token).toBeDefined();

    // The minted FrontMCP token's identity derives from the UPSTREAM user.
    const claims = decodeJwt(tokenJson.access_token!);
    // sub is the deterministic hash of the upstream email/sub (never the raw
    // upstream sub) — assert it is present and stable, not an anonymous value.
    expect(typeof claims.sub).toBe('string');
    expect(claims.sub).not.toMatch(/^anon:/);

    // An `access: 'authorized'` flow on its own route runs for the caller the token names.
    const flow = await browserFetch(`${server.info.baseUrl}/flow-access/authorized`, {
      headers: { Authorization: `Bearer ${tokenJson.access_token!}` },
    });
    expect(flow.status).toBe(200);
    expect(await flow.json()).toEqual({ sub: claims.sub });

    // 4) Use the FrontMCP token to call a tool that reads the upstream token.
    const client = await server.createClient({ token: tokenJson.access_token! });
    try {
      const result = await client.tools.call('whoami', {});
      expect(result).toBeSuccessful();
      const data = result.json<{
        authenticated: boolean;
        tokenReceived: boolean;
        providerId?: string;
      }>();
      expect(data.authenticated).toBe(true);
      // The orchestration accessor resolved the REAL upstream token. The tool
      // never echoes the token (or any token-derived material), so success is
      // proven by `tokenReceived` rather than a token prefix.
      expect(data.tokenReceived).toBe(true);
      expect(data.providerId).toBe('upstream');
    } finally {
      await client.disconnect();
    }
  });

  test('an approval and a denial sent together: one ends the sign-in, and a token it issues keeps the upstream token', async ({
    server,
  }) => {
    const { generateCodeVerifier, sha256Base64url } = await import('@frontmcp/utils');
    const verifier = generateCodeVerifier();
    const clientId = 'e2e-racing-client';

    let pageUrl = (await authorize(server.info.baseUrl, sha256Base64url(verifier), clientId)).headers.get('location');
    let page = await browserFetch(pageUrl!, { redirect: 'manual' });
    for (let hop = 0; hop < 10 && page.status === 302; hop++) {
      pageUrl = new URL(page.headers.get('location')!, pageUrl!).toString();
      page = await browserFetch(pageUrl, { redirect: 'manual' });
    }
    const html = await page.text();
    expect(html).toContain('Approve this app');

    const answers = await Promise.all([
      answerApprovalPage(pageUrl!, html),
      answerApprovalPage(pageUrl!, html, { action: 'deny' }),
    ]);

    expect(answers.map((answer) => answer.status).sort()).toEqual([302, 400]);
    const toClient = answers.map((answer) => answer.headers.get('location')).find((location) => location !== null);
    const params = new URL(toClient!).searchParams;
    const code = params.get('code');
    const tokenReceived = code ? await upstreamTokenReceived(server, code, verifier, clientId) : undefined;
    expect({ error: params.get('error'), tokenReceived }).toEqual(
      code ? { error: null, tokenReceived: true } : { error: 'access_denied', tokenReceived: undefined },
    );
    // Only the submission that ended the sign-in is remembered
    expect(await signInAgain(server.info.baseUrl, clientId)).toBe(code ? 'client' : 'approval page');
  });

  test('of two provider callbacks that loaded one sign-in together, the one finishing after the approval issues no code', async ({
    server,
  }) => {
    const { generateCodeVerifier, sha256Base64url } = await import('@frontmcp/utils');
    const clientId = 'e2e-duplicate-callback-client';
    const upstreamUrl = (
      await authorize(server.info.baseUrl, sha256Base64url(generateCodeVerifier()), clientId)
    ).headers.get('location')!;
    // The user signs in at the provider twice, so two codes come back with the sign-in's one state
    const callbackUrls = await Promise.all(
      [1, 2].map(async () => (await browserFetch(upstreamUrl, { redirect: 'manual' })).headers.get('location')!),
    );

    // Hold both code exchanges until both callbacks have loaded the sign-in, then let them through one at a time
    const mock = upstreamServer as unknown as { handleTokenEndpoint(...args: unknown[]): Promise<void> };
    const exchange = mock.handleTokenEndpoint.bind(mock);
    const releases: Array<() => void> = [];
    let bothLoaded!: () => void;
    const loaded = new Promise<void>((resolve) => (bothLoaded = resolve));
    mock.handleTokenEndpoint = async (...args) => {
      await new Promise<void>((resolve) => {
        releases.push(resolve);
        if (releases.length === 2) bothLoaded();
      });
      return exchange(...args);
    };
    try {
      const pages = callbackUrls.map(async (url, index) => {
        const page = await browserFetch(url, { redirect: 'manual' });
        return { url, index, html: await page.text() };
      });
      await loaded;
      releases[0]();
      const first = await Promise.race(pages);
      expect(first.html).toContain('Approve this app');
      const approved = await answerApprovalPage(first.url, first.html);
      expect(new URL(approved.headers.get('location')!).searchParams.get('code')).toBeTruthy();

      releases[1]();
      const late = await pages[1 - first.index];
      if (late.html.includes('Approve this app')) {
        const lateAnswer = await answerApprovalPage(late.url, late.html);
        expect(lateAnswer.status).toBe(400);
        expect(await lateAnswer.text()).toContain('Authentication session expired');
      } else {
        expect(late.html).toContain('Authentication session expired');
      }
    } finally {
      delete (mock as { handleTokenEndpoint?: unknown }).handleTokenEndpoint;
    }
  });

  /** Sign `clientId` in again and report where the browser lands: back at the client, or on the approval page. */
  async function signInAgain(baseUrl: string, clientId: string): Promise<'client' | 'approval page'> {
    const { generateCodeVerifier, sha256Base64url } = await import('@frontmcp/utils');
    let url = (await authorize(baseUrl, sha256Base64url(generateCodeVerifier()), clientId)).headers.get('location')!;
    for (let hop = 0; hop < 10; hop++) {
      const page = await browserFetch(url, { redirect: 'manual' });
      if (page.status === 200 && (await page.text()).includes('Approve this app')) return 'approval page';
      const next = new URL(page.headers.get('location') ?? '', url);
      if (next.origin === 'http://127.0.0.1:65010') return 'client';
      url = next.toString();
    }
    throw new Error('The sign-in reached neither the client nor the approval page');
  }

  /** Redeem `code` and report whether the `whoami` tool, called with the token, received the upstream token. */
  async function upstreamTokenReceived(
    server: { info: { baseUrl: string }; createClient(options: { token: string }): Promise<McpTestClient> },
    code: string,
    verifier: string,
    clientId: string,
  ): Promise<boolean> {
    const tokenRes = await browserFetch(`${server.info.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: 'http://127.0.0.1:65010/callback',
        client_id: clientId,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const { access_token: accessToken } = (await tokenRes.json()) as { access_token: string };
    const client = await server.createClient({ token: accessToken });
    try {
      return (await client.tools.call('whoami', {})).json<{ tokenReceived: boolean }>().tokenReceived;
    } finally {
      await client.disconnect();
    }
  }

  test('unauthenticated MCP requests are rejected with 401', async ({ server }) => {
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

  test("an access: 'authorized' flow answers 401 with the challenge without a token; a 'public' one answers", async ({
    server,
  }) => {
    const authorized = await browserFetch(`${server.info.baseUrl}/flow-access/authorized`);
    const open = await browserFetch(`${server.info.baseUrl}/flow-access/public`);

    expect(authorized.status).toBe(401);
    expect(authorized.headers.get('WWW-Authenticate')).toContain('Bearer');
    expect(open.status).toBe(200);
  });
});
