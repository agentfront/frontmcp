/**
 * E2E: the address the upstream provider sends people back to, on a server behind a public address with its MCP
 * endpoint at `/mcp` and `future.publicReturnAddress`. The provider must get the public address, and the server must answer there.
 */
import { expect, MockOAuthServer, test, TestTokenFactory } from '@frontmcp/testing';

import { browserFetch } from './browser-fetch';

const PUBLIC_URL = 'https://desk.example.com';
const RETURN_ADDRESS = `${PUBLIC_URL}/oauth/provider/upstream/callback`;
const CLIENT_CALLBACK = 'http://127.0.0.1:65010/callback';

let upstreamServer: MockOAuthServer;

beforeAll(async () => {
  upstreamServer = new MockOAuthServer(new TestTokenFactory({ issuer: 'https://upstream.mock.local' }), {
    autoApprove: true,
    testUser: { sub: 'upstream-user-789', email: 'employee@enterprise.example.com', name: 'Enterprise Employee' },
    clientId: 'remote-proxy-client',
    validRedirectUris: [RETURN_ADDRESS],
  });
  await upstreamServer.start();
  process.env['UPSTREAM_ISSUER'] = upstreamServer.info.issuer;
});

afterAll(async () => {
  delete process.env['UPSTREAM_ISSUER'];
  await upstreamServer?.stop();
});

test.describe('the return address of the upstream provider', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote-proxy/src/main.ts',
    project: 'demo-e2e-remote-proxy',
    entryPath: '/mcp',
    env: {
      JWT_SECRET: 'remote-proxy-e2e-shared-secret-0123456789',
      FRONTMCP_PUBLIC_URL: PUBLIC_URL,
      ENTRY_PATH: '/mcp',
      PUBLIC_RETURN_ADDRESS: '1',
    },
  });

  test('is the public address, and the sign-in goes on there', async ({ server }) => {
    const { generatePkcePair } = await import('@frontmcp/utils');
    const { codeChallenge } = await generatePkcePair();
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: 'e2e-client',
      redirect_uri: CLIENT_CALLBACK,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      scope: 'openid profile email',
      state: 'e2e-return-address',
    });

    const toProvider = await browserFetch(`${server.info.baseUrl}/oauth/authorize?${query}`, { redirect: 'manual' });
    const providerUrl = toProvider.headers.get('location') ?? '';
    expect(new URL(providerUrl).searchParams.get('redirect_uri')).toBe(RETURN_ADDRESS);

    const back = await browserFetch(providerUrl, { redirect: 'manual' });
    const returnUrl = back.headers.get('location') ?? '';
    expect(returnUrl.startsWith(`${RETURN_ADDRESS}?`)).toBe(true);

    // What a proxy at the public address does
    const page = await browserFetch(returnUrl.replace(PUBLIC_URL, server.info.baseUrl), { redirect: 'manual' });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Approve this app');
  });
});
