// Remote mode with a provider that names users from two issuers (`providerConfig.additionalIssuers`).
import { expect, MockOAuthServer, test, TestTokenFactory } from '@frontmcp/testing';

import { browserFetch } from './browser-fetch';

const PARTNER_ISSUER = 'https://partner.example.com';
const SUBJECT = 'employee-1001';
const UPSTREAM_CLIENT_ID = 'remote-proxy-client';
const CLIENT_REDIRECT = 'http://127.0.0.1:65011/callback';

let upstreamServer: MockOAuthServer;

beforeAll(async () => {
  const tokenFactory = new TestTokenFactory({ audience: UPSTREAM_CLIENT_ID });
  upstreamServer = new MockOAuthServer(tokenFactory, {
    autoApprove: true,
    testUser: { sub: SUBJECT },
    clientId: UPSTREAM_CLIENT_ID,
    validRedirectUris: ['http://localhost:*/oauth/provider/upstream/callback'],
    debug: process.env['DEBUG'] === '1',
  });
  await upstreamServer.start();
  process.env['UPSTREAM_ISSUER'] = upstreamServer.info.issuer;
  process.env['UPSTREAM_CLIENT_ID'] = UPSTREAM_CLIENT_ID;
});

afterAll(async () => {
  delete process.env['UPSTREAM_ISSUER'];
  delete process.env['UPSTREAM_CLIENT_ID'];
  await upstreamServer?.stop();
});

/** Make the provider sign the next user in as `SUBJECT` of `issuer`. */
function signInNextAs(issuer: string): void {
  upstreamServer.setTestUser({ sub: SUBJECT, email: `${SUBJECT}@example.com`, claims: { iss: issuer } });
}

/** Walk one sign-in of the client; approves the client when asked. Returns whether it was asked. */
async function signIn(baseUrl: string): Promise<{ askedToApprove: boolean }> {
  const { generateCodeVerifier, sha256Base64url } = await import('@frontmcp/utils');
  const authorize = new URL(`${baseUrl}/oauth/authorize`);
  authorize.searchParams.set('response_type', 'code');
  authorize.searchParams.set('client_id', 'e2e-issuers-client');
  authorize.searchParams.set('redirect_uri', CLIENT_REDIRECT);
  authorize.searchParams.set('code_challenge', sha256Base64url(generateCodeVerifier()));
  authorize.searchParams.set('code_challenge_method', 'S256');
  authorize.searchParams.set('scope', 'openid profile email');
  authorize.searchParams.set('state', 'e2e-issuers-state');

  let current = authorize.toString();
  let askedToApprove = false;
  for (let hop = 0; hop < 10; hop++) {
    let response = await browserFetch(current, { redirect: 'manual' });
    if (response.status === 200) {
      askedToApprove = true;
      response = await approve(current, await response.text());
    }
    const location = response.headers.get('location');
    if (!location) throw new Error(`Expected a redirect at hop ${hop} but got ${response.status}`);
    const next = new URL(location, current);
    if (`${next.origin}${next.pathname}` === CLIENT_REDIRECT) {
      expect(next.searchParams.get('code')).toBeTruthy();
      return { askedToApprove };
    }
    current = next.toString();
  }
  throw new Error('The sign-in did not reach the client');
}

async function approve(pageUrl: string, html: string): Promise<Response> {
  expect(html).toContain('Approve this app');
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? '';
  const action = /<form method="POST" action="([^"]*)"/.exec(html)?.[1] ?? '';
  return browserFetch(new URL(action, pageUrl).toString(), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: field('csrf'), consent_session: field('consent_session') }).toString(),
  });
}

test.describe('Remote mode with a provider of two issuers', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote-proxy/src/main.ts',
    project: 'demo-e2e-remote-proxy',
    env: {
      JWT_SECRET: 'remote-proxy-e2e-shared-secret-0123456789',
      UPSTREAM_ADDITIONAL_ISSUERS: PARTNER_ISSUER,
    },
  });

  test('a remembered client approval belongs to the user of the issuer that approved it', async ({ server }) => {
    signInNextAs(PARTNER_ISSUER);
    expect(await signIn(server.info.baseUrl)).toEqual({ askedToApprove: true });
    expect(await signIn(server.info.baseUrl)).toEqual({ askedToApprove: false });

    signInNextAs(upstreamServer.info.issuer);
    expect(await signIn(server.info.baseUrl)).toEqual({ askedToApprove: true });
    expect(await signIn(server.info.baseUrl)).toEqual({ askedToApprove: false });

    signInNextAs(PARTNER_ISSUER);
    expect(await signIn(server.info.baseUrl)).toEqual({ askedToApprove: false });
  });
});
