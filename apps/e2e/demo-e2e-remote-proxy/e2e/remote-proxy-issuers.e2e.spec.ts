// Remote mode with a provider that names users from two issuers (`providerConfig.additionalIssuers`).
import { decodeJwt } from 'jose';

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

interface SignIn {
  askedToApprove: boolean;
  code: string;
  verifier: string;
}

/** Walk one sign-in of the client; approves the client when asked. Returns whether it was asked, and the code. */
async function signIn(baseUrl: string): Promise<SignIn> {
  const { generateCodeVerifier, sha256Base64url } = await import('@frontmcp/utils');
  const verifier = generateCodeVerifier();
  const authorize = new URL(`${baseUrl}/oauth/authorize`);
  authorize.searchParams.set('response_type', 'code');
  authorize.searchParams.set('client_id', 'e2e-issuers-client');
  authorize.searchParams.set('redirect_uri', CLIENT_REDIRECT);
  authorize.searchParams.set('code_challenge', sha256Base64url(verifier));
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
    if (!location) {
      throw new Error(`Expected a redirect at hop ${hop} but got ${response.status}: ${await response.text()}`);
    }
    const next = new URL(location, current);
    if (`${next.origin}${next.pathname}` === CLIENT_REDIRECT) {
      const code = next.searchParams.get('code') ?? '';
      expect(code).toBeTruthy();
      return { askedToApprove, code, verifier };
    }
    current = next.toString();
  }
  throw new Error('The sign-in did not reach the client');
}

/** The access token the client gets for a sign-in. */
async function accessTokenOf(baseUrl: string, { code, verifier }: SignIn): Promise<string> {
  const response = await browserFetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: 'e2e-issuers-client',
      redirect_uri: CLIENT_REDIRECT,
      code_verifier: verifier,
    }).toString(),
  });
  expect(response.status).toBe(200);
  return String(((await response.json()) as { access_token?: string }).access_token);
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
    expect(await signIn(server.info.baseUrl)).toMatchObject({ askedToApprove: true });
    expect(await signIn(server.info.baseUrl)).toMatchObject({ askedToApprove: false });

    signInNextAs(upstreamServer.info.issuer);
    expect(await signIn(server.info.baseUrl)).toMatchObject({ askedToApprove: true });
    expect(await signIn(server.info.baseUrl)).toMatchObject({ askedToApprove: false });

    signInNextAs(PARTNER_ISSUER);
    expect(await signIn(server.info.baseUrl)).toMatchObject({ askedToApprove: false });
  });

  test('refuses a user whose ID token does not verify, since the userinfo endpoint names no issuer', async ({
    server,
  }) => {
    signInNextAs('https://unlisted.example.com');

    await expect(signIn(server.info.baseUrl)).rejects.toThrow('Could not determine your identity from the provider');
  });

  test('the same subject at two issuers is two callers, whose notes stay apart', async ({ server }) => {
    const baseUrl = server.info.baseUrl;
    signInNextAs(PARTNER_ISSUER);
    const partnerToken = await accessTokenOf(baseUrl, await signIn(baseUrl));
    signInNextAs(upstreamServer.info.issuer);
    const ownToken = await accessTokenOf(baseUrl, await signIn(baseUrl));

    expect(decodeJwt(partnerToken)).toMatchObject({
      sub: SUBJECT,
      sub_id: { format: 'iss_sub', iss: PARTNER_ISSUER, sub: SUBJECT },
    });
    expect(decodeJwt(ownToken)['sub']).toBe(SUBJECT);

    const partner = await server.createClient({ token: partnerToken });
    const own = await server.createClient({ token: ownToken });
    try {
      expect(await partner.tools.call('keep-note', { note: 'kept by the partner user' })).toBeSuccessful();

      const ownRead = (await own.tools.call('read-note', {})).json<{ note: string | null; identity: string }>();
      const partnerRead = (await partner.tools.call('read-note', {})).json<{ note: string | null; identity: string }>();

      expect(ownRead).toEqual({ note: null, identity: `principal:${SUBJECT}` });
      expect(partnerRead).toEqual({
        note: 'kept by the partner user',
        identity: `issuer-principal:${encodeURIComponent(PARTNER_ISSUER)}:${SUBJECT}`,
      });
    } finally {
      await partner.disconnect();
      await own.disconnect();
    }
  });
});
