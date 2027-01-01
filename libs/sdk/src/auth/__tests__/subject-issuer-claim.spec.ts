// The access token names the issuer of a user that an upstream provider named (`sub_id`, RFC 9493).
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import {
  credentialUserOwner,
  issuerSubjectIdentifier,
  serverSubjectIdentifier,
  signIncrementalAuthTicket,
} from '@frontmcp/auth';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  approveClient,
  authorizePath,
  callToolWithToken,
  decodeJwtPayload,
  disposeServers,
  exchangeCode,
  httpGet,
  PKCE_CHALLENGE,
  postForm,
  redirectParams,
  runProviderCallback,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, resolveIssuer, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { type Scope } from '../../scope/scope.instance';
import { incrementalTicketAudience } from '../authorized-apps.utils';
import { type LocalPrimaryAuth } from '../instances/instance.local-primary-auth';
import { principalScopeIdentity } from '../session-scope-identity';

// each test starts a server and signs in through a provider, which takes several seconds under coverage
jest.setTimeout(30_000);

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    const authInfo = this.context.authInfo;
    return {
      sub: this.auth.user.sub,
      identity: principalScopeIdentity(authInfo) ?? null,
      issuer: resolveIssuer(authInfo as Partial<Record<string, unknown>>),
      principalIssuer: authInfo.extra?.['principalIssuer'] ?? null,
    };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WhoAmITool] })
class DeskApp {}

const JWT_SECRET = 'q'.repeat(64);
const IDP = 'https://idp.example.com';
const PARTNER = 'https://partner.example.com';
const UPSTREAM_CLIENT_ID = 'desk-upstream';
const CLIENT_ID = 'desk-client';
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';
const HOST = 'desk.example.com';
const SUBJECT = '1001';

type AuthConfig = NonNullable<FrontMcpConfigInput['auth']>;

let signIdToken: (claims: Record<string, unknown>) => Promise<string>;
let providerJwk: JWK;
let idTokenForNextExchange: string | undefined;
const realFetch = globalThis.fetch;
const savedSecret = process.env['JWT_SECRET'];
const servers: TestFetchServer[] = [];

beforeAll(async () => {
  process.env['JWT_SECRET'] = JWT_SECRET;
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  providerJwk = { ...(await exportJWK(publicKey)), kid: 'idp-1', alg: 'RS256', use: 'sig' };
  signIdToken = (claims) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'idp-1' })
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === IDP && url.pathname === '/userinfo') return Response.json({ sub: 'github-77' });
    if (url.origin !== IDP || url.pathname !== '/token') return realFetch(input, init);
    return Response.json({
      access_token: 'idp-access-token',
      token_type: 'Bearer',
      expires_in: 3600,
      ...(idTokenForNextExchange ? { id_token: idTokenForNextExchange } : {}),
    });
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await disposeServers(servers);
  if (savedSecret === undefined) delete process.env['JWT_SECRET'];
  else process.env['JWT_SECRET'] = savedSecret;
});

const listedClient = { dcr: { clients: [{ clientId: CLIENT_ID, redirectUris: [REDIRECT_URI] }] } };

/** The client each server signs in: listed in local mode, registered in remote mode. */
const clientOf = new WeakMap<object, string>();

async function serverWith(auth: AuthConfig, clientId = CLIENT_ID): Promise<{ server: TestFetchServer; scope: Scope }> {
  const server = await createTestFetchServer({ info: { name: 'desk', version: '1.0.0' }, apps: [DeskApp], auth });
  servers.push(server);
  const scope = server.instance.getScopes()[0] as Scope;
  clientOf.set(server, clientId);
  clientOf.set(scope, clientId);
  return { server, scope };
}

async function registerClient(server: TestFetchServer): Promise<string> {
  const registration = await server.handler(
    new Request(`http://${HOST}/oauth/register`, {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none' }),
    }),
  );
  expect(registration.status).toBe(201);
  return String(((await registration.json()) as Record<string, unknown>)['client_id']);
}

async function remoteServer(providerConfig: Record<string, unknown> = { additionalIssuers: [PARTNER] }) {
  const started = await serverWith({
    mode: 'remote',
    provider: IDP,
    clientId: UPSTREAM_CLIENT_ID,
    clientSecret: 'upstream-secret',
    providerConfig: { id: 'idp', jwks: { keys: [providerJwk] }, discoveryEnabled: false, ...providerConfig },
  } as AuthConfig);
  const clientId = await registerClient(started.server);
  clientOf.set(started.server, clientId);
  clientOf.set(started.scope, clientId);
  return started;
}

function localServer() {
  return serverWith({ mode: 'local', ...listedClient } as AuthConfig);
}

function localAuthOf(scope: Scope): LocalPrimaryAuth {
  return scope.auth as unknown as LocalPrimaryAuth;
}

/** A code for `SUBJECT`, stored as the sign-in would store it; with no origin, as a release before this one did. */
function codeFor(scope: Scope, subjectIssuer?: string, subjectOrigin?: 'issuer' | 'server'): Promise<string> {
  return localAuthOf(scope).createAuthorizationCode({
    clientId: clientOf.get(scope) ?? CLIENT_ID,
    redirectUri: REDIRECT_URI,
    scopes: ['openid'],
    codeChallenge: PKCE_CHALLENGE,
    userSub: SUBJECT,
    ...(subjectIssuer !== undefined && { subjectIssuer }),
    ...(subjectOrigin !== undefined && { subjectOrigin }),
    federatedLoginUsed: true,
    clientAuthMethod: undefined,
  });
}

async function tokensFor(
  server: TestFetchServer,
  code: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return exchangeCode(
    server.handler,
    { code, clientId: clientOf.get(server) ?? CLIENT_ID, redirectUri: REDIRECT_URI },
    HOST,
  );
}

async function refresh(server: TestFetchServer, refreshToken: string) {
  const response = await postForm(
    server.handler,
    '/oauth/token',
    { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientOf.get(server) ?? CLIENT_ID },
    HOST,
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function callerOf(server: TestFetchServer, accessToken: unknown) {
  const call = await callToolWithToken(server.handler, 'whoami', String(accessToken), HOST);
  expect(call.status).toBe(200);
  return call.result as { sub: string; identity: string | null; issuer: string; principalIssuer: string | null };
}

/** Start a sign-in and answer the provider's callback; the token exchange returns `idToken`, when given. */
async function providerCallback(scope: Scope, server: TestFetchServer, idToken: string | undefined) {
  const authorize = await httpGet(
    server.handler,
    authorizePath({
      client_id: clientOf.get(server) ?? CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      scope: 'openid',
      state: 'client-state',
    }),
    HOST,
  );
  expect(authorize.status).toBe(302);
  const state = redirectParams(authorize).get('state') ?? '';
  idTokenForNextExchange = idToken;
  return runProviderCallback(scope, 'idp', { code: 'idp-code', state }, HOST);
}

/** Sign `SUBJECT` in at the provider, as named by `issuer`; returns the code the client gets. */
async function signInThroughProvider(scope: Scope, server: TestFetchServer, issuer: string): Promise<string> {
  const idToken = await signIdToken({ iss: issuer, aud: UPSTREAM_CLIENT_ID, sub: SUBJECT });
  let page = await providerCallback(scope, server, idToken);
  if (page.status === 200) page = await approveClient(scope, page, HOST);
  expect(page.status).toBe(302);
  return redirectParams(page).get('code') ?? '';
}

describe('the access token names the issuer that named its user', () => {
  it('two users with the same subject at two issuers are two callers', async () => {
    const { server, scope } = await remoteServer();

    const partnerTokens = await tokensFor(server, await signInThroughProvider(scope, server, PARTNER));
    const ownTokens = await tokensFor(server, await signInThroughProvider(scope, server, IDP));
    const partner = await callerOf(server, partnerTokens.body['access_token']);
    const own = await callerOf(server, ownTokens.body['access_token']);

    expect(partner.sub).toBe(SUBJECT);
    expect(own.sub).toBe(SUBJECT);
    expect(partner.identity).toBe(`issuer-principal:${encodeURIComponent(PARTNER)}:${SUBJECT}`);
    expect(own.identity).toBe(`principal:${SUBJECT}`);
    expect(partner.issuer).toBe(PARTNER);
    expect(own.issuer).not.toBe(PARTNER);
  });

  it('as sub_id in the iss_sub format, with sub unchanged', async () => {
    const { server, scope } = await remoteServer();

    const partner = await tokensFor(server, await codeFor(scope, PARTNER));
    const own = await tokensFor(server, await codeFor(scope, IDP));

    expect(decodeJwtPayload(String(partner.body['access_token']))).toMatchObject({
      sub: SUBJECT,
      sub_id: { format: 'iss_sub', iss: PARTNER, sub: SUBJECT },
    });
    expect(decodeJwtPayload(String(own.body['access_token']))).toMatchObject({
      sub: SUBJECT,
      sub_id: issuerSubjectIdentifier(IDP, SUBJECT),
    });
  });

  it.each([
    ['remote', remoteServer],
    ['local', localServer],
  ])('gives a refreshed %s-mode token of another issuer authInfo.extra.principalIssuer', async (_mode, start) => {
    const { server, scope } = await start();
    const first = await tokensFor(server, await codeFor(scope, PARTNER));
    const own = await tokensFor(server, await codeFor(scope, _mode === 'remote' ? IDP : undefined));

    const refreshed = await refresh(server, String(first.body['refresh_token']));
    const ownRefreshed = await refresh(server, String(own.body['refresh_token']));

    expect((await callerOf(server, refreshed.body['access_token'])).principalIssuer).toBe(PARTNER);
    expect((await callerOf(server, ownRefreshed.body['access_token'])).principalIssuer).toBeNull();
  });

  it('keeps the issuer across a refresh', async () => {
    const { server, scope } = await remoteServer();
    const first = await tokensFor(server, await codeFor(scope, PARTNER));

    const second = await refresh(server, String(first.body['refresh_token']));
    const third = await refresh(server, String(second.body['refresh_token']));

    expect(second.status).toBe(200);
    expect(decodeJwtPayload(String(third.body['access_token']))['sub_id']).toEqual(
      issuerSubjectIdentifier(PARTNER, SUBJECT),
    );
    expect((await callerOf(server, third.body['access_token'])).identity).toBe(
      `issuer-principal:${encodeURIComponent(PARTNER)}:${SUBJECT}`,
    );
  });

  it('is not taken from the claims a provider forwards', async () => {
    const { scope } = await remoteServer();
    const claims = localAuthOf(scope).accessTokenClaims({ sub: SUBJECT }, [], {
      customClaims: { sub_id: issuerSubjectIdentifier(PARTNER, SUBJECT), team: 'blue' },
    });

    expect(claims).not.toHaveProperty('sub_id');
    expect(claims['team']).toBe('blue');
  });

  it('a token that names its user with another sub in sub_id is read as the own issuer', async () => {
    const { scope } = await remoteServer();
    const auth = localAuthOf(scope);

    expect(auth.principalIssuerOf({ sub: SUBJECT, sub_id: issuerSubjectIdentifier(PARTNER, SUBJECT) })).toBe(PARTNER);
    expect(auth.principalIssuerOf({ sub: SUBJECT, sub_id: issuerSubjectIdentifier(IDP, SUBJECT) })).toBeUndefined();
    expect(auth.principalIssuerOf({ sub: SUBJECT, sub_id: issuerSubjectIdentifier(PARTNER, '2002') })).toBeUndefined();
    expect(auth.principalIssuerOf({ sub: SUBJECT, sub_id: { format: 'email', email: 'a@b.c' } })).toBeUndefined();
  });

  it('local mode names no issuer for a user of its own login page', async () => {
    const { server, scope } = await localServer();
    const tokens = await tokensFor(server, await codeFor(scope, undefined, 'server'));

    expect(decodeJwtPayload(String(tokens.body['access_token']))['sub_id']).toEqual(serverSubjectIdentifier(SUBJECT));
    expect((await callerOf(server, tokens.body['access_token'])).identity).toBe(`principal:${SUBJECT}`);
  });

  it('local mode names a user of its login page as its own, across refresh', async () => {
    const { server } = await localServer();
    const page = await httpGet(
      server.handler,
      authorizePath({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, scope: 'openid', state: 'client-state' }),
      HOST,
    );
    const pendingAuthId = /name="pending_auth_id" value="([^"]+)"/.exec(await page.text())?.[1] ?? '';
    const signedIn = await postForm(
      server.handler,
      '/oauth/callback',
      { pending_auth_id: pendingAuthId, email: 'ana@desk.example.com', name: 'Ana' },
      HOST,
      { origin: `http://${HOST}` },
    );
    expect(signedIn.status).toBe(302);
    const tokens = await tokensFor(server, redirectParams(signedIn).get('code') ?? '');
    const refreshed = await refresh(server, String(tokens.body['refresh_token']));

    const claims = decodeJwtPayload(String(refreshed.body['access_token']));
    expect(claims['sub_id']).toEqual(serverSubjectIdentifier(String(claims['sub'])));
    expect((await callerOf(server, refreshed.body['access_token'])).identity).toBe(`principal:${claims['sub']}`);
  });

  it("local mode names a provider's issuer for a user that provider named", async () => {
    const { server, scope } = await localServer();
    const tokens = await tokensFor(server, await codeFor(scope, PARTNER));

    expect((await callerOf(server, tokens.body['access_token'])).identity).toBe(
      `issuer-principal:${encodeURIComponent(PARTNER)}:${SUBJECT}`,
    );
  });
});

describe('a user the provider names without a verified ID token', () => {
  it('is refused when the provider names users through other issuers too', async () => {
    const { server, scope } = await remoteServer();

    const page = await providerCallback(scope, server, undefined);

    expect(page.status).toBe(400);
    expect(await page.text()).toContain('Could not determine your identity from the provider');
  });

  it('is named by the provider when it names users through its own issuer only', async () => {
    const { server, scope } = await remoteServer({});

    let page = await providerCallback(scope, server, undefined);
    if (page.status === 200) page = await approveClient(scope, page, HOST);
    const tokens = await tokensFor(server, redirectParams(page).get('code') ?? '');

    expect(tokens.status).toBe(200);
    expect(decodeJwtPayload(String(tokens.body['access_token']))['sub_id']).toEqual(
      issuerSubjectIdentifier(IDP, 'github-77'),
    );
  });

  it('is not needed when the ID token verifies at a provider that names users through other issuers', async () => {
    const { server, scope } = await remoteServer();

    const tokens = await tokensFor(server, await signInThroughProvider(scope, server, PARTNER));

    expect(tokens.status).toBe(200);
  });
});

describe('a grant stored before its records named the issuer of their user', () => {
  /** Store a refresh token for `SUBJECT` without the issuer that named it. */
  async function storedRefreshToken(scope: Scope): Promise<string> {
    const store = localAuthOf(scope).authorizationStore;
    const record = store.createRefreshTokenRecord({
      clientId: clientOf.get(scope) ?? CLIENT_ID,
      userSub: SUBJECT,
      scopes: ['openid'],
      federatedLoginUsed: true,
    });
    await store.storeRefreshToken(record);
    return record.token;
  }

  it('is refused when the provider names users through other issuers too, so the user signs in again', async () => {
    const { server, scope } = await remoteServer();

    const refreshed = await refresh(server, await storedRefreshToken(scope));
    const exchanged = await tokensFor(server, await codeFor(scope));

    expect(refreshed.status).toBe(400);
    expect(refreshed.body['error']).toBe('invalid_grant');
    expect(exchanged.status).toBe(400);
    expect(exchanged.body['error']).toBe('invalid_grant');
  });

  it('is read as a user of the provider when the provider names users through its own issuer only', async () => {
    const { server, scope } = await remoteServer({});

    const refreshed = await refresh(server, await storedRefreshToken(scope));
    const again = await refresh(server, String(refreshed.body['refresh_token']));

    expect(refreshed.status).toBe(200);
    expect(decodeJwtPayload(String(again.body['access_token']))['sub_id']).toEqual(
      issuerSubjectIdentifier(IDP, SUBJECT),
    );
    expect((await callerOf(server, again.body['access_token'])).identity).toBe(`principal:${SUBJECT}`);
  });

  it('keeps working in local mode, as before', async () => {
    const { server, scope } = await localServer();

    const refreshed = await refresh(server, await storedRefreshToken(scope));

    expect(refreshed.status).toBe(200);
    expect(decodeJwtPayload(String(refreshed.body['access_token']))).not.toHaveProperty('sub_id');
  });
});

describe('a local server with an upstream provider', () => {
  const GITHUB = `${IDP}/github`;

  function localServerWithProvider(federatedAuth?: Record<string, unknown>) {
    return serverWith({
      mode: 'local',
      ...(federatedAuth && { federatedAuth }),
      providers: [
        {
          id: 'github',
          authorizeUrl: `${GITHUB}/authorize`,
          tokenUrl: `${IDP}/token`,
          userInfoEndpoint: `${IDP}/userinfo`,
          clientId: 'desk-github',
        },
      ],
      ...listedClient,
    } as AuthConfig);
  }

  /** Sign `SUBJECT`'s email in on the login form, link the provider, and exchange the code; returns the tokens. */
  async function signInWithLoginForm(scope: Scope, server: TestFetchServer) {
    const picker = await httpGet(
      server.handler,
      authorizePath({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, scope: 'openid', state: 'client-state' }),
      HOST,
    );
    const pendingAuthId = /name="pending_auth_id" value="([^"]+)"/.exec(await picker.text())?.[1] ?? '';
    const toProvider = await postForm(
      server.handler,
      '/oauth/callback',
      { pending_auth_id: pendingAuthId, federated: 'true', email: 'ana@desk.example.com', providers: 'github' },
      HOST,
      { origin: `http://${HOST}` },
    );
    expect(toProvider.status).toBe(302);
    const state = new URL(toProvider.headers.get('location') ?? '').searchParams.get('state') ?? '';
    idTokenForNextExchange = undefined;
    const toClient = await runProviderCallback(scope, 'github', { code: 'github-code', state }, HOST);
    expect(toClient.status).toBe(302);
    const tokens = await tokensFor(server, redirectParams(toClient).get('code') ?? '');
    expect(tokens.status).toBe(200);
    return tokens.body;
  }

  it('refuses a refresh token or code stored before its records named who named their user', async () => {
    const { server, scope } = await localServerWithProvider();
    const store = localAuthOf(scope).authorizationStore;
    const stored = store.createRefreshTokenRecord({
      clientId: CLIENT_ID,
      userSub: SUBJECT,
      scopes: ['openid'],
      federatedLoginUsed: true,
    });
    await store.storeRefreshToken(stored);

    const refreshed = await refresh(server, stored.token);
    const exchanged = await tokensFor(server, await codeFor(scope));

    expect(refreshed.status).toBe(400);
    expect(refreshed.body).toEqual({
      error: 'invalid_grant',
      error_description: 'Sign in again: the grant does not name the issuer of its user',
    });
    expect(exchanged.status).toBe(400);
    expect(exchanged.body['error']).toBe('invalid_grant');
  });

  it("keeps a user its login form named (subjectFrom: 'email') working across refreshes", async () => {
    const { server, scope } = await localServerWithProvider({ subjectFrom: 'email' });
    const tokens = await signInWithLoginForm(scope, server);

    const first = await refresh(server, String(tokens['refresh_token']));
    const second = await refresh(server, String(first.body['refresh_token']));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const claims = decodeJwtPayload(String(second.body['access_token']));
    expect(claims['sub_id']).toEqual(serverSubjectIdentifier(String(claims['sub'])));
    expect((await callerOf(server, second.body['access_token'])).identity).toBe(`principal:${claims['sub']}`);
  });

  it('keeps a user a provider named on it working across refreshes, by issuer and subject', async () => {
    const { server, scope } = await localServerWithProvider();
    const tokens = await tokensFor(server, await codeFor(scope, PARTNER));

    const refreshed = await refresh(server, String(tokens.body['refresh_token']));

    expect(refreshed.status).toBe(200);
    expect((await callerOf(server, refreshed.body['access_token'])).identity).toBe(
      `issuer-principal:${encodeURIComponent(PARTNER)}:${SUBJECT}`,
    );
  });
});

describe('an incremental authorization started with a ticket', () => {
  const githubProvider = {
    id: 'github',
    authorizeUrl: `${IDP}/github/authorize`,
    tokenUrl: `${IDP}/token`,
    userInfoEndpoint: `${IDP}/userinfo`,
    clientId: 'desk-github',
  };

  function incrementalServer(providers: unknown[]) {
    return serverWith({
      mode: 'local',
      ...(providers.length > 0 && { providers }),
      incrementalAuth: { enabled: true },
      consent: { enabled: true },
      ...listedClient,
    } as AuthConfig);
  }

  /** Authorize incrementally with a ticket for `SUBJECT`, then submit the page; returns the pending authorization. */
  async function authorizeIncrementally(
    scope: Scope,
    server: TestFetchServer,
    provenance: { subjectIssuer?: string; subjectOrigin?: 'issuer' | 'server' },
  ) {
    const auth = localAuthOf(scope);
    const ticket = signIncrementalAuthTicket(
      { sub: SUBJECT, appId: 'desk', audience: incrementalTicketAudience(scope), ...provenance },
      auth.signingSecret ?? '',
    );
    const page = await httpGet(
      server.handler,
      authorizePath({
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        scope: 'openid',
        state: 'client-state',
        mode: 'incremental',
        app: 'desk',
        ticket,
      }),
      HOST,
    );
    const pendingAuthId = /name="pending_auth_id" value="([^"]+)"/.exec(await page.text())?.[1] ?? '';
    const pending = await auth.authorizationStore.getPendingAuthorization(pendingAuthId);
    await postForm(server.handler, '/oauth/callback', { pending_auth_id: pendingAuthId }, HOST, {
      origin: `http://${HOST}`,
    });
    return pending;
  }

  it('without who named its user is a full sign-in where such a grant is refused, and reads no consent', async () => {
    const { server, scope } = await incrementalServer([githubProvider]);
    const consentStore = localAuthOf(scope).consentStore;
    const read = jest.spyOn(consentStore, 'get');
    const written = jest.spyOn(consentStore, 'set');

    const pending = await authorizeIncrementally(scope, server, {});

    expect(pending?.isIncremental).toBe(false);
    expect(pending?.incrementalSub).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(written).not.toHaveBeenCalled();
  });

  it('that names who named its user stays incremental', async () => {
    const { server, scope } = await incrementalServer([githubProvider]);

    const pending = await authorizeIncrementally(scope, server, { subjectOrigin: 'server' });

    expect(pending?.isIncremental).toBe(true);
    expect(pending?.incrementalSub).toBe(SUBJECT);
  });

  it('without who named its user stays incremental in local mode without providers', async () => {
    const { server, scope } = await incrementalServer([]);

    const pending = await authorizeIncrementally(scope, server, {});

    expect(pending?.isIncremental).toBe(true);
    expect(pending?.incrementalSub).toBe(SUBJECT);
  });

  /** Start an incremental authorization, then keep its pending record as one stored before records named who named its user. */
  async function pendingFromBeforeTheUpgrade(scope: Scope, server: TestFetchServer): Promise<string> {
    const auth = localAuthOf(scope);
    const owner = credentialUserOwner({ sub: SUBJECT, principalIssuer: auth.userStoreIssuer });
    const ticket = signIncrementalAuthTicket(
      { sub: SUBJECT, owner, appId: 'desk', subjectOrigin: 'server', audience: incrementalTicketAudience(scope) },
      auth.signingSecret ?? '',
    );
    const page = await httpGet(
      server.handler,
      authorizePath({
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        scope: 'openid',
        state: 'client-state',
        mode: 'incremental',
        app: 'desk',
        ticket,
      }),
      HOST,
    );
    const pendingAuthId = /name="pending_auth_id" value="([^"]+)"/.exec(await page.text())?.[1] ?? '';
    const pending = await auth.authorizationStore.getPendingAuthorization(pendingAuthId);
    if (pending) {
      delete pending.incrementalSubjectOrigin;
      await auth.authorizationStore.storePendingAuthorization(pending);
    }
    return pendingAuthId;
  }

  it('kept from before the upgrade, with a provider, asks to sign in again and reads no consent', async () => {
    const { server, scope } = await incrementalServer([githubProvider]);
    const consentStore = localAuthOf(scope).consentStore;
    const read = jest.spyOn(consentStore, 'get');
    const pendingAuthId = await pendingFromBeforeTheUpgrade(scope, server);

    const shown = await postForm(server.handler, '/oauth/callback', { pending_auth_id: pendingAuthId }, HOST, {
      origin: `http://${HOST}`,
    });

    expect(shown.status).toBe(400);
    expect(await shown.text()).toContain('Sign in again');
    expect(await localAuthOf(scope).authorizationStore.getPendingAuthorization(pendingAuthId)).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('kept from before the upgrade, without providers, still shows the consent screen', async () => {
    const { server, scope } = await incrementalServer([]);
    const pendingAuthId = await pendingFromBeforeTheUpgrade(scope, server);

    const shown = await postForm(server.handler, '/oauth/callback', { pending_auth_id: pendingAuthId }, HOST, {
      origin: `http://${HOST}`,
    });

    expect(shown.status).toBe(200);
    expect(await shown.text()).not.toContain('Sign in again');
  });
});
