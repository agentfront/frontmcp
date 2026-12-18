/**
 * Remote mode signs the user in at the identity provider under this server's own client id, and shows no page of its
 * own before it. Before an authorization code goes to a client the operator did not list (`cimd.trustedClientIds`),
 * the user approves that client on this server's approval page, which names it by where its code goes. The approval
 * is remembered per user and client while `consent.rememberConsent` holds (the default).
 */
import 'reflect-metadata';

import { CimdService, deriveAuthorizationId, type ClientMetadataDocument } from '@frontmcp/auth';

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

@Tool({ name: 'list_tickets', inputSchema: {} })
class ListTicketsTool extends ToolContext {
  async execute() {
    return { tickets: [] };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ListTicketsTool] })
class DeskApp {}

interface Client {
  clientId: string;
  redirectUri: string;
  name: string;
}

const HOST = 'desk.example.com';
const IDP = 'https://idp.example.com';
const ACME: Client = {
  clientId: 'https://client.acme.example/oauth/client.json',
  redirectUri: 'https://app.acme.example/cb',
  name: 'Acme Assistant',
};
const NOTES: Client = {
  clientId: 'https://notes.example.net/client.json',
  redirectUri: 'https://notes.example.net/cb',
  name: 'Notes',
};
const NOUR = { sub: 'provider|nour', email: 'nour@example.com', name: 'Nour' };
const SAM = { sub: 'provider|sam', email: 'sam@example.com', name: 'Sam' };

/** The user the identity provider signs in. */
let providerUser = NOUR;

const servers: TestFetchServer[] = [];
const realFetch = globalThis.fetch;

beforeAll(() => {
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

beforeEach(() => {
  providerUser = NOUR;
  jest.spyOn(CimdService.prototype, 'resolveClientMetadata').mockImplementation(async (clientId) => {
    const client = [ACME, NOTES].find((c) => c.clientId === clientId);
    if (!client) return { isCimdClient: false, fromCache: false };
    const metadata: ClientMetadataDocument = {
      client_id: client.clientId,
      client_name: client.name,
      redirect_uris: [client.redirectUri],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    };
    return { isCimdClient: true, metadata, fromCache: true };
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await disposeServers(servers);
});

async function remoteServer(auth: Record<string, unknown> = {}): Promise<TestFetchServer> {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    auth: {
      mode: 'remote',
      provider: IDP,
      clientId: 'desk-upstream',
      clientSecret: 'upstream-secret',
      // The stand-in provider serves no metadata: keep the 1.x appended endpoints (BC2-024)
      providerConfig: { id: 'idp', jwks: { keys: [] }, discoveryEnabled: false },
      ...auth,
    } as NonNullable<FrontMcpConfigInput['auth']>,
  });
  servers.push(server);
  return server;
}

/** Start `client`'s sign-in in `browser` and come back from the provider; returns this server's answer. */
async function signIn(server: TestFetchServer, client: Client, browser: CookieJar): Promise<Response> {
  const authorize = await httpGet(
    server.handler,
    authorizePath({ client_id: client.clientId, redirect_uri: client.redirectUri, scope: 'openid', state: 'st' }),
    HOST,
    {},
    browser,
  );
  expect(authorize.status).toBe(302);
  const toProvider = new URL(authorize.headers.get('location') ?? '');
  expect(toProvider.origin).toBe(IDP);
  const callback = new URL(toProvider.searchParams.get('redirect_uri') ?? '');
  const query = new URLSearchParams({ code: 'provider-code', state: toProvider.searchParams.get('state') ?? '' });
  return httpGet(server.handler, `${callback.pathname}?${query}`, HOST, {}, browser);
}

/** Submit the form of `page` as the user's browser, with `fields` beside the page's own hidden ones. */
function submit(
  server: TestFetchServer,
  page: string,
  browser: CookieJar,
  fields: Record<string, string | string[]> = {},
): Promise<Response> {
  const action = /<form method="POST" action="([^"]*)"/.exec(page)?.[1] ?? '';
  const hidden = Object.fromEntries(
    [...page.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)].map(([, name, value]) => [name, value]),
  );
  return postForm(server.handler, action, { ...hidden, ...fields }, HOST, { origin: `http://${HOST}` }, browser);
}

/** The authorization response a redirect to `client` carries, or undefined when the answer goes elsewhere. */
function atClient(response: Response, client: Client): URLSearchParams | undefined {
  const location = response.headers.get('location');
  if (response.status !== 302 || !location) return undefined;
  const target = new URL(location);
  return `${target.origin}${target.pathname}` === client.redirectUri ? target.searchParams : undefined;
}

function localAuthOf(server: TestFetchServer): LocalPrimaryAuth {
  return (server.instance.getScopes()[0] as Scope).auth as unknown as LocalPrimaryAuth;
}

/** Holds each read of a federated session until `count` reads wait, so the submissions load it together. */
function loadSessionTogether(localAuth: LocalPrimaryAuth, count: number): { pendingAuthId?: string } {
  const store = localAuth.federatedSessionStore;
  const read = store.get.bind(store);
  const loaded: { pendingAuthId?: string } = {};
  let waiting = 0;
  let releaseAll: () => void = () => undefined;
  const allWaiting = new Promise<void>((resolve) => (releaseAll = resolve));
  jest.spyOn(store, 'get').mockImplementation(async (id) => {
    const session = await read(id);
    loaded.pendingAuthId ??= session?.pendingAuthId;
    waiting += 1;
    if (waiting >= count) releaseAll();
    await allWaiting;
    return session;
  });
  return loaded;
}

/** Holds the first claim (delete) of a federated session until a second one has run, so the later caller wins. */
function claimSecondFirst(localAuth: LocalPrimaryAuth): void {
  const store = localAuth.federatedSessionStore;
  const remove = store.delete.bind(store);
  let secondClaimed: () => void = () => undefined;
  const secondDone = new Promise<void>((resolve) => (secondClaimed = resolve));
  let claims = 0;
  jest.spyOn(store, 'delete').mockImplementation(async (id) => {
    claims += 1;
    if (claims === 1) {
      await secondDone;
      return remove(id);
    }
    const removed = await remove(id);
    secondClaimed();
    return removed;
  });
}

async function approvalPage(response: Response): Promise<string> {
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain('Approve this app');
  return html;
}

describe('remote mode asks the user to approve a client the operator did not list', () => {
  it('shows the approval page once the provider has signed the user in, with where the code goes', async () => {
    const server = await remoteServer();

    const response = await signIn(server, ACME, new CookieJar());

    expect(response.headers.get('location')).toBeNull();
    const html = await approvalPage(response);
    expect(html).toContain('<bdi>Acme Assistant</bdi> asks to use this server as you.');
    expect(html).toContain('Published by:</span> <span class="font-mono">client.acme.example</span>');
    expect(html).toContain('Returns to:</span> <span class="font-mono">app.acme.example</span>');
    expect(html).toContain('Not listed by this server.');
    expect(html).toContain('Nour');
    expect(inputValue(html, 'csrf')).toEqual(expect.any(String));
  });

  it('gives the client its code once the user approves, for the user the provider signed in', async () => {
    const server = await remoteServer();
    const browser = new CookieJar();
    const page = await approvalPage(await signIn(server, ACME, browser));

    const approved = await submit(server, page, browser);

    const params = atClient(approved, ACME);
    expect(params?.get('state')).toBe('st');
    const tokens = await exchangeCode(
      server.handler,
      { code: params?.get('code') ?? '', clientId: ACME.clientId, redirectUri: ACME.redirectUri },
      HOST,
    );
    expect(tokens.status).toBe(200);
    expect(decodeJwtPayload(String(tokens.body['access_token']))['sub']).toBe(NOUR.sub);
  });

  it('remembers the approval: the next sign-in of that user with that client gets its code at once', async () => {
    const server = await remoteServer();
    const first = new CookieJar();
    await submit(server, await approvalPage(await signIn(server, ACME, first)), first);

    const again = await signIn(server, ACME, new CookieJar());

    expect(atClient(again, ACME)?.get('code')).toEqual(expect.any(String));
  });

  it('asks again for another client, and for another user of the same client', async () => {
    const server = await remoteServer();
    const browser = new CookieJar();
    await submit(server, await approvalPage(await signIn(server, ACME, browser)), browser);

    const otherClient = await signIn(server, NOTES, new CookieJar());
    providerUser = SAM;
    const otherUser = await signIn(server, ACME, new CookieJar());

    expect(await approvalPage(otherClient)).toContain('<bdi>Notes</bdi>');
    expect(await approvalPage(otherUser)).toContain('Sam');
  });

  it('asks every time with consent.rememberConsent false', async () => {
    const server = await remoteServer({ consent: { rememberConsent: false } });
    const browser = new CookieJar();
    await submit(server, await approvalPage(await signIn(server, ACME, browser)), browser);

    await approvalPage(await signIn(server, ACME, new CookieJar()));
  });

  it('ends the sign-in when the user denies: access_denied at the client and no code', async () => {
    const server = await remoteServer();
    const browser = new CookieJar();
    const page = await approvalPage(await signIn(server, ACME, browser));

    const denied = await submit(server, page, browser, { action: 'deny' });
    const approvedAfter = await submit(server, page, browser);

    const params = atClient(denied, ACME);
    expect(params?.get('error')).toBe('access_denied');
    expect(params?.get('state')).toBe('st');
    expect(params?.has('code')).toBe(false);
    expect(approvedAfter.status).toBe(400);
  });

  it('lets a denial sent with an approval end the sign-in alone, with its provider tokens discarded', async () => {
    const server = await remoteServer({ consent: { enabled: true } });
    const localAuth = localAuthOf(server);
    const browser = new CookieJar();
    const html = await (await signIn(server, ACME, browser)).text();
    const loaded = loadSessionTogether(localAuth, 2);

    const [approved, denied] = await Promise.all([
      submit(server, html, browser, { tools: ['list_tickets'] }),
      submit(server, html, browser, { action: 'deny' }),
    ]);

    expect(atClient(denied, ACME)?.get('error')).toBe('access_denied');
    expect(approved.status).toBe(400);
    expect(approved.headers.get('location')).toBeNull();
    expect(await localAuth.orchestratedTokenStore.getProviderIds(`pending:${loaded.pendingAuthId}`)).toEqual([]);
    // The losing approval is not remembered: the next sign-in asks again
    const again = await signIn(server, ACME, new CookieJar());
    expect(again.status).toBe(200);
    expect(atClient(again, ACME)).toBeUndefined();
  });

  it('discards the provider tokens of an approved sign-in whose code could not be stored', async () => {
    const server = await remoteServer();
    const localAuth = localAuthOf(server);
    const browser = new CookieJar();
    const html = await approvalPage(await signIn(server, ACME, browser));
    const loaded = loadSessionTogether(localAuth, 1);
    jest.spyOn(localAuth, 'createAuthorizationCode').mockRejectedValueOnce(new Error('store down'));

    const approved = await submit(server, html, browser);

    expect(atClient(approved, ACME)).toBeUndefined();
    expect(await localAuth.orchestratedTokenStore.getProviderIds(`pending:${loaded.pendingAuthId}`)).toEqual([]);
  });

  it('lets an approval sent with a denial end the sign-in alone, its token keeping the provider tokens', async () => {
    const server = await remoteServer({ consent: { enabled: true } });
    const localAuth = localAuthOf(server);
    const browser = new CookieJar();
    const html = await (await signIn(server, ACME, browser)).text();
    loadSessionTogether(localAuth, 2);
    claimSecondFirst(localAuth);

    const [approved, denied] = await Promise.all([
      submit(server, html, browser, { tools: ['list_tickets'] }),
      submit(server, html, browser, { action: 'deny' }),
    ]);

    const code = atClient(approved, ACME)?.get('code') ?? '';
    expect(denied.status).toBe(400);
    expect(denied.headers.get('location')).toBeNull();
    const tokens = await exchangeCode(
      server.handler,
      { code, clientId: ACME.clientId, redirectUri: ACME.redirectUri },
      HOST,
    );
    expect(tokens.status).toBe(200);
    const authorizationId = deriveAuthorizationId(String(tokens.body['access_token']));
    expect(await localAuth.orchestratedTokenStore.getProviderIds(authorizationId)).toEqual(['idp']);
  });

  it('refuses an approval without the token of the page it answers', async () => {
    const server = await remoteServer();
    const browser = new CookieJar();
    const page = await approvalPage(await signIn(server, ACME, browser));

    const withWrongToken = await submit(server, page, browser, { csrf: 'not-the-token' });

    expect(withWrongToken.status).toBe(400);
    expect(withWrongToken.headers.get('location')).toBeNull();
    expect(atClient(await submit(server, page, browser), ACME)?.get('code')).toEqual(expect.any(String));
  });

  it('gives a client in cimd.trustedClientIds its code without the page', async () => {
    const server = await remoteServer({ cimd: { trustedClientIds: [ACME.clientId] } });

    const listed = await signIn(server, ACME, new CookieJar());
    const unlisted = await signIn(server, NOTES, new CookieJar());

    expect(atClient(listed, ACME)?.get('code')).toEqual(expect.any(String));
    await approvalPage(unlisted);
  });

  it('takes the tool consent screen as the approval: it names the client, and its submission gets the code', async () => {
    const server = await remoteServer({ consent: { enabled: true } });
    const browser = new CookieJar();

    const consent = await signIn(server, ACME, browser);
    const html = await consent.text();
    const answered = await submit(server, html, browser, { tools: ['list_tickets'] });
    const again = await signIn(server, ACME, new CookieJar());

    expect(html).toContain('Choose which tools <bdi>Acme Assistant</bdi> can access');
    expect(html).toContain('Returns to:</span> <span class="font-mono">app.acme.example</span>');
    expect(html).toContain('Not listed by this server.');
    expect(atClient(answered, ACME)?.get('code')).toEqual(expect.any(String));
    expect(atClient(again, ACME)?.get('code')).toEqual(expect.any(String));
  });
});
