/**
 * E2E: who a local sign-in with a linked provider and no `authenticate` verifier names as the user. By default (and
 * with the 1.15 opt-in `federatedAuth.subjectFrom: 'provider'`) the GitHub account linked does, so two people who type
 * the same email are two users, and the email and name come from that account only. With `subjectFrom: 'email'` the
 * typed email does, as 1.x did, marked `email_verified: false`.
 */
import { expect, MockOAuthServer, test, TestTokenFactory, type MockTestUser } from '@frontmcp/testing';

import { browserFetch } from './browser-fetch';

const JWT_SECRET = 'orchestrated-e2e-shared-secret-0123456789';
const REDIRECT_URI = 'http://127.0.0.1:65000/callback';

const nour = {
  sub: 'github-nour',
  email: 'nour@github.example.com',
  name: 'Nour',
  claims: { email_verified: true },
};
const omar = { sub: 'github-omar', email: 'omar@github.example.com', name: 'Omar' };
const lina: MockTestUser = { sub: 'github-lina' };
const slackOmar = { sub: 'slack-omar', email: 'omar@slack.example.com', name: 'Omar Slack' };

let githubServer: MockOAuthServer;
let slackServer: MockOAuthServer;

beforeAll(async () => {
  githubServer = new MockOAuthServer(new TestTokenFactory({ issuer: 'https://github.mock.local' }), {
    autoApprove: true,
    testUser: nour,
    clientId: 'github-client',
    validRedirectUris: ['http://localhost:*/oauth/provider/github/callback'],
  });
  slackServer = new MockOAuthServer(new TestTokenFactory({ issuer: 'https://slack.mock.local' }), {
    autoApprove: true,
    testUser: slackOmar,
    clientId: 'slack-client',
    validRedirectUris: ['http://localhost:*/oauth/provider/slack/callback'],
  });
  await Promise.all([githubServer.start(), slackServer.start()]);
  process.env['GITHUB_ISSUER'] = githubServer.info.issuer;
  process.env['GITHUB_CLIENT_ID'] = 'github-client';
  process.env['SLACK_ISSUER'] = slackServer.info.issuer;
  process.env['SLACK_CLIENT_ID'] = 'slack-client';
});

afterAll(async () => {
  delete process.env['GITHUB_ISSUER'];
  delete process.env['GITHUB_CLIENT_ID'];
  delete process.env['SLACK_ISSUER'];
  delete process.env['SLACK_CLIENT_ID'];
  await Promise.all([githubServer?.stop(), slackServer?.stop()]);
});

function claimsOf(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>;
}

/** Type `email` on the picker, link GitHub as `account` (then Slack as `slackAccount`), consent, return the claims. */
async function signIn(
  baseUrl: string,
  email: string,
  account: MockTestUser,
  slackAccount?: MockTestUser,
): Promise<Record<string, unknown>> {
  githubServer.setTestUser(account);
  if (slackAccount) slackServer.setTestUser(slackAccount);
  const { generateCodeVerifier, sha256Base64url } = await import('@frontmcp/utils');
  const verifier = generateCodeVerifier();
  const authorizeUrl = new URL(`${baseUrl}/oauth/authorize`);
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: 'e2e-client',
    redirect_uri: REDIRECT_URI,
    code_challenge: sha256Base64url(verifier),
    code_challenge_method: 'S256',
    scope: 'openid',
    state: 'e2e-state',
  }).toString();
  const page = await browserFetch(authorizeUrl.toString(), { redirect: 'manual' });
  const pendingAuthId = (await page.text()).match(/name="pending_auth_id" value="([^"]+)"/)?.[1] ?? '';

  const callbackUrl = new URL(`${baseUrl}/oauth/callback`);
  callbackUrl.search = new URLSearchParams([
    ['pending_auth_id', pendingAuthId],
    ['federated', 'true'],
    ['email', email],
    ['providers', 'github'],
    ...(slackAccount ? [['providers', 'slack']] : []),
  ]).toString();

  let current = callbackUrl.toString();
  let consentForm: URLSearchParams | undefined;
  let code: string | undefined;
  for (let hop = 0; hop < 10 && !code; hop++) {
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
      const html = await res.text();
      expect(html).toContain('Select Tools to Enable');
      current = `${baseUrl}/oauth/provider/_consent/callback`;
      consentForm = new URLSearchParams({
        consent_session: html.match(/name="consent_session"\s+value="([^"]+)"/)?.[1] ?? '',
        csrf: html.match(/name="csrf"\s+value="([^"]+)"/)?.[1] ?? '',
        consent_submitted: '1',
        tools: 'github-repos',
      });
      continue;
    }
    const next = new URL(location, current);
    if (next.href.startsWith(REDIRECT_URI)) code = next.searchParams.get('code') ?? undefined;
    current = next.toString();
  }
  expect(code).toBeDefined();

  const tokenRes = await browserFetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: code ?? '',
      redirect_uri: REDIRECT_URI,
      client_id: 'e2e-client',
      code_verifier: verifier,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  return claimsOf(((await tokenRes.json()) as { access_token: string }).access_token);
}

test.describe("Provider sign-in with federatedAuth.subjectFrom: 'email'", () => {
  test.use({
    server: 'apps/e2e/demo-e2e-orchestrated/src/main-multi-provider.ts',
    project: 'demo-e2e-orchestrated',
    env: { JWT_SECRET, SUBJECT_FROM: 'email' },
  });

  test('gives two GitHub accounts that typed one email the same subject, marked unverified', async ({ server }) => {
    const first = await signIn(server.info.baseUrl, 'shared@example.com', nour);
    const second = await signIn(server.info.baseUrl, 'shared@example.com', omar);

    expect(first['sub']).toBe(second['sub']);
    expect(first['email']).toBe('shared@example.com');
    expect(first['email_verified']).toBe(false);
  });
});

test.describe.each([
  ['by default', { JWT_SECRET }],
  ["with the 1.15 federatedAuth.subjectFrom: 'provider'", { JWT_SECRET, SUBJECT_FROM: 'provider' }],
])('Provider sign-in %s', (_label, env) => {
  test.use({
    server: 'apps/e2e/demo-e2e-orchestrated/src/main-multi-provider.ts',
    project: 'demo-e2e-orchestrated',
    env,
  });

  test('names each user by the GitHub account linked, not the typed email', async ({ server }) => {
    const first = await signIn(server.info.baseUrl, 'shared@example.com', nour);
    const second = await signIn(server.info.baseUrl, 'shared@example.com', omar);

    expect(first['sub']).toBe(nour.sub);
    expect(second['sub']).toBe(omar.sub);
    expect(first['email']).toBe(nour.email);
    expect(first).not.toHaveProperty('email_verified');
    // GitHub does not say whether this one is verified
    expect(second['email_verified']).toBe(false);
  });

  test('takes the email and name only from the account that names the user', async ({ server }) => {
    const claims = await signIn(server.info.baseUrl, 'shared@example.com', lina, slackOmar);

    expect(claims['sub']).toBe(lina.sub);
    expect(claims['email']).toBeUndefined();
    expect(claims['name']).toBeUndefined();
  });
});
