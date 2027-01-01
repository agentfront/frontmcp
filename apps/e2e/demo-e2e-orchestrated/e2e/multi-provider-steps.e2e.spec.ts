/**
 * E2E: `incrementalAuth.showAllAppsAtOnce: false` on the multi-provider server. The sign-in asks about GitHub,
 * then Slack, one page each; Slack is skipped, the last step carries the email, and the sign-in goes on to GitHub
 * as the one-page picker's would. The GitHub token of a sign-in stays readable after a link adds another app to it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { signIncrementalAuthTicket } from '@frontmcp/auth';
import { expect, MockOAuthServer, test, TestTokenFactory, type ServerFixture } from '@frontmcp/testing';

import { browserFetch } from './browser-fetch';
import { ticketAudienceOf } from './ticket-audience';

let githubServer: MockOAuthServer;
let slackServer: MockOAuthServer;
const storageDirectory = mkdtempSync(join(tmpdir(), 'frontmcp-provider-steps-'));
const sqlitePath = join(storageDirectory, 'tokens.sqlite');

beforeAll(async () => {
  githubServer = new MockOAuthServer(new TestTokenFactory({ issuer: 'https://github.mock.local' }), {
    autoApprove: true,
    testUser: { sub: 'github-user-123', email: 'user@github.example.com', name: 'GitHub Test User' },
    clientId: 'github-client',
    validRedirectUris: ['http://localhost:*/oauth/provider/github/callback'],
  });
  slackServer = new MockOAuthServer(new TestTokenFactory({ issuer: 'https://slack.mock.local' }), {
    autoApprove: true,
    testUser: { sub: 'slack-user-456', email: 'user@slack.example.com', name: 'Slack Test User' },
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
  rmSync(storageDirectory, { recursive: true, force: true });
});

const JWT_SECRET = 'orchestrated-e2e-shared-secret-0123456789';

test.describe('Step-by-step provider picker E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-orchestrated/src/main-multi-provider.ts',
    project: 'demo-e2e-orchestrated',
    env: { JWT_SECRET, PROVIDER_STEPS: '1', INCREMENTAL_SIGN_IN: '0', TOKEN_STORAGE_SQLITE_PATH: sqlitePath },
  });

  function field(html: string, name: string): string {
    return html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1] ?? '';
  }

  function openAuthorize(baseUrl: string, codeChallenge: string, params: Record<string, string>): Promise<Response> {
    const authorizeUrl = new URL(`${baseUrl}/oauth/authorize`);
    authorizeUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: 'e2e-client',
      redirect_uri: 'http://127.0.0.1:65000/callback',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      scope: 'openid',
      state: 'e2e-state',
      ...params,
    }).toString();
    return browserFetch(authorizeUrl.toString(), { redirect: 'manual' });
  }

  /** Links GitHub and skips Slack, one page each; the answer of the last page. */
  async function linkGithubOnly(baseUrl: string, codeChallenge: string, params: Record<string, string> = {}) {
    const first = await openAuthorize(baseUrl, codeChallenge, params);
    const firstHtml = await first.text();
    expect(first.status).toBe(200);
    expect(firstHtml).toContain('Step 1 of 2');
    expect(firstHtml).toContain('Authorize github');
    const pendingAuthId = field(firstHtml, 'pending_auth_id');
    const csrf = field(firstHtml, 'csrf');

    const answer = (step: string, action: string, extra: Record<string, string> = {}) =>
      browserFetch(`${baseUrl}/oauth/callback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          pending_auth_id: pendingAuthId,
          federated: 'true',
          csrf,
          federated_step: step,
          action,
          ...extra,
        }).toString(),
        redirect: 'manual',
      });

    const second = await answer('0', 'continue');
    const secondHtml = await second.text();
    expect(second.status).toBe(200);
    expect(secondHtml).toContain('Step 2 of 2');
    expect(secondHtml).toContain('Authorize slack');
    expect(secondHtml).toContain('name="email"');

    return answer('1', 'skip', { email: 'user@example.com' });
  }

  test('asks about each provider on its own page and goes on to the one linked', async ({ server }) => {
    const { generatePkcePair } = await import('@frontmcp/utils');
    const { codeChallenge } = await generatePkcePair();

    const toProvider = await linkGithubOnly(server.info.baseUrl, codeChallenge);

    expect(toProvider.status).toBe(302);
    expect(toProvider.headers.get('location')).toContain(githubServer.info.issuer);
  });

  /** The page an incremental authorization for the GitHub app shows, with a ticket naming its user and server as given. */
  async function incrementalPage(
    baseUrl: string,
    named: { subjectOrigin?: 'server'; audience?: string },
    codeChallenge?: string,
  ): Promise<string> {
    const { generatePkcePair } = await import('@frontmcp/utils');
    codeChallenge ??= (await generatePkcePair()).codeChallenge;
    const ticket = signIncrementalAuthTicket({ sub: 'user-1', appId: 'github', ...named }, JWT_SECRET);
    const page = await openAuthorize(baseUrl, codeChallenge, { mode: 'incremental', app: 'github', ticket });
    expect(page.status).toBe(200);
    return page.text();
  }

  test('starts a full sign-in for a ticket that does not name who named its user', async ({ server }) => {
    const html = await incrementalPage(server.info.baseUrl, { audience: ticketAudienceOf(server.info.baseUrl) });

    expect(html).toContain('Step 1 of 2');
    expect(html).not.toContain('Authorization Required');
  });

  test('keeps an incremental authorization for a ticket of a user this server named', async ({ server }) => {
    const audience = ticketAudienceOf(server.info.baseUrl);
    const html = await incrementalPage(server.info.baseUrl, { subjectOrigin: 'server', audience });

    expect(html).toContain('Authorization Required');
  });

  test('starts a full sign-in for a ticket that does not name this server', async ({ server }) => {
    for (const audience of [undefined, ticketAudienceOf('https://other.example.com')]) {
      const html = await incrementalPage(server.info.baseUrl, { subjectOrigin: 'server', audience });

      expect(html).toContain('Step 1 of 2');
      expect(html).not.toContain('Authorization Required');
    }
  });

  /** Walks from `start` to the client as the browser does, answering the consent screen with `consent`; its tokens and the cookies set. */
  async function tokenFrom(baseUrl: string, start: string, codeVerifier: string, consent: [string, string][]) {
    let current = start;
    let form: URLSearchParams | undefined;
    let clientCode: string | undefined;
    const cookiesSet: string[] = [];

    for (let hop = 0; hop < 10 && !clientCode; hop++) {
      const res = await browserFetch(
        current,
        form
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: form.toString(),
              redirect: 'manual',
            }
          : { redirect: 'manual' },
      );
      form = undefined;
      if (current.startsWith(baseUrl)) cookiesSet.push(...res.headers.getSetCookie());
      const location = res.headers.get('location');
      if (!location) {
        // The consent screen of this server
        const page = await res.text();
        expect(res.status).toBe(200);
        const action = page.match(/<form[^>]*action="([^"]+)"/)?.[1] ?? '/oauth/callback';
        form = new URLSearchParams([['consent_submitted', '1'], ...consent]);
        for (const [, name, value] of page.matchAll(
          /<input[^>]*type="hidden"[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g,
        )) {
          form.set(name, value);
        }
        current = new URL(action.replace(/&amp;/g, '&'), baseUrl).toString();
        continue;
      }
      const next = new URL(location, current);
      if (next.origin === 'http://127.0.0.1:65000') clientCode = next.searchParams.get('code') ?? undefined;
      current = next.toString();
    }

    expect(clientCode).toBeDefined();
    const token = await browserFetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: clientCode ?? '',
        redirect_uri: 'http://127.0.0.1:65000/callback',
        client_id: 'e2e-client',
        code_verifier: codeVerifier,
      }).toString(),
    });
    expect(token.status).toBe(200);
    const issued = (await token.json()) as { access_token: string; refresh_token: string };
    return { accessToken: issued.access_token, refreshToken: issued.refresh_token, cookiesSet };
  }

  test('adds the app through GitHub for the user of the ticket, and names nobody in the sign-in cookie', async ({
    server,
  }) => {
    const { generatePkcePair } = await import('@frontmcp/utils');
    const { codeVerifier, codeChallenge } = await generatePkcePair();
    const audience = ticketAudienceOf(server.info.baseUrl);
    const html = await incrementalPage(server.info.baseUrl, { subjectOrigin: 'server', audience }, codeChallenge);
    const baseUrl = server.info.baseUrl;
    const start = `${baseUrl}/oauth/callback?${new URLSearchParams({
      pending_auth_id: field(html, 'pending_auth_id'),
      federated: 'true',
      providers: 'github',
    })}`;

    const { accessToken, cookiesSet } = await tokenFrom(baseUrl, start, codeVerifier, [
      ['tools', 'github-repos'],
      ['federated', 'true'],
      ['providers', 'github'],
    ]);

    expect(cookiesSet.some((cookie) => cookie.startsWith('frontmcp_browser='))).toBe(false);
    const claims = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString()) as Record<
      string,
      unknown
    >;
    expect(claims['sub']).toBe('user-1');
    expect(claims['authorized_apps']).toContain('github');
  });

  const linkCases: [string, [string, string][]][] = [
    ['no provider', []],
    [
      'Slack',
      [
        ['federated', 'true'],
        ['providers', 'slack'],
      ],
    ],
  ];

  /** Signs in with GitHub for its app, then adds Tasks by the link of a denied call; the tokens of both grants. */
  async function addTasksByLink(server: ServerFixture, linkFields: [string, string][], beforeAdding?: () => void) {
    const { generatePkcePair } = await import('@frontmcp/utils');
    const baseUrl = server.info.baseUrl;
    const tools: [string, string][] = [
      ['tools', 'github-repos'],
      ['tools', 'create-task'],
    ];
    const pkce = await generatePkcePair();
    const toGithub = await linkGithubOnly(baseUrl, pkce.codeChallenge, { apps: 'github' });
    const start = toGithub.headers.get('location') ?? '';
    const first = await tokenFrom(baseUrl, start, pkce.codeVerifier, tools);
    const client = await server.createClient({ token: first.accessToken });
    const denied = await client.tools.call('create-task', { title: 'needs Tasks' });
    await client.disconnect();
    const ticket = new URL(String(denied.raw._meta?.['authUrl']), baseUrl).searchParams.get('ticket') ?? '';
    expect(ticket).not.toBe('');

    const second = await generatePkcePair();
    const page = await (await openAuthorize(baseUrl, second.codeChallenge, { ticket })).text();
    expect(page).toContain('Authorization Required');
    const pendingAuthId = field(page, 'pending_auth_id');
    const link = new URLSearchParams([['pending_auth_id', pendingAuthId], ...linkFields]);
    beforeAdding?.();
    const expanded = await tokenFrom(baseUrl, `${baseUrl}/oauth/callback?${link}`, second.codeVerifier, [
      ...tools,
      ...linkFields,
    ]);
    return { first, expanded };
  }

  async function readsGithubToken(server: ServerFixture, accessToken: string): Promise<boolean> {
    const client = await server.createClient({ token: accessToken });
    try {
      const repos = await client.tools.call('github-repos', { limit: 1 });
      return repos.json<{ tokenReceived: boolean }>().tokenReceived;
    } finally {
      await client.disconnect();
    }
  }

  for (const [linked, linkFields] of linkCases) {
    test(`keeps the GitHub token readable after a link that links ${linked} adds an app`, async ({ server }) => {
      const { expanded } = await addTasksByLink(server, linkFields);

      const expandedClient = await server.createClient({ token: expanded.accessToken });
      try {
        expect(await expandedClient.tools.call('create-task', { title: 'now allowed' })).toBeSuccessful();
      } finally {
        await expandedClient.disconnect();
      }
      expect(await readsGithubToken(server, expanded.accessToken)).toBe(true);
    });
  }

  /** The access token a refresh gives. */
  async function refresh(baseUrl: string, refreshToken: string): Promise<string> {
    const response = await browserFetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: 'e2e-client',
      }).toString(),
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { access_token: string }).access_token;
  }

  test('keeps the GitHub token of both grants when it could not be copied for the added app', async ({ server }) => {
    const { baseUrl } = server.info;
    const database = new DatabaseSync(sqlitePath, { timeout: 5_000 });
    try {
      const { first, expanded } = await addTasksByLink(server, [], () =>
        database.exec(`CREATE TRIGGER refuse_provider_tokens BEFORE INSERT ON kv WHEN NEW.key LIKE '%otok:%'
          BEGIN SELECT RAISE(ABORT, 'store unavailable'); END`),
      );
      expect(await readsGithubToken(server, expanded.accessToken)).toBe(false);
      database.exec('DROP TRIGGER refuse_provider_tokens');

      const refreshedExpanded = await refresh(baseUrl, expanded.refreshToken);
      const refreshedFirst = await refresh(baseUrl, first.refreshToken);

      expect(await readsGithubToken(server, refreshedExpanded)).toBe(true);
      expect(await readsGithubToken(server, refreshedFirst)).toBe(true);
    } finally {
      database.exec('DROP TRIGGER IF EXISTS refuse_provider_tokens');
      database.close();
    }
  });
});
