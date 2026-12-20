/**
 * `incrementalAuth.requireSignIn: true`: opening an "authorize this app" link asks for a sign-in, as an ordinary
 * sign-in does (the sign-in page in local mode, the identity provider in remote mode), and the app is added only when
 * the user who signed in is the user the link was made for.
 */
import 'reflect-metadata';

import { signIncrementalAuthTicket } from '@frontmcp/auth';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  approveClient,
  authorizePath,
  CookieJar,
  decodeJwtPayload,
  disposeServers,
  exchangeCode,
  httpGet,
  postForm,
  redirectParams,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { type Scope } from '../../scope/scope.instance';
import { INCREMENTAL_OTHER_USER } from '../flows/signin-binding.utils';
import { type LocalPrimaryAuth } from '../instances/instance.local-primary-auth';

jest.setTimeout(30_000);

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
const IDP = 'https://idp.example.com';
const CLIENT_ID = 'desk-client';
const OTHER_CLIENT_ID = 'other-client';
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';
const KEYS: Record<string, string> = { 'ada-key': 'user-ada', 'bob-key': 'user-bob' };

let providerUser = { sub: 'provider|ada', email: 'ada@example.com' };
const servers: TestFetchServer[] = [];
const realFetch = globalThis.fetch;
const savedSecret = process.env['JWT_SECRET'];

beforeAll(() => {
  process.env['JWT_SECRET'] = 'r'.repeat(64);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== IDP) return realFetch(input, init);
    if (url.pathname === '/token') {
      return Response.json({ access_token: 'provider-access-token', token_type: 'Bearer', expires_in: 3600 });
    }
    if (url.pathname === '/userinfo') return Response.json(providerUser);
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await disposeServers(servers);
  if (savedSecret === undefined) delete process.env['JWT_SECRET'];
  else process.env['JWT_SECRET'] = savedSecret;
});

async function serverWith(auth: Record<string, unknown>): Promise<{ server: TestFetchServer; scope: Scope }> {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [NotesApp, TasksApp],
    auth: auth as AuthConfig,
  });
  servers.push(server);
  return { server, scope: server.instance.getScopes()[0] as Scope };
}

function localServer(requireSignIn: boolean) {
  return serverWith({
    mode: 'local',
    dcr: {
      clients: [
        { clientId: CLIENT_ID, redirectUris: [REDIRECT_URI] },
        { clientId: OTHER_CLIENT_ID, redirectUris: [REDIRECT_URI] },
      ],
    },
    incrementalAuth: { enabled: true, requireSignIn },
    login: { fields: { apiKey: { type: 'password', label: 'API Key', required: true } } },
    authenticate: async (input: { fields: Record<string, string> }) => {
      const sub = KEYS[input.fields['apiKey'] ?? ''];
      return sub ? { ok: true, sub } : { ok: false, message: 'Invalid API key', retryField: 'apiKey' };
    },
  });
}

function localAuthOf(scope: Scope): LocalPrimaryAuth {
  return scope.auth as unknown as LocalPrimaryAuth;
}

/** An "authorize this app" link's ticket: add Tasks to the grant of `sub`, which holds Notes. */
function ticketFor(scope: Scope, sub: string): string {
  return signIncrementalAuthTicket(
    { sub, appId: 'tasks', priorAppIds: ['notes'], subjectOrigin: 'server' },
    localAuthOf(scope).signingSecret ?? '',
  );
}

function authorizeWith(server: TestFetchServer, ticket: string, browser: CookieJar, clientId = CLIENT_ID) {
  return httpGet(
    server.handler,
    authorizePath({ client_id: clientId, redirect_uri: REDIRECT_URI, scope: 'openid', state: 'st', ticket }),
    HOST,
    {},
    browser,
  );
}

function signInOn(server: TestFetchServer, page: string, browser: CookieJar, apiKey?: string) {
  const pendingAuthId = /name="pending_auth_id" value="([^"]+)"/.exec(page)?.[1] ?? '';
  return postForm(
    server.handler,
    '/oauth/callback',
    { pending_auth_id: pendingAuthId, ...(apiKey !== undefined && { apiKey }) },
    HOST,
    { origin: `http://${HOST}` },
    browser,
  );
}

describe('incrementalAuth.requireSignIn in local mode', () => {
  it('shows the sign-in page for a ticket, and keeps no profile from it', async () => {
    const { server, scope } = await localServer(true);
    const browser = new CookieJar();

    const page = await authorizeWith(server, ticketFor(scope, 'user-ada'), browser);
    const html = await page.text();

    expect(page.status).toBe(200);
    expect(html).toContain('name="apiKey"');
    expect(html).not.toContain('Authorization Required');
    const pendingAuthId = /name="pending_auth_id" value="([^"]+)"/.exec(html)?.[1] ?? '';
    const pending = await localAuthOf(scope).authorizationStore.getPendingAuthorization(pendingAuthId);
    expect(pending?.isIncremental).toBe(true);
    expect(pending?.verifiedLogin).toBeUndefined();
  });

  it('gives no code to a browser that presents a copied ticket without signing in', async () => {
    const { server, scope } = await localServer(true);
    const browser = new CookieJar();
    const page = await (await authorizeWith(server, ticketFor(scope, 'user-ada'), browser, OTHER_CLIENT_ID)).text();
    expect(page).toContain('name="apiKey"');

    const submitted = await signInOn(server, page, browser);

    expect(submitted.status).toBe(200);
    expect(submitted.headers.get('location')).toBeNull();
  });

  it('refuses a sign-in as another user, with no code, and the ticket stays used', async () => {
    const { server, scope } = await localServer(true);
    const browser = new CookieJar();
    const ticket = ticketFor(scope, 'user-ada');
    const page = await (await authorizeWith(server, ticket, browser)).text();

    const refused = await signInOn(server, page, browser, 'bob-key');

    expect(refused.status).toBe(400);
    expect(refused.headers.get('location')).toBeNull();
    expect(await refused.text()).toContain(INCREMENTAL_OTHER_USER.slice(0, 40));
    const again = await (await authorizeWith(server, ticket, new CookieJar())).text();
    const pendingAuthId = /name="pending_auth_id" value="([^"]+)"/.exec(again)?.[1] ?? '';
    const pending = await localAuthOf(scope).authorizationStore.getPendingAuthorization(pendingAuthId);
    expect(pending?.isIncremental).toBe(false);
  });

  it('adds the app for the same user', async () => {
    const { server, scope } = await localServer(true);
    const browser = new CookieJar();
    const page = await (await authorizeWith(server, ticketFor(scope, 'user-ada'), browser)).text();

    const signedIn = await signInOn(server, page, browser, 'ada-key');

    expect(signedIn.status).toBe(302);
    const code = redirectParams(signedIn).get('code') ?? '';
    const tokens = await exchangeCode(server.handler, { code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI }, HOST);
    expect(tokens.status).toBe(200);
    const claims = decodeJwtPayload(String(tokens.body['access_token']));
    expect(claims['sub']).toBe('user-ada');
    expect(new Set(claims['authorized_apps'] as string[])).toEqual(new Set(['notes', 'tasks']));
  });

  it('refuses a ticket for a user a provider named, which the sign-in page cannot sign in', async () => {
    const { server, scope } = await localServer(true);
    const ticket = signIncrementalAuthTicket(
      { sub: 'user-ada', subjectIssuer: 'https://github.example.com', appId: 'tasks' },
      localAuthOf(scope).signingSecret ?? '',
    );

    const refused = await authorizeWith(server, ticket, new CookieJar());

    expect(refused.status).toBe(400);
    expect(await refused.text()).not.toContain('pending_auth_id');
  });

  it('without the option, still shows the page that adds the app without a sign-in', async () => {
    const { server, scope } = await localServer(false);

    const page = await (await authorizeWith(server, ticketFor(scope, 'user-ada'), new CookieJar())).text();

    expect(page).toContain('Authorization Required');
    expect(page).not.toContain('name="apiKey"');
  });
});

describe('incrementalAuth.requireSignIn in remote mode', () => {
  async function remoteServer() {
    const started = await serverWith({
      mode: 'remote',
      provider: IDP,
      clientId: 'desk-upstream',
      clientSecret: 'upstream-secret',
      providerConfig: { id: 'idp', jwks: { keys: [] }, discoveryEnabled: false },
      incrementalAuth: { enabled: true, requireSignIn: true },
    });
    const registration = await started.server.handler(
      new Request(`http://${HOST}/oauth/register`, {
        method: 'POST',
        headers: { host: HOST, 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none' }),
      }),
    );
    const clientId = String(((await registration.json()) as Record<string, unknown>)['client_id']);
    return { ...started, clientId };
  }

  /** Open the link, then come back from the provider as `providerUser`; returns the server's answer. */
  async function signInAtProvider(server: TestFetchServer, ticket: string, clientId: string, browser: CookieJar) {
    const authorize = await authorizeWith(server, ticket, browser, clientId);
    expect(authorize.status).toBe(302);
    const toProvider = new URL(authorize.headers.get('location') ?? '');
    expect(toProvider.origin).toBe(IDP);
    const callback = new URL(toProvider.searchParams.get('redirect_uri') ?? '');
    const query = new URLSearchParams({ code: 'provider-code', state: toProvider.searchParams.get('state') ?? '' });
    return httpGet(server.handler, `${callback.pathname}?${query}`, HOST, {}, browser);
  }

  it('sends the browser to the identity provider for a ticket', async () => {
    const { server, scope, clientId } = await remoteServer();

    const authorize = await authorizeWith(server, ticketFor(scope, 'provider|ada'), new CookieJar(), clientId);

    expect(authorize.status).toBe(302);
    expect(new URL(authorize.headers.get('location') ?? '').origin).toBe(IDP);
  });

  it('refuses a sign-in at the provider as another user, with no code', async () => {
    const { server, scope, clientId } = await remoteServer();
    providerUser = { sub: 'provider|bob', email: 'bob@example.com' };

    const refused = await signInAtProvider(server, ticketFor(scope, 'provider|ada'), clientId, new CookieJar());

    expect(refused.status).toBe(400);
    expect(refused.headers.get('location')).toBeNull();
    expect(await refused.text()).toContain(INCREMENTAL_OTHER_USER.slice(0, 40));
  });

  it('adds the app for the same user', async () => {
    const { server, scope, clientId } = await remoteServer();
    providerUser = { sub: 'provider|ada', email: 'ada@example.com' };
    const browser = new CookieJar();

    let answer = await signInAtProvider(server, ticketFor(scope, 'provider|ada'), clientId, browser);
    if (answer.status === 200) answer = await approveClient(scope, answer, HOST, browser);

    expect(answer.status).toBe(302);
    const code = redirectParams(answer).get('code') ?? '';
    const tokens = await exchangeCode(server.handler, { code, clientId, redirectUri: REDIRECT_URI }, HOST);
    expect(tokens.status).toBe(200);
    const claims = decodeJwtPayload(String(tokens.body['access_token']));
    expect(claims['sub']).toBe('provider|ada');
    expect(new Set(claims['authorized_apps'] as string[])).toEqual(new Set(['notes', 'tasks']));
  });
});
