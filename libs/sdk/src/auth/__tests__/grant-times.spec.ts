/**
 * The two times of a grant in local and remote mode: its tokens name when the user signed in (`auth_time`) where this
 * server knows it, from its own sign-in or from the identity provider, and its refresh tokens count from when the grant
 * started here (`frontmcp_grant_start`).
 */
import 'reflect-metadata';

import { DpopKey } from '@frontmcp/auth';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  approveClient,
  authorizePath,
  CookieJar,
  decodeJwtPayload,
  disposeServers,
  exchangeCode,
  httpGet,
  inputValue,
  PKCE_VERIFIER,
  postForm,
  redirectParams,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { type Scope } from '../../scope';
import { type LocalPrimaryAuth } from '../instances/instance.local-primary-auth';

@Tool({ name: 'list_notes', inputSchema: {} })
class ListNotesTool extends ToolContext {
  async execute() {
    return { notes: [] };
  }
}

@App({ id: 'notes', name: 'Notes', tools: [ListNotesTool] })
class NotesApp {}

const HOST = 'desk.example.com';
const IDP = 'https://idp.example.com';
const CLIENT_ID = 'desk-client';
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';
const DAY = 86_400;

const servers: TestFetchServer[] = [];
const realFetch = globalThis.fetch;
let providerUser: Record<string, unknown> = {};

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

afterAll(async () => {
  globalThis.fetch = realFetch;
  await disposeServers(servers);
});

const nowSeconds = () => Math.floor(Date.now() / 1000);

async function serverWith(auth: Record<string, unknown>): Promise<TestFetchServer> {
  const server = await createTestFetchServer({
    info: { name: 'grant-times', version: '1.0.0' },
    apps: [NotesApp],
    auth,
  } as unknown as FrontMcpConfigInput);
  servers.push(server);
  return server;
}

const authOf = (server: TestFetchServer) => server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth;

async function tokensOf(server: TestFetchServer, answer: Response, clientId: string) {
  const code = redirectParams(answer).get('code') ?? '';
  const { body } = await exchangeCode(server.handler, { code, clientId, redirectUri: REDIRECT_URI }, HOST);
  const refreshToken = String(body['refresh_token']);
  return {
    refreshToken,
    claims: decodeJwtPayload(String(body['access_token'])),
    record: await authOf(server).authorizationStore.getRefreshToken(refreshToken),
  };
}

async function refreshedClaims(server: TestFetchServer, refreshToken: string, clientId: string) {
  const form = { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId };
  const response = await postForm(server.handler, '/oauth/token', form, HOST);
  const body = (await response.json()) as Record<string, unknown>;
  return decodeJwtPayload(String(body['access_token']));
}

describe('the times of a grant in local mode', () => {
  const localServer = (claims: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) =>
    serverWith({
      ...overrides,
      mode: 'local',
      dcr: { clients: [{ clientId: CLIENT_ID, redirectUris: [REDIRECT_URI] }] },
      authenticate: async () => ({ ok: true, sub: 'user-ada', claims }),
    });

  function submit(server: TestFetchServer, page: string, fields: Record<string, string> = {}) {
    const form = { pending_auth_id: inputValue(page, 'pending_auth_id') ?? '', ...fields };
    return postForm(server.handler, '/oauth/callback', form, HOST, { origin: `http://${HOST}` });
  }

  /** Submit the sign-in page: the server's answer. */
  async function submitSignIn(server: TestFetchServer): Promise<Response> {
    const path = authorizePath({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, scope: 'openid', state: 'st' });
    return submit(server, await (await httpGet(server.handler, path, HOST)).text());
  }

  const signIn = async (server: TestFetchServer) => tokensOf(server, await submitSignIn(server), CLIENT_ID);

  it('keeps the earlier sign-in that authenticate() names, and counts the grant from this one', async () => {
    const before = nowSeconds();
    const { claims, record } = await signIn(await localServer({ auth_time: before - 100 * DAY }));

    expect(claims['auth_time']).toBe(before - 100 * DAY);
    expect(claims['frontmcp_grant_start']).toBeGreaterThanOrEqual(before);
    expect((record?.expiresAt ?? 0) - (record?.createdAt ?? 0)).toBe(30 * DAY * 1000);
  });

  it('names the time the user signed in, also when they answer the consent screen later', async () => {
    const server = await localServer({}, { consent: { enabled: true } });
    const consent = await (await submitSignIn(server)).text();
    const signedInAt = nowSeconds();

    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
    const tools = /name="tools" value="([^"]+)"/.exec(consent)?.[1] ?? '';
    const fields = { csrf: inputValue(consent, 'csrf') ?? '', consent_submitted: '1', tools };
    const { claims, record } = await submit(server, consent, fields)
      .then((answer) => tokensOf(server, answer, CLIENT_ID))
      .finally(() => clock.mockRestore());

    expect(claims['auth_time']).toBeLessThanOrEqual(signedInAt);
    expect(record?.grantTimes?.startedAt).toBeLessThanOrEqual((signedInAt + 1) * 1000);
  });

  it('names no sign-in time for a refresh token stored without one, nor for the tokens that replace it', async () => {
    const server = await localServer();
    const { refreshToken, record } = await signIn(server);
    if (!record) throw new Error('the refresh token is not stored');
    const { grantTimes: _, ...earlier } = record;
    await authOf(server).authorizationStore.storeRefreshToken(earlier);

    const claims = await refreshedClaims(server, refreshToken, CLIENT_ID);

    expect(claims).not.toHaveProperty('auth_time');
    expect(claims['frontmcp_grant_start']).toBe(Math.floor(record.createdAt / 1000));
  });

  it('counts the grant of a token bound to a DPoP key too, also after a refresh', async () => {
    const before = nowSeconds();
    const server = await localServer({}, { dpop: {} });
    const key = await DpopKey.generate();
    const issued = async (form: Record<string, string>) => {
      const headers = { dpop: await key.proof('POST', `http://${HOST}/oauth/token`) };
      const response = await postForm(server.handler, '/oauth/token', { ...form, client_id: CLIENT_ID }, HOST, headers);
      const body = (await response.json()) as Record<string, unknown>;
      return { claims: decodeJwtPayload(String(body['access_token'])), refreshToken: String(body['refresh_token']) };
    };
    const code = redirectParams(await submitSignIn(server)).get('code') ?? '';

    const first = await issued({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: PKCE_VERIFIER,
    });
    const next = await issued({ grant_type: 'refresh_token', refresh_token: first.refreshToken });

    for (const { claims } of [first, next]) expect(claims['cnf']).toEqual({ jkt: key.thumbprint });
    expect(first.claims['frontmcp_grant_start']).toBeGreaterThanOrEqual(before);
    expect(next.claims['frontmcp_grant_start']).toBe(first.claims['frontmcp_grant_start']);
  });
});

describe('the times of a grant in remote mode', () => {
  async function signInAtProvider(authTime: unknown, providerConfig: Record<string, unknown> = {}) {
    providerUser = { sub: 'provider|ada', email: 'ada@example.com', auth_time: authTime };
    const server = await serverWith({
      mode: 'remote',
      provider: IDP,
      clientId: 'desk-upstream',
      clientSecret: 'upstream-secret',
      providerConfig: { id: 'idp', jwks: { keys: [] }, discoveryEnabled: false, ...providerConfig },
    });
    const registration = await server.handler(
      new Request(`http://${HOST}/oauth/register`, {
        method: 'POST',
        headers: { host: HOST, 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none' }),
      }),
    );
    const clientId = String(((await registration.json()) as Record<string, unknown>)['client_id']);
    const browser = new CookieJar();
    const path = authorizePath({ client_id: clientId, redirect_uri: REDIRECT_URI, scope: 'openid', state: 'st' });
    const authorize = await httpGet(server.handler, path, HOST, {}, browser);
    const toProvider = new URL(authorize.headers.get('location') ?? '');
    const callback = new URL(toProvider.searchParams.get('redirect_uri') ?? '');
    const query = new URLSearchParams({ code: 'provider-code', state: toProvider.searchParams.get('state') ?? '' });
    const page = await httpGet(server.handler, `${callback.pathname}?${query}`, HOST, {}, browser);
    const answer = await approveClient(server.instance.getScopes()[0] as Scope, page, HOST, browser);
    const tokens = await tokensOf(server, answer, clientId);
    return { ...tokens, refreshed: await refreshedClaims(server, tokens.refreshToken, clientId) };
  }

  it('names the sign-in at the provider, also after a refresh, and counts the grant from its callback', async () => {
    const before = nowSeconds();
    for (const providerConfig of [{}, { forwardClaims: ['auth_time'] }]) {
      const { claims, refreshed, record } = await signInAtProvider(before - 20 * DAY, providerConfig);

      expect([claims['auth_time'], refreshed['auth_time']]).toEqual([before - 20 * DAY, before - 20 * DAY]);
      expect(claims['frontmcp_grant_start']).toBeGreaterThanOrEqual(before);
      expect(refreshed['frontmcp_grant_start']).toBe(claims['frontmcp_grant_start']);
      expect(record?.grantTimes?.startedAt).toBeGreaterThanOrEqual(before * 1000);
    }
  });

  it('names no sign-in time when the provider gives none, or none that can be right', async () => {
    for (const authTime of [undefined, 'yesterday', nowSeconds() + DAY]) {
      const { claims, refreshed } = await signInAtProvider(authTime);

      expect(claims).not.toHaveProperty('auth_time');
      expect(refreshed).not.toHaveProperty('auth_time');
      expect(claims['frontmcp_grant_start']).toEqual(expect.any(Number));
    }
  });
});
