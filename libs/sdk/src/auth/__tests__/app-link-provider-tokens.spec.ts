/**
 * An "authorize this app" link and the provider tokens of `this.orchestration`. In remote mode the link signs the user
 * in at the provider, whatever `incrementalAuth.requireSignIn` says and whichever browser opens it, so the token it
 * leads to has a provider token of its own and the grant it was made from keeps its own. In local mode the link goes to
 * no provider.
 */
import 'reflect-metadata';

import { InMemoryOrchestratedTokenStore } from '@frontmcp/auth';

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
import { type LocalPrimaryAuth } from '../instances/instance.local-primary-auth';

jest.setTimeout(30_000);

const HOST = 'desk.example.com';
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';
const LOCAL_CLIENT_ID = 'desk-client';
const IDP = 'https://idp.example.com';
const CODE_HOST = 'https://code.example.com';
const TRACKER = 'https://tracker.example.com';
const PROVIDER_IDS: Record<string, string> = { [IDP]: 'idp', [CODE_HOST]: 'code', [TRACKER]: 'tracker' };

@Tool({ name: 'provider_tokens', inputSchema: {} })
class ProviderTokensTool extends ToolContext {
  async execute() {
    const tokens: Record<string, string | null> = {};
    for (const providerId of Object.values(PROVIDER_IDS)) {
      tokens[providerId] = await this.orchestration.tryGetToken(providerId);
    }
    return tokens;
  }
}

@Tool({ name: 'list_tasks', inputSchema: {} })
class ListTasksTool extends ToolContext {
  async execute() {
    return { tasks: [] };
  }
}

@App({ id: 'notes', name: 'Notes', tools: [ProviderTokensTool] })
class NotesApp {}

@App({ id: 'tasks', name: 'Tasks', tools: [ListTasksTool] })
class TasksApp {}

interface Tokens {
  access: string;
  refresh: string;
}

let issuedByProviders: number;
const servers: TestFetchServer[] = [];
const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const providerId = PROVIDER_IDS[url.origin];
    if (!providerId) return realFetch(input, init);
    if (url.pathname === '/userinfo') return Response.json({ sub: 'provider|ada', email: 'ada@example.com' });
    if (url.pathname !== '/token') return new Response('not found', { status: 404 });
    issuedByProviders += 1;
    return Response.json({
      access_token: `${providerId}-access-${issuedByProviders}`,
      refresh_token: `${providerId}-refresh-${issuedByProviders}`,
      token_type: 'Bearer',
      expires_in: 3600,
    });
  }) as typeof fetch;
});

beforeEach(() => {
  issuedByProviders = 0;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await disposeServers(servers);
});

async function serverWith(auth: Record<string, unknown>): Promise<TestFetchServer> {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [NotesApp, TasksApp],
    auth: auth as NonNullable<FrontMcpConfigInput['auth']>,
  });
  servers.push(server);
  return server;
}

async function remoteServer(incrementalAuth: Record<string, unknown>, more: Record<string, unknown> = {}) {
  const server = await serverWith({
    mode: 'remote',
    provider: IDP,
    clientId: 'desk-upstream',
    providerConfig: { id: 'idp', discoveryEnabled: false },
    incrementalAuth: { enabled: true, ...incrementalAuth },
    ...more,
  });
  const registration = await server.handler(
    new Request(`http://${HOST}/oauth/register`, {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none' }),
    }),
  );
  const clientId = String(((await registration.json()) as Record<string, unknown>)['client_id']);
  return { server, clientId };
}

/** Open the authorization page in `browser`, with `more` (the apps to grant, or a link's ticket). */
function openAuthorize(server: TestFetchServer, clientId: string, browser: CookieJar, more: Record<string, string>) {
  const request = { client_id: clientId, redirect_uri: REDIRECT_URI, scope: 'openid', state: 'client-state', ...more };
  return httpGet(server.handler, authorizePath(request), HOST, {}, browser);
}

/** Come back from the provider `toProvider` leads to, with the `answer` it gives. */
function returnFromProvider(
  server: TestFetchServer,
  toProvider: Response,
  browser: CookieJar,
  answer: Record<string, string> = { code: 'provider-code' },
) {
  const location = new URL(toProvider.headers.get('location') ?? '');
  expect(PROVIDER_IDS).toHaveProperty([location.origin]);
  const callback = new URL(location.searchParams.get('redirect_uri') ?? '');
  const query = new URLSearchParams({ ...answer, state: location.searchParams.get('state') ?? '' });
  return httpGet(server.handler, `${callback.pathname}?${query}`, HOST, {}, browser);
}

async function tokensFor(server: TestFetchServer, clientId: string, redirect: Response): Promise<Tokens> {
  const code = redirectParams(redirect).get('code') ?? '';
  const { body } = await exchangeCode(server.handler, { code, clientId, redirectUri: REDIRECT_URI }, HOST);
  return { access: String(body['access_token']), refresh: String(body['refresh_token']) };
}

/** Sign in at the remote provider, for `more`; the user approves the client where the server asks for it. */
async function signInAtProvider(
  server: TestFetchServer,
  clientId: string,
  browser: CookieJar,
  more: Record<string, string>,
): Promise<Tokens> {
  const toProvider = await openAuthorize(server, clientId, browser, more);
  let answer = await returnFromProvider(server, toProvider, browser);
  const scope = server.instance.getScopes()[0] as Scope;
  if (answer.status === 200) answer = await approveClient(scope, answer, HOST, browser);
  return tokensFor(server, clientId, answer);
}

/** The parameters of the link a call to Tasks answers with, for a token that doesn't cover it. */
async function linkFor(server: TestFetchServer, access: string): Promise<URLSearchParams> {
  const headers = { host: HOST, authorization: `Bearer ${access}` };
  const call = { name: 'list_tasks', arguments: {} };
  const { message } = await rpc20260728(server.handler, 'tools/call', call, { headers });
  const { _meta } = message.result as { _meta: Record<string, unknown> };
  return new URL(String(_meta['authUrl']), `http://${HOST}`).searchParams;
}

async function ticketFor(server: TestFetchServer, access: string): Promise<string> {
  const ticket = (await linkFor(server, access)).get('ticket');
  if (!ticket) throw new Error('the call was answered without a link');
  return ticket;
}

async function providerTokens(server: TestFetchServer, access: string): Promise<Record<string, unknown>> {
  const call = await callToolWithToken(server.handler, 'provider_tokens', access, HOST);
  expect(call.status).toBe(200);
  return call.result as Record<string, unknown>;
}

async function refresh(server: TestFetchServer, clientId: string, refreshToken: string): Promise<Tokens> {
  const form = { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId };
  const response = await postForm(server.handler, '/oauth/token', form, HOST);
  const body = (await response.json()) as Record<string, unknown>;
  return { access: String(body['access_token']), refresh: String(body['refresh_token']) };
}

const appsOf = (access: string) => [...(decodeJwtPayload(access)['authorized_apps'] as string[])].sort();

describe('an "authorize this app" link in remote mode', () => {
  it.each([
    ['the browser that signed the user in', 'same', {}],
    ['another browser', 'other', {}],
    ['the browser that signed the user in, with requireSignIn: false', 'same', { requireSignIn: false }],
    ['another browser, with requireSignIn: false', 'other', { requireSignIn: false }],
  ])('signs the user in at the provider in %s', async (_case, opensIn, incrementalAuth) => {
    const { server, clientId } = await remoteServer(incrementalAuth);
    const browser = new CookieJar();
    const first = await signInAtProvider(server, clientId, browser, { apps: 'notes' });
    expect(await providerTokens(server, first.access)).toMatchObject({ idp: 'idp-access-1' });

    const ticket = await ticketFor(server, first.access);
    const linkBrowser = opensIn === 'same' ? browser : new CookieJar();
    const added = await signInAtProvider(server, clientId, linkBrowser, { ticket });

    expect(appsOf(added.access)).toEqual(['notes', 'tasks']);
    expect(await providerTokens(server, added.access)).toMatchObject({ idp: 'idp-access-2' });
    expect(await providerTokens(server, first.access)).toMatchObject({ idp: 'idp-access-1' });
  });

  it('leads to a grant that keeps its provider token when the client refreshes', async () => {
    const { server, clientId } = await remoteServer({});
    const browser = new CookieJar();
    const first = await signInAtProvider(server, clientId, browser, { apps: 'notes' });
    const ticket = await ticketFor(server, first.access);
    const added = await signInAtProvider(server, clientId, browser, { ticket });

    const once = await refresh(server, clientId, added.refresh);
    const twice = await refresh(server, clientId, once.refresh);

    expect(appsOf(twice.access)).toEqual(['notes', 'tasks']);
    expect(await providerTokens(server, twice.access)).toMatchObject({ idp: 'idp-access-2' });
  });

  it('gives no code when the user cancels at the provider, and leaves the first grant as it was', async () => {
    const { server, clientId } = await remoteServer({});
    const browser = new CookieJar();
    const first = await signInAtProvider(server, clientId, browser, { apps: 'notes' });
    const ticket = await ticketFor(server, first.access);

    const toProvider = await openAuthorize(server, clientId, browser, { ticket });
    const cancelled = await returnFromProvider(server, toProvider, browser, { error: 'access_denied' });

    expect(cancelled.status).toBe(400);
    expect(cancelled.headers.get('location')).toBeNull();
    expect(await providerTokens(server, first.access)).toMatchObject({ idp: 'idp-access-1' });
    const refreshed = await refresh(server, clientId, first.refresh);
    expect(appsOf(refreshed.access)).toEqual(['notes']);
    expect(await providerTokens(server, refreshed.access)).toMatchObject({ idp: 'idp-access-1' });
  });

  it.each([{}, { requireSignIn: false }])(
    'is an ordinary sign-in at the provider for an anonymous caller, with %j',
    async (incrementalAuth) => {
      const { server, clientId } = await remoteServer(incrementalAuth, { allowDefaultPublic: true });
      const form = { grant_type: 'anonymous', client_id: clientId };
      const issued = await postForm(server.handler, '/oauth/token', form, HOST);
      const anonymous = String(((await issued.json()) as Record<string, unknown>)['access_token']);

      const link = await linkFor(server, anonymous);
      const signedIn = await signInAtProvider(server, clientId, new CookieJar(), Object.fromEntries(link));

      expect(link.has('ticket')).toBe(false);
      expect(decodeJwtPayload(signedIn.access)).toMatchObject({ sub: 'provider|ada' });
      expect(appsOf(signedIn.access)).toContain('tasks');
      expect(await providerTokens(server, signedIn.access)).toMatchObject({ idp: 'idp-access-1' });
    },
  );
});

describe('an "authorize this app" link in local mode with two providers', () => {
  const provider = (origin: string) => ({
    id: PROVIDER_IDS[origin],
    authorizeUrl: `${origin}/authorize`,
    tokenUrl: `${origin}/token`,
    userInfoEndpoint: `${origin}/userinfo`,
    clientId: 'desk-upstream',
  });

  const linked = { code: 'code-access-1', tracker: 'tracker-access-2' };

  /** Sign in for Notes with both providers, and add Tasks through its link. */
  async function signInAndAddApp(beforeAdding: (server: TestFetchServer) => void = () => undefined) {
    const server = await serverWith({
      mode: 'local',
      dcr: { clients: [{ clientId: LOCAL_CLIENT_ID, redirectUris: [REDIRECT_URI] }] },
      providers: [provider(CODE_HOST), provider(TRACKER)],
      incrementalAuth: { enabled: true },
      login: { fields: { apiKey: { type: 'password', label: 'API Key', required: true } } },
      authenticate: async () => ({ ok: true, sub: 'user-ada' }),
    });
    const browser = new CookieJar();
    const submit = async (page: Response, fields: Record<string, string | string[]>) => {
      const pendingAuthId = inputValue(await page.text(), 'pending_auth_id') ?? '';
      const form = { pending_auth_id: pendingAuthId, ...fields };
      return postForm(server.handler, '/oauth/callback', form, HOST, { origin: `http://${HOST}` }, browser);
    };
    const picker = await openAuthorize(server, LOCAL_CLIENT_ID, browser, { apps: 'notes' });
    const toFirst = await submit(picker, { federated: 'true', providers: ['code', 'tracker'], apiKey: 'ada-key' });
    const toSecond = await returnFromProvider(server, toFirst, browser);
    const signedIn = await returnFromProvider(server, toSecond, browser);
    const first = await tokensFor(server, LOCAL_CLIENT_ID, signedIn);
    expect(await providerTokens(server, first.access)).toMatchObject(linked);

    const ticket = await ticketFor(server, first.access);
    const page = await openAuthorize(server, LOCAL_CLIENT_ID, browser, { ticket });
    beforeAdding(server);
    const added = await tokensFor(server, LOCAL_CLIENT_ID, await submit(page, {}));
    expect(appsOf(added.access)).toEqual(['notes', 'tasks']);
    return { server, first, added };
  }

  afterEach(() => jest.restoreAllMocks());

  it('adds the app in the browser that signed the user in without going to a provider', async () => {
    const { server, first, added } = await signInAndAddApp();

    expect(issuedByProviders).toBe(2);
    expect(await providerTokens(server, added.access)).toMatchObject(linked);
    expect(await providerTokens(server, first.access)).toMatchObject(linked);
  });

  it('gives the grant its provider tokens at the next refresh when they could not be copied', async () => {
    const { server, added } = await signInAndAddApp(() => {
      jest
        .spyOn(InMemoryOrchestratedTokenStore.prototype, 'copyTokens')
        .mockRejectedValueOnce(new Error('store unavailable'));
    });
    expect(await providerTokens(server, added.access)).toMatchObject({ code: null, tracker: null });

    const refreshed = await refresh(server, LOCAL_CLIENT_ID, added.refresh);

    expect(issuedByProviders).toBe(2);
    expect(await providerTokens(server, refreshed.access)).toMatchObject(linked);
  });

  it.each([
    ['once', 1],
    ['again at the next refresh', 2],
  ])('leaves the first grant its provider tokens when the copy failed %s', async (_case, failures) => {
    const { server, first, added } = await signInAndAddApp(() => {
      const copyTokens = jest.spyOn(InMemoryOrchestratedTokenStore.prototype, 'copyTokens');
      for (let i = 0; i < failures; i++) copyTokens.mockRejectedValueOnce(new Error('store unavailable'));
    });

    let expanded = added;
    for (let i = 0; i < failures; i++) expanded = await refresh(server, LOCAL_CLIENT_ID, expanded.refresh);

    expect(await providerTokens(server, expanded.access)).toMatchObject(linked);
    expect(await providerTokens(server, first.access)).toMatchObject(linked);
    const refreshed = await refresh(server, LOCAL_CLIENT_ID, first.refresh);
    expect(await providerTokens(server, refreshed.access)).toMatchObject(linked);

    // With tokens of its own, the added grant's refresh takes them along again
    const last = await refresh(server, LOCAL_CLIENT_ID, expanded.refresh);
    expect(await providerTokens(server, last.access)).toMatchObject(linked);
    expect(await providerTokens(server, expanded.access)).toMatchObject({ code: null, tracker: null });
    expect(await providerTokens(server, refreshed.access)).toMatchObject(linked);
  });

  it('moves the provider tokens to the added grant at its refresh in a store that cannot copy', async () => {
    const { server, first, added } = await signInAndAddApp((started) => {
      const auth = (started.instance.getScopes()[0] as Scope).auth as LocalPrimaryAuth;
      Object.assign(auth.orchestratedTokenStore, { copyTokens: undefined });
    });
    expect(await providerTokens(server, added.access)).toMatchObject({ code: null, tracker: null });

    const once = await refresh(server, LOCAL_CLIENT_ID, added.refresh);
    const twice = await refresh(server, LOCAL_CLIENT_ID, once.refresh);

    expect(await providerTokens(server, twice.access)).toMatchObject(linked);
    expect(await providerTokens(server, first.access)).toMatchObject({ code: null, tracker: null });
  });
});
