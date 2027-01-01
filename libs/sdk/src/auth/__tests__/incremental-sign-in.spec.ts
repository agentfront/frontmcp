/**
 * `incrementalAuth.requireSignIn` (true by default): opening an "authorize this app" link asks for a sign-in, as an
 * ordinary sign-in does (the sign-in page in local mode, the identity provider in remote mode), and the app is added
 * only when the user who signed in is the user the link was made for. In local mode, the browser that signed that user
 * in here adds the app without signing in again.
 */
import 'reflect-metadata';

import {
  credentialUserOwner,
  GRANT_MAX_AGE_MS,
  sealPendingLogin,
  signIncrementalAuthTicket,
  type GrantTimes,
} from '@frontmcp/auth';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  approveClient,
  authorizePath,
  callToolWithToken,
  CookieJar,
  decodeJwtPayload,
  disposeServers,
  exchangeCode,
  httpGet,
  inputValue,
  postForm,
  redirectParams,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { type Scope } from '../../scope/scope.instance';
import { incrementalTicketAudience } from '../authorized-apps.utils';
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

function localServer(requireSignIn: boolean | undefined, overrides: Record<string, unknown> = {}) {
  return serverWith({
    mode: 'local',
    dcr: {
      clients: [
        { clientId: CLIENT_ID, redirectUris: [REDIRECT_URI] },
        { clientId: OTHER_CLIENT_ID, redirectUris: [REDIRECT_URI] },
      ],
    },
    incrementalAuth: { enabled: true, ...(requireSignIn !== undefined && { requireSignIn }) },
    login: { fields: { apiKey: { type: 'password', label: 'API Key', required: true } } },
    authenticate: async (input: { fields: Record<string, string> }) => {
      const sub = KEYS[input.fields['apiKey'] ?? ''];
      return sub ? { ok: true, sub } : { ok: false, message: 'Invalid API key', retryField: 'apiKey' };
    },
    ...overrides,
  });
}

function localAuthOf(scope: Scope): LocalPrimaryAuth {
  return scope.auth as unknown as LocalPrimaryAuth;
}

/** An "authorize this app" link's ticket: add Tasks to the grant of `sub`, which holds Notes. */
function ticketFor(scope: Scope, sub: string, clientId?: string, grantTimes?: GrantTimes): string {
  const auth = localAuthOf(scope);
  const owner = credentialUserOwner({ sub, principalIssuer: auth.userStoreIssuer });
  return signIncrementalAuthTicket(
    {
      sub,
      owner,
      appId: 'tasks',
      priorAppIds: ['notes'],
      subjectOrigin: 'server',
      audience: incrementalTicketAudience(scope),
      ...(clientId && { clientId }),
      ...(grantTimes && { grantTimes }),
    },
    auth.signingSecret ?? '',
  );
}

/** An access token of `user-ada` for Notes; without `grantTimes`, as a version that named no start of a grant issued it. */
function accessTokenOf(scope: Scope, grantTimes?: GrantTimes): Promise<string> {
  const user = { sub: 'user-ada', subjectOrigin: 'server' as const };
  const origin = `http://${HOST}`;
  const apps = { authorizedAppIds: ['notes'] };
  return localAuthOf(scope).signAccessToken(user, ['openid'], origin, apps, origin, undefined, CLIENT_ID, grantTimes);
}

/** The parameters of the link a call to Tasks answers with, for a token that does not cover it. */
async function appLinkOf(server: TestFetchServer, token: string): Promise<URLSearchParams> {
  const headers = { host: HOST, authorization: `Bearer ${token}` };
  const call = { name: 'list_tasks', arguments: {} };
  const { message } = await rpc20260728(server.handler, 'tools/call', call, { headers });
  const { _meta } = message.result as { _meta: Record<string, unknown> };
  return new URL(String(_meta['authUrl']), `http://${HOST}`).searchParams;
}

/** Open such a link as its client does and answer the page, with a sign-in or without one: the token it leads to. */
async function tokenFromLink(server: TestFetchServer, link: URLSearchParams, apiKey?: string): Promise<string> {
  const browser = new CookieJar();
  const client = { client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, scope: 'openid', state: 'st' };
  const path = authorizePath({ ...Object.fromEntries(link), ...client });
  const page = await (await httpGet(server.handler, path, HOST, {}, browser)).text();
  const code = redirectParams(await signInOn(server, page, browser, apiKey)).get('code') ?? '';
  const request = { code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI };
  return String((await exchangeCode(server.handler, request, HOST)).body['access_token']);
}

/** The token a server that admits anonymous callers gives one. */
async function anonymousToken(server: TestFetchServer): Promise<string> {
  const form = { grant_type: 'anonymous', client_id: CLIENT_ID };
  const response = await postForm(server.handler, '/oauth/token', form, HOST);
  return String(((await response.json()) as Record<string, unknown>)['access_token']);
}

/** Sign `apiKey`'s user in with an ordinary authorization in `browser`, which keeps the signed-in-browser cookie. */
async function signInBrowser(server: TestFetchServer, browser: CookieJar, apiKey: string): Promise<void> {
  const page = await httpGet(
    server.handler,
    authorizePath({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, scope: 'openid', state: 'st' }),
    HOST,
    {},
    browser,
  );
  const signedIn = await signInOn(server, await page.text(), browser, apiKey);
  expect(signedIn.status).toBe(302);
  expect(browser.header(HOST, '/oauth/authorize')).toContain('frontmcp_browser=');
}

const setsBrowserCookie = (response: Response) =>
  response.headers.getSetCookie().some((cookie) => cookie.includes('frontmcp_browser='));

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
  return submitOn(server, page, browser, apiKey !== undefined ? { apiKey } : {});
}

/** Submit the form of `page` to the callback, with `fields` beside its pending authorization id. */
function submitOn(
  server: TestFetchServer,
  page: string,
  browser: CookieJar,
  fields: Record<string, string | string[]>,
) {
  const pendingAuthId = /name="pending_auth_id" value="([^"]+)"/.exec(page)?.[1] ?? '';
  return postForm(
    server.handler,
    '/oauth/callback',
    { pending_auth_id: pendingAuthId, ...fields },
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
    expect(await refused.text()).toContain('Start again from your client');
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
      {
        sub: 'user-ada',
        subjectIssuer: 'https://github.example.com',
        appId: 'tasks',
        audience: incrementalTicketAudience(scope),
      },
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

describe('incrementalAuth.requireSignIn by default', () => {
  it('shows the sign-in page for a ticket opened in a browser that has not signed its user in', async () => {
    const { server, scope } = await localServer(undefined);

    const page = await (await authorizeWith(server, ticketFor(scope, 'user-ada'), new CookieJar())).text();

    expect(page).toContain('name="apiKey"');
    expect(page).not.toContain('Authorization Required');
  });

  it('shows the sign-in page in a browser that signed another user in', async () => {
    const { server, scope } = await localServer(undefined);
    const browser = new CookieJar();
    await signInBrowser(server, browser, 'bob-key');

    const page = await (await authorizeWith(server, ticketFor(scope, 'user-ada'), browser)).text();

    expect(page).toContain('name="apiKey"');
  });

  it('adds the app without a sign-in in the browser that signed its user in, and sets no browser cookie', async () => {
    const { server, scope } = await localServer(undefined);
    const browser = new CookieJar();
    await signInBrowser(server, browser, 'ada-key');

    const page = await (await authorizeWith(server, ticketFor(scope, 'user-ada', CLIENT_ID), browser)).text();
    expect(page).toContain('Authorization Required');
    expect(page).not.toContain('name="apiKey"');
    const authorized = await submitOn(server, page, browser, {});

    expect(authorized.status).toBe(302);
    expect(setsBrowserCookie(authorized)).toBe(false);
    const code = redirectParams(authorized).get('code') ?? '';
    const tokens = await exchangeCode(server.handler, { code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI }, HOST);
    const claims = decodeJwtPayload(String(tokens.body['access_token']));
    expect(claims['sub']).toBe('user-ada');
    expect(claims['client_id']).toBe(CLIENT_ID);
    expect(new Set(claims['authorized_apps'] as string[])).toEqual(new Set(['notes', 'tasks']));
  });

  it("keeps the time of the user's sign-in (auth_time) when it adds the app without a new one", async () => {
    const { server, scope } = await localServer(undefined);
    const browser = new CookieJar();
    await signInBrowser(server, browser, 'ada-key');
    const startedAt = 1000 * Math.floor(Date.now() / 1000 - 3600);
    const signedInAt = startedAt - 86_400_000;
    const authTimeWith = async (grantTimes?: GrantTimes) => {
      const ticket = ticketFor(scope, 'user-ada', CLIENT_ID, grantTimes);
      const page = await (await authorizeWith(server, ticket, browser)).text();
      const code = redirectParams(await submitOn(server, page, browser, {})).get('code') ?? '';
      const { body } = await exchangeCode(
        server.handler,
        { code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI },
        HOST,
      );
      return decodeJwtPayload(String(body['access_token']))['auth_time'];
    };

    expect(await authTimeWith({ startedAt, signedInAt })).toBe(signedInAt / 1000);
    expect(await authTimeWith({ startedAt })).toBeUndefined();
    expect(await authTimeWith()).toBeUndefined();
  });

  it('takes the code of an app added to a grant until the grant ends', async () => {
    const { server, scope } = await localServer(undefined);
    const browser = new CookieJar();
    await signInBrowser(server, browser, 'ada-key');
    const startedAt = Date.now() - GRANT_MAX_AGE_MS + 20_000;
    const errorOfCodeAt = async (now: number) => {
      const ticket = ticketFor(scope, 'user-ada', CLIENT_ID, { startedAt });
      const page = await (await authorizeWith(server, ticket, browser)).text();
      const code = redirectParams(await submitOn(server, page, browser, {})).get('code') ?? '';
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      const { body } = await exchangeCode(
        server.handler,
        { code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI },
        HOST,
      ).finally(() => clock.mockRestore());
      return body['error'];
    };

    expect(await errorOfCodeAt(startedAt + GRANT_MAX_AGE_MS - 1_000)).toBeUndefined();
    expect(await errorOfCodeAt(startedAt + GRANT_MAX_AGE_MS + 1_000)).toBe('invalid_grant');
  });

  it('takes the time of the sign-in a ticket asks for', async () => {
    const { server, scope } = await localServer(true);
    const browser = new CookieJar();
    const before = Math.floor(Date.now() / 1000);

    const earlier = Date.now() - 3_600_000;
    const ticket = ticketFor(scope, 'user-ada', CLIENT_ID, { startedAt: earlier, signedInAt: earlier });
    const page = await (await authorizeWith(server, ticket, browser)).text();
    const code = redirectParams(await signInOn(server, page, browser, 'ada-key')).get('code') ?? '';
    const tokens = await exchangeCode(server.handler, { code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI }, HOST);

    expect(decodeJwtPayload(String(tokens.body['access_token']))['auth_time']).toBeGreaterThanOrEqual(before);
  });

  it('adds the app without a second sign-in in the browser that signed its user in, with connect.requireSignedInBrowser: false', async () => {
    const { server, scope } = await localServer(undefined, { connect: { requireSignedInBrowser: false } });
    const browser = new CookieJar();
    await signInBrowser(server, browser, 'ada-key');

    const page = await (await authorizeWith(server, ticketFor(scope, 'user-ada', CLIENT_ID), browser)).text();
    expect(page).toContain('Authorization Required');
    expect(page).not.toContain('name="apiKey"');
    const authorized = await submitOn(server, page, browser, {});

    expect(authorized.status).toBe(302);
    expect(setsBrowserCookie(authorized)).toBe(false);
    const code = redirectParams(authorized).get('code') ?? '';
    const tokens = await exchangeCode(server.handler, { code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI }, HOST);
    const claims = decodeJwtPayload(String(tokens.body['access_token']));
    expect(claims['sub']).toBe('user-ada');
    expect(new Set(claims['authorized_apps'] as string[])).toEqual(new Set(['notes', 'tasks']));
  });

  it('asks a browser signed in as another user to sign in, with connect.requireSignedInBrowser: false', async () => {
    const { server, scope } = await localServer(undefined, { connect: { requireSignedInBrowser: false } });
    const browser = new CookieJar();
    await signInBrowser(server, browser, 'bob-key');

    const page = await (await authorizeWith(server, ticketFor(scope, 'user-ada', CLIENT_ID), browser)).text();

    expect(page).toContain('name="apiKey"');
  });

  it('sets no browser cookie from the sign-in a ticket asks for', async () => {
    const { server, scope } = await localServer(undefined);
    const browser = new CookieJar();
    const page = await (await authorizeWith(server, ticketFor(scope, 'user-ada'), browser)).text();

    const signedIn = await signInOn(server, page, browser, 'ada-key');

    expect(signedIn.status).toBe(302);
    expect(setsBrowserCookie(signedIn)).toBe(false);
  });

  it('refuses a ticket made for another client, even in the browser that signed its user in', async () => {
    const { server, scope } = await localServer(undefined);
    const browser = new CookieJar();
    await signInBrowser(server, browser, 'ada-key');

    const refused = await authorizeWith(server, ticketFor(scope, 'user-ada', CLIENT_ID), browser, OTHER_CLIENT_ID);

    expect(refused.status).toBe(400);
    const html = await refused.text();
    expect(html).toContain('This link was made for another app');
    expect(html).not.toContain('pending_auth_id');
  });

  it.each([
    ['the built-in page', {}],
    ['the built-in page in place of an auth.ui page that cannot be built', { ui: { incremental: '/missing.tsx' } }],
  ])('with requireSignIn: false, adds the app without a sign-in in any browser: %s', async (_page, overrides) => {
    const { server, scope } = await localServer(false, overrides);

    const browser = new CookieJar();
    const page = await (await authorizeWith(server, ticketFor(scope, 'user-ada'), browser)).text();
    expect(page).toContain('Authorization Required');

    const code = redirectParams(await signInOn(server, page, browser)).get('code') ?? '';
    const { body } = await exchangeCode(server.handler, { code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI }, HOST);
    const claims = decodeJwtPayload(String(body['access_token']));
    expect(claims).toMatchObject({ sub: 'user-ada', frontmcp_grant_start: expect.any(Number) });
  });

  it.each([true, false])(
    'with requireSignIn: %s, the link for a token an earlier version issued asks for an ordinary sign-in',
    async (requireSignIn) => {
      const { server, scope } = await localServer(requireSignIn);
      const earlier = await appLinkOf(server, await accessTokenOf(scope));
      const current = await appLinkOf(server, await accessTokenOf(scope, { startedAt: Date.now() }));
      expect([earlier.has('ticket'), current.has('ticket')]).toEqual([false, true]);

      const token = await tokenFromLink(server, earlier, 'ada-key');

      expect(decodeJwtPayload(token)).toMatchObject({ sub: 'user-ada', authorized_apps: ['notes', 'tasks'] });
      expect((await callToolWithToken(server.handler, 'list_tasks', token, HOST)).result).toEqual({ tasks: [] });
    },
  );

  it('asks an anonymous caller for an ordinary sign-in at the link', async () => {
    const { server } = await localServer(true, { allowDefaultPublic: true });

    const token = await tokenFromLink(server, await appLinkOf(server, await anonymousToken(server)), 'ada-key');

    expect(decodeJwtPayload(token)).toMatchObject({ sub: 'user-ada', authorized_apps: ['notes', 'tasks'] });
  });

  it('with requireSignIn: false, adds the app for an anonymous caller without a sign-in', async () => {
    const { server } = await localServer(false, { allowDefaultPublic: true });
    const caller = await anonymousToken(server);

    const token = await tokenFromLink(server, await appLinkOf(server, caller));

    expect(decodeJwtPayload(token)).toMatchObject({ sub: decodeJwtPayload(caller)['sub'], authorized_apps: ['tasks'] });
  });
});

describe('incrementalAuth.requireSignIn and the sign-in it runs', () => {
  /** The `code` a callback answer carries to the client, or undefined when it carries none. */
  function codeOf(answer: Response): string | undefined {
    return new URL(answer.headers.get('location') ?? 'http://none').searchParams.get('code') ?? undefined;
  }

  it('does not complete a record that carries a ticket profile from before the option was on', async () => {
    const { server, scope } = await localServer(true);
    const browser = new CookieJar();
    const page = await (await authorizeWith(server, ticketFor(scope, 'user-ada'), browser)).text();
    const auth = localAuthOf(scope);
    const pendingAuthId = /name="pending_auth_id" value="([^"]+)"/.exec(page)?.[1] ?? '';
    const pending = await auth.authorizationStore.getPendingAuthorization(pendingAuthId);
    if (!pending) throw new Error('expected a pending authorization');
    pending.verifiedLogin = sealPendingLogin(auth.secret, pending.id, { sub: 'user-ada', email: 'ada@example.com' });
    await auth.authorizationStore.storePendingAuthorization(pending);

    const withoutSignIn = await signInOn(server, page, browser);
    expect(withoutSignIn.status).toBe(200);
    expect(codeOf(withoutSignIn)).toBeUndefined();

    const signedIn = await signInOn(server, page, browser, 'ada-key');
    expect(codeOf(signedIn)).toEqual(expect.any(String));
  });

  it('completes the consent screen from the sign-in made before it', async () => {
    const { server, scope } = await localServer(true, { consent: { enabled: true, rememberConsent: false } });
    const browser = new CookieJar();
    const page = await (await authorizeWith(server, ticketFor(scope, 'user-ada'), browser)).text();

    const consent = await (await signInOn(server, page, browser, 'ada-key')).text();
    const tools = [...consent.matchAll(/name="tools" value="([^"]+)"/g)].map((match) => match[1]);
    expect(tools.length).toBeGreaterThan(0);
    const submitted = await submitOn(server, consent, browser, {
      csrf: inputValue(consent, 'csrf') ?? '',
      consent_submitted: '1',
      tools,
    });

    expect(codeOf(submitted)).toEqual(expect.any(String));
  });

  it('names the fix when authenticate() returns no sub and every sign-in gets a new subject', async () => {
    const { server, scope } = await localServer(true, {
      authenticate: async (input: { fields: Record<string, string> }) =>
        KEYS[input.fields['apiKey'] ?? ''] ? { ok: true } : { ok: false, message: 'Invalid API key' },
    });
    const browser = new CookieJar();
    const page = await (await authorizeWith(server, ticketFor(scope, 'user-ada'), browser)).text();

    const refused = await signInOn(server, page, browser, 'ada-key');

    expect(refused.status).toBe(500);
    expect(codeOf(refused)).toBeUndefined();
    const html = await refused.text();
    expect(html).toContain('authenticate() must return sub');
    expect(html).not.toContain('another account');
  });

  it('adds the app when login.subject is per-account, without a sub from authenticate()', async () => {
    const { server, scope } = await localServer(true, {
      login: {
        fields: { apiKey: { type: 'password', label: 'API Key', required: true } },
        subject: { strategy: 'per-account', fromField: 'apiKey' },
      },
      authenticate: async (input: { fields: Record<string, string> }) =>
        KEYS[input.fields['apiKey'] ?? ''] ? { ok: true } : { ok: false, message: 'Invalid API key' },
    });
    const browser = new CookieJar();
    const opened = await httpGet(
      server.handler,
      authorizePath({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, scope: 'openid', state: 'st', apps: 'notes' }),
      HOST,
      {},
      browser,
    );
    const signedIn = await signInOn(server, await opened.text(), browser, 'ada-key');
    const tokens = await exchangeCode(
      server.handler,
      { code: codeOf(signedIn) ?? '', clientId: CLIENT_ID, redirectUri: REDIRECT_URI },
      HOST,
    );
    const sub = String(decodeJwtPayload(String(tokens.body['access_token']))['sub']);

    const linkBrowser = new CookieJar();
    const page = await (await authorizeWith(server, ticketFor(scope, sub), linkBrowser)).text();
    const added = await signInOn(server, page, linkBrowser, 'ada-key');

    expect(codeOf(added)).toEqual(expect.any(String));
  });

  it('keeps one subject per email on the built-in email form, so the same email adds the app', async () => {
    const { server, scope } = await localServer(true, { login: undefined, authenticate: undefined });
    const browser = new CookieJar();
    const opened = await httpGet(
      server.handler,
      authorizePath({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, scope: 'openid', state: 'st', apps: 'notes' }),
      HOST,
      {},
      browser,
    );
    const signedIn = await submitOn(server, await opened.text(), browser, { email: 'ada@example.com' });
    const tokens = await exchangeCode(
      server.handler,
      { code: codeOf(signedIn) ?? '', clientId: CLIENT_ID, redirectUri: REDIRECT_URI },
      HOST,
    );
    const sub = String(decodeJwtPayload(String(tokens.body['access_token']))['sub']);

    const linkBrowser = new CookieJar();
    const page = await (await authorizeWith(server, ticketFor(scope, sub), linkBrowser)).text();
    const added = await submitOn(server, page, linkBrowser, { email: 'ada@example.com' });

    expect(codeOf(added)).toEqual(expect.any(String));
  });
});

describe('incrementalAuth.requireSignIn in remote mode', () => {
  async function remoteServer(overrides: Record<string, unknown> = {}) {
    const started = await serverWith({
      mode: 'remote',
      provider: IDP,
      clientId: 'desk-upstream',
      clientSecret: 'upstream-secret',
      providerConfig: { id: 'idp', jwks: { keys: [] }, discoveryEnabled: false },
      incrementalAuth: { enabled: true, requireSignIn: true },
      ...overrides,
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

  it('goes to the provider in the browser that signed its user in too, with connect.requireSignedInBrowser: false', async () => {
    const { server, scope, clientId } = await remoteServer({ connect: { requireSignedInBrowser: false } });
    providerUser = { sub: 'provider|ada', email: 'ada@example.com' };
    const browser = new CookieJar();
    const toProvider = await httpGet(
      server.handler,
      authorizePath({ client_id: clientId, redirect_uri: REDIRECT_URI, scope: 'openid', state: 'st' }),
      HOST,
      {},
      browser,
    );
    const location = new URL(toProvider.headers.get('location') ?? '');
    const callback = new URL(location.searchParams.get('redirect_uri') ?? '');
    const query = new URLSearchParams({ code: 'provider-code', state: location.searchParams.get('state') ?? '' });
    let signedIn = await httpGet(server.handler, `${callback.pathname}?${query}`, HOST, {}, browser);
    if (signedIn.status === 200) signedIn = await approveClient(scope, signedIn, HOST, browser);
    expect(signedIn.status).toBe(302);

    const authorize = await authorizeWith(server, ticketFor(scope, 'provider|ada'), browser, clientId);

    expect(new URL(authorize.headers.get('location') ?? '').origin).toBe(IDP);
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
