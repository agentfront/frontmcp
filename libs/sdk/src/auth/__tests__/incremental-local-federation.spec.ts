/**
 * An "authorize this app" link completed through a provider this server links (local mode with `auth.providers`): the
 * federated session keeps the user the link was made for, so the completion names nobody in the browser's sign-in
 * cookie and mints for that user. An ordinary sign-in through the same provider still sets the cookie. The provider
 * tokens of the grant the link expands stay readable with the token it leads to.
 */
import 'reflect-metadata';

import * as dns from 'node:dns';

import { credentialUserOwner, signIncrementalAuthTicket } from '@frontmcp/auth';

import {
  codeOf,
  enterpriseAuth,
  EnterpriseWorld,
  IDP,
  REMOTE,
} from '../../__test-utils__/helpers/enterprise-remote.helpers';
import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  authorizePath,
  callToolWithToken,
  CookieJar,
  decodeJwtPayload,
  disposeServers,
  exchangeCode,
  httpGet,
  inputValue,
  postForm,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { type Scope } from '../../scope/scope.instance';
import { incrementalTicketAudience } from '../authorized-apps.utils';
import { type LocalPrimaryAuth } from '../instances/instance.local-primary-auth';

jest.mock('node:dns', () => ({ promises: { lookup: jest.fn() } }));
jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  pinnedFetch: () => (input: string | URL, init?: RequestInit) => fetch(input, init),
}));

@Tool({ name: 'list_notes', inputSchema: {} })
class ListNotesTool extends ToolContext {
  async execute() {
    return { notes: [] };
  }
}

@Tool({ name: 'list_tasks', inputSchema: {} })
class ListTasksTool extends ToolContext {
  async execute() {
    return { tasks: [] };
  }
}

@Tool({ name: 'provider_tokens', inputSchema: {} })
class ProviderTokensTool extends ToolContext {
  async execute() {
    return {
      github: await this.orchestration.tryGetToken('github'),
      slack: await this.orchestration.tryGetToken('slack'),
    };
  }
}

@App({ id: 'notes', name: 'Notes', tools: [ListNotesTool, ProviderTokensTool] })
class NotesApp {}

@App({ id: 'tasks', name: 'Tasks', tools: [ListTasksTool] })
class TasksApp {}

type AuthConfig = NonNullable<FrontMcpConfigInput['auth']>;

const HOST = 'desk.example.com';
const CLIENT_ID = 'desk-client';
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';
const GITHUB = 'https://github.example.com';
const SLACK = 'https://slack.example.com';
const GITHUB_LINK = { id: 'github', origin: GITHUB, code: 'gh-code' };
const SLACK_LINK = { id: 'slack', origin: SLACK, code: 'slack-code' };
const KEYS: Record<string, { sub: string; org: string }> = {
  'ada-key': { sub: 'user-ada', org: 'acme' },
  'bob-key': { sub: 'user-bob', org: 'acme' },
  'other-ada-key': { sub: 'user-ada', org: 'globex' },
};

const servers: TestFetchServer[] = [];
const realFetch = globalThis.fetch;
const savedSecret = process.env['JWT_SECRET'];

beforeAll(() => {
  process.env['JWT_SECRET'] = 'f'.repeat(64);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== GITHUB && url.origin !== SLACK) return realFetch(input, init);
    if (url.pathname === '/token') {
      const code = new URLSearchParams(String(init?.body)).get('code');
      return Response.json({ access_token: `token-for-${code}`, token_type: 'Bearer', expires_in: 3600 });
    }
    if (url.pathname === '/userinfo') return Response.json({ sub: 'provider|ada', email: 'ada@example.com' });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await disposeServers(servers);
  if (savedSecret === undefined) delete process.env['JWT_SECRET'];
  else process.env['JWT_SECRET'] = savedSecret;
});

async function federatedServer(
  overrides: Record<string, unknown> = {},
  apps: FrontMcpConfigInput['apps'] = [NotesApp, TasksApp],
): Promise<{ server: TestFetchServer; scope: Scope }> {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps,
    auth: {
      mode: 'local',
      dcr: { clients: [{ clientId: CLIENT_ID, redirectUris: [REDIRECT_URI] }] },
      providers: [
        {
          id: 'github',
          authorizeUrl: `${GITHUB}/authorize`,
          tokenUrl: `${GITHUB}/token`,
          userInfoEndpoint: `${GITHUB}/userinfo`,
          clientId: 'github-client',
        },
        {
          id: 'slack',
          authorizeUrl: `${SLACK}/authorize`,
          tokenUrl: `${SLACK}/token`,
          userInfoEndpoint: `${SLACK}/userinfo`,
          clientId: 'slack-client',
        },
      ],
      incrementalAuth: { enabled: true },
      login: { fields: { apiKey: { type: 'password', label: 'API Key', required: true } } },
      authenticate: async (input: { fields: Record<string, string> }) => {
        const user = KEYS[input.fields['apiKey'] ?? ''];
        return user
          ? { ok: true, sub: user.sub, claims: { org: user.org } }
          : { ok: false, message: 'Invalid API key', retryField: 'apiKey' };
      },
      ...overrides,
    } as AuthConfig,
  });
  servers.push(server);
  return { server, scope: server.instance.getScopes()[0] as Scope };
}

/** An "authorize this app" ticket: add Tasks to the grant of `sub`, which holds Notes. */
function ticketFor(scope: Scope, sub: string): string {
  const auth = scope.auth as unknown as LocalPrimaryAuth;
  const owner = credentialUserOwner({ sub, principalIssuer: auth.userStoreIssuer });
  return signIncrementalAuthTicket(
    {
      sub,
      owner,
      appId: 'tasks',
      priorAppIds: ['notes'],
      subjectOrigin: 'server',
      clientId: CLIENT_ID,
      audience: incrementalTicketAudience(scope),
    },
    auth.signingSecret ?? '',
  );
}

/** Open the authorize page (with `query`) and answer it with `fields`; the server's answer. */
async function answerAuthorizePage(
  server: TestFetchServer,
  browser: CookieJar,
  fields: Record<string, string>,
  query: { ticket?: string; apps?: string } = {},
): Promise<Response> {
  const page = await httpGet(
    server.handler,
    authorizePath({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, state: 's1', ...query }),
    HOST,
    {},
    browser,
  );
  const pendingAuthId = inputValue(await page.text(), 'pending_auth_id') ?? '';
  expect(pendingAuthId).not.toBe('');
  return postForm(server.handler, '/oauth/callback', { pending_auth_id: pendingAuthId, ...fields }, HOST, {}, browser);
}

/** Open the authorize page (with `query`), sign in with `apiKey` and link the provider; the server's last answer. */
async function signInThrough(
  provider: { id: string; origin: string; code: string },
  server: TestFetchServer,
  apiKey: string,
  browser: CookieJar,
  query?: { ticket?: string; apps?: string },
) {
  const fields = { federated: 'true', providers: provider.id, apiKey };
  const toProvider = await answerAuthorizePage(server, browser, fields, query);
  const providerUrl = new URL(toProvider.headers.get('location') ?? '');
  expect(providerUrl.origin).toBe(provider.origin);
  const answer = new URLSearchParams({ code: provider.code, state: providerUrl.searchParams.get('state') ?? '' });
  return httpGet(server.handler, `/oauth/provider/${provider.id}/callback?${answer}`, HOST, {}, browser);
}

function signInThroughGithub(server: TestFetchServer, apiKey: string, browser: CookieJar, ticket?: string) {
  return signInThrough(GITHUB_LINK, server, apiKey, browser, { ticket });
}

const setsBrowserCookie = (response: Response) =>
  response.headers.getSetCookie().some((cookie) => cookie.includes('frontmcp_browser='));

async function tokensOf(server: TestFetchServer, answer: Response): Promise<{ access: string; refresh: string }> {
  const location = answer.headers.get('location') ?? '';
  expect(location.startsWith(REDIRECT_URI)).toBe(true);
  const code = new URL(location).searchParams.get('code') ?? '';
  const { body } = await exchangeCode(server.handler, { code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI }, HOST);
  return { access: String(body['access_token']), refresh: String(body['refresh_token']) };
}

async function claimsOf(server: TestFetchServer, answer: Response): Promise<Record<string, unknown>> {
  return decodeJwtPayload((await tokensOf(server, answer)).access);
}

/** The ticket of the link a call to Tasks answers with, for a token that does not cover it. */
async function ticketFromCall(server: TestFetchServer, token: string): Promise<string> {
  const headers = { host: HOST, authorization: `Bearer ${token}` };
  const { message } = await rpc20260728(
    server.handler,
    'tools/call',
    { name: 'list_tasks', arguments: {} },
    { headers },
  );
  const { _meta } = message.result as { _meta: Record<string, unknown> };
  return new URL(String(_meta['authUrl']), `http://${HOST}`).searchParams.get('ticket') ?? '';
}

async function providerTokens(server: TestFetchServer, token: string): Promise<unknown> {
  return (await callToolWithToken(server.handler, 'provider_tokens', token, HOST)).result;
}

describe('an "authorize this app" link completed through a linked provider in local mode', () => {
  it('names nobody in the sign-in cookie, and mints for the user the link was made for', async () => {
    const { server, scope } = await federatedServer();

    const answer = await signInThroughGithub(server, 'ada-key', new CookieJar(), ticketFor(scope, 'user-ada'));

    expect(answer.status).toBe(302);
    expect(setsBrowserCookie(answer)).toBe(false);
    const claims = await claimsOf(server, answer);
    expect(claims['sub']).toBe('user-ada');
    expect(new Set(claims['authorized_apps'] as string[])).toEqual(new Set(['notes', 'tasks']));
  });

  it('keeps the user the link was made for on the federated session', async () => {
    const { server, scope } = await federatedServer();
    const auth = scope.auth as unknown as LocalPrimaryAuth;
    const stored = jest.spyOn(auth.federatedSessionStore!, 'store');

    await signInThroughGithub(server, 'ada-key', new CookieJar(), ticketFor(scope, 'user-ada'));

    expect(stored.mock.calls[0]?.[0]).toMatchObject({ incrementalSubject: { sub: 'user-ada' } });
  });

  it('still names the user in the sign-in cookie on an ordinary sign-in through the provider', async () => {
    const { server } = await federatedServer();

    const answer = await signInThroughGithub(server, 'ada-key', new CookieJar());

    expect(answer.status).toBe(302);
    expect(setsBrowserCookie(answer)).toBe(true);
    expect((await claimsOf(server, answer))['sub']).toBe('user-ada');
  });
});

describe('the provider tokens of a grant an "authorize this app" link expands', () => {
  /** Ada signs in for Notes and links GitHub in `browser`: her token, and the ticket of the link that adds Tasks. */
  async function adaWithGithub(browser: CookieJar, overrides?: Record<string, unknown>) {
    const { server } = await federatedServer(overrides);
    const { access } = await tokensOf(
      server,
      await signInThrough(GITHUB_LINK, server, 'ada-key', browser, { apps: 'notes' }),
    );
    expect(await providerTokens(server, access)).toEqual({ github: 'token-for-gh-code', slack: null });
    return { server, access, ticket: await ticketFromCall(server, access) };
  }

  it.each([
    ['without a tenant', {}],
    ['with a tenant', { tenant: 'org' }],
  ])('are readable with the new token %s, after its refresh too, and with the old one', async (_case, overrides) => {
    const browser = new CookieJar();
    const { server, access, ticket } = await adaWithGithub(browser, overrides);

    const expanded = await tokensOf(server, await answerAuthorizePage(server, browser, {}, { ticket }));

    expect(await providerTokens(server, expanded.access)).toEqual({ github: 'token-for-gh-code', slack: null });
    expect(await providerTokens(server, access)).toEqual({ github: 'token-for-gh-code', slack: null });
    const refresh = { grant_type: 'refresh_token', refresh_token: expanded.refresh, client_id: CLIENT_ID };
    const refreshed = await (await postForm(server.handler, '/oauth/token', refresh, HOST)).json();
    expect(await providerTokens(server, String((refreshed as Record<string, unknown>)['access_token']))).toEqual({
      github: 'token-for-gh-code',
      slack: null,
    });
  });

  it('sign the person in at an enterprise remote with the new token, after its refresh too, and with the old one', async () => {
    const world = new EnterpriseWorld();
    const providers = [
      {
        id: 'idp',
        issuer: IDP,
        authorizeUrl: `${IDP}/authorize`,
        tokenUrl: `${IDP}/token`,
        jwksUri: `${IDP}/jwks`,
        clientId: 'gateway',
      },
    ];
    const mail = App.remote(REMOTE, { name: 'mail', remoteAuth: enterpriseAuth() });
    jest.mocked(dns.promises.lookup).mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
    const outside = jest.spyOn(globalThis, 'fetch').mockImplementation(world.fetch);
    try {
      const { server } = await federatedServer({ providers }, [NotesApp, TasksApp, mail]);
      const browser = new CookieJar();
      const idp = { id: 'idp', origin: IDP, code: codeOf({ sub: 'ada' }) };
      const first = await tokensOf(
        server,
        await signInThrough(idp, server, 'ada-key', browser, { apps: 'notes,mail' }),
      );
      const whoami = async (token: string) => {
        const headers = { host: HOST, authorization: `Bearer ${token}` };
        const params = { name: 'mail.whoami', arguments: {} };
        return JSON.stringify((await rpc20260728(server.handler, 'tools/call', params, { headers })).message);
      };
      expect(await whoami(first.access)).toContain('ada reads whoami');

      const ticket = await ticketFromCall(server, first.access);
      const expanded = await tokensOf(server, await answerAuthorizePage(server, browser, {}, { ticket }));
      const refresh = { grant_type: 'refresh_token', refresh_token: expanded.refresh, client_id: CLIENT_ID };

      expect(await whoami(expanded.access)).toContain('ada reads whoami');
      const refreshed = await (await postForm(server.handler, '/oauth/token', refresh, HOST)).json();
      expect(await whoami(String((refreshed as Record<string, unknown>)['access_token']))).toContain(
        'ada reads whoami',
      );
      expect(await whoami(first.access)).toContain('ada reads whoami');
      expect(world.mixUps).toEqual([]);
    } finally {
      outside.mockRestore();
    }
  });

  it('are readable beside those of a provider linked at the link', async () => {
    const { server, ticket } = await adaWithGithub(new CookieJar());

    const signedIn = await signInThrough(SLACK_LINK, server, 'ada-key', new CookieJar(), { ticket });
    const { access } = await tokensOf(server, signedIn);

    expect(await providerTokens(server, access)).toEqual({
      github: 'token-for-gh-code',
      slack: 'token-for-slack-code',
    });
  });

  it('give way to the token of the same provider linked again at the link', async () => {
    const { server, ticket } = await adaWithGithub(new CookieJar());

    const linkedAgain = { ...GITHUB_LINK, code: 'gh-code-2' };
    const signedIn = await signInThrough(linkedAgain, server, 'ada-key', new CookieJar(), { ticket });
    const { access } = await tokensOf(server, signedIn);

    expect(await providerTokens(server, access)).toEqual({ github: 'token-for-gh-code-2', slack: null });
  });

  it('stay with their user when another one signs in at the link, or at the used link', async () => {
    const { server, ticket } = await adaWithGithub(new CookieJar());

    const refused = await answerAuthorizePage(
      server,
      new CookieJar(),
      { federated: 'true', providers: 'slack', apiKey: 'bob-key' },
      { ticket },
    );
    const signedIn = await signInThrough(SLACK_LINK, server, 'bob-key', new CookieJar(), { ticket });
    const { access } = await tokensOf(server, signedIn);

    expect(refused.status).toBe(400);
    expect(decodeJwtPayload(access)['sub']).toBe('user-bob');
    expect(await providerTokens(server, access)).toEqual({ github: null, slack: 'token-for-slack-code' });
  });

  it('stay with the user of their tenant when a user of another tenant with the same subject signs in', async () => {
    const { server, ticket } = await adaWithGithub(new CookieJar(), { tenant: 'org' });

    const signedIn = await signInThrough(SLACK_LINK, server, 'other-ada-key', new CookieJar(), { ticket });
    const { access } = await tokensOf(server, signedIn);

    expect(decodeJwtPayload(access)).toMatchObject({ sub: 'user-ada', org: 'globex' });
    expect(await providerTokens(server, access)).toEqual({ github: null, slack: 'token-for-slack-code' });
  });
});
