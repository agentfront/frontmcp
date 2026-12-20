/**
 * An "authorize this app" link completed through a provider this server links (local mode with `auth.providers`): the
 * federated session keeps the user the link was made for, so the completion names nobody in the browser's sign-in
 * cookie and mints for that user. An ordinary sign-in through the same provider still sets the cookie.
 */
import 'reflect-metadata';

import { credentialUserOwner, signIncrementalAuthTicket } from '@frontmcp/auth';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  authorizePath,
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
import { type LocalPrimaryAuth } from '../instances/instance.local-primary-auth';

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

@App({ id: 'notes', name: 'Notes', tools: [ListNotesTool] })
class NotesApp {}

@App({ id: 'tasks', name: 'Tasks', tools: [ListTasksTool] })
class TasksApp {}

type AuthConfig = NonNullable<FrontMcpConfigInput['auth']>;

const HOST = 'desk.example.com';
const CLIENT_ID = 'desk-client';
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';
const GITHUB = 'https://github.example.com';
const KEYS: Record<string, string> = { 'ada-key': 'user-ada', 'bob-key': 'user-bob' };

const servers: TestFetchServer[] = [];
const realFetch = globalThis.fetch;
const savedSecret = process.env['JWT_SECRET'];

beforeAll(() => {
  process.env['JWT_SECRET'] = 'f'.repeat(64);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== GITHUB) return realFetch(input, init);
    if (url.pathname === '/token') {
      return Response.json({ access_token: 'gh-access-token', token_type: 'Bearer', expires_in: 3600 });
    }
    if (url.pathname === '/userinfo') return Response.json({ sub: 'gh|ada', email: 'ada@example.com' });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await disposeServers(servers);
  if (savedSecret === undefined) delete process.env['JWT_SECRET'];
  else process.env['JWT_SECRET'] = savedSecret;
});

async function federatedServer(): Promise<{ server: TestFetchServer; scope: Scope }> {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [NotesApp, TasksApp],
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
      ],
      incrementalAuth: { enabled: true },
      login: { fields: { apiKey: { type: 'password', label: 'API Key', required: true } } },
      authenticate: async (input: { fields: Record<string, string> }) => {
        const sub = KEYS[input.fields['apiKey'] ?? ''];
        return sub ? { ok: true, sub } : { ok: false, message: 'Invalid API key', retryField: 'apiKey' };
      },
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
    { sub, owner, appId: 'tasks', priorAppIds: ['notes'], subjectOrigin: 'server', clientId: CLIENT_ID },
    auth.signingSecret ?? '',
  );
}

/** Open the authorize page (with `ticket`), sign in with `apiKey` and link GitHub; the server's last answer. */
async function signInThroughGithub(server: TestFetchServer, apiKey: string, browser: CookieJar, ticket?: string) {
  const page = await httpGet(
    server.handler,
    authorizePath({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, state: 's1', ...(ticket && { ticket }) }),
    HOST,
    {},
    browser,
  );
  const pendingAuthId = inputValue(await page.text(), 'pending_auth_id') ?? '';
  expect(pendingAuthId).not.toBe('');
  const toProvider = await postForm(
    server.handler,
    '/oauth/callback',
    { pending_auth_id: pendingAuthId, federated: 'true', providers: 'github', apiKey },
    HOST,
    {},
    browser,
  );
  const providerUrl = new URL(toProvider.headers.get('location') ?? '');
  expect(providerUrl.origin).toBe(GITHUB);
  const query = new URLSearchParams({ code: 'gh-code', state: providerUrl.searchParams.get('state') ?? '' });
  return httpGet(server.handler, `/oauth/provider/github/callback?${query}`, HOST, {}, browser);
}

const setsBrowserCookie = (response: Response) =>
  response.headers.getSetCookie().some((cookie) => cookie.includes('frontmcp_browser='));

async function claimsOf(server: TestFetchServer, answer: Response): Promise<Record<string, unknown>> {
  const location = answer.headers.get('location') ?? '';
  expect(location.startsWith(REDIRECT_URI)).toBe(true);
  const code = new URL(location).searchParams.get('code') ?? '';
  const { body } = await exchangeCode(server.handler, { code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI }, HOST);
  return decodeJwtPayload(String(body['access_token']));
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
