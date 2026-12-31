/**
 * The two answers a host gives about an ID-JAG: which entry its issuer has (`assertionGrants.resolveIssuer`), and whose
 * user its person is (`assertionGrants.resolvePerson`). A user it names is the same caller everywhere as when they sign
 * in here, and without an answer nobody becomes one.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { credentialUserOwner, ID_JAG_GRANT_PROFILE, JWT_BEARER_GRANT_TYPE, type IdJagGrantEntry } from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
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
  runProviderCallback,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { callerOf } from '../../common/utils/issuer-subject.utils';
import { questionSubjectOf } from '../../elicitation/questions/question-subject';
import { eventSubscriberOf } from '../../event/event-subscriber';
import { runOwnerOf } from '../../job/job-run-access';
import { type Scope } from '../../scope/scope.instance';
import { taskOwnerOf } from '../../task/task-owner';
import { idempotencyOwner } from '../../tool/idempotency/idempotency-key';
import { principalOfAuthInfo } from '../credential-principal.utils';
import { type LocalPrimaryAuth } from '../instances/instance.local-primary-auth';
import { principalScopeIdentity } from '../session-scope-identity';

// each test starts a server and signs in, which takes several seconds under coverage
jest.setTimeout(30_000);

/** Under which name each per-user store of the server keeps something for the caller. */
@Tool({ name: 'kept_under', inputSchema: {} })
class KeptUnderTool extends ToolContext {
  async execute() {
    const authInfo = this.context.authInfo as AuthInfo & Partial<Record<string, unknown>>;
    const { userStoreIssuer } = this.scope.auth as unknown as LocalPrimaryAuth;
    const caller = callerOf(authInfo);
    return {
      caller,
      session: principalScopeIdentity(authInfo),
      question: questionSubjectOf(authInfo),
      task: taskOwnerOf(authInfo, this.scope.metadata.info.name),
      job: runOwnerOf(authInfo, undefined),
      event: eventSubscriberOf(authInfo)?.principalKey,
      idempotency: idempotencyOwner({ authInfo }),
      credentials: credentialUserOwner(principalOfAuthInfo(caller?.sub ?? '', authInfo, userStoreIssuer)),
    };
  }
}

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    const { sub, tenantId } = this.auth.user;
    return { sub, tenant: tenantId ?? null };
  }
}

/** Only for callers of the tenant `acme`. */
@Tool({
  name: 'acme_only',
  inputSchema: {},
  authorities: { attributes: { match: { 'user.tenantId': 'acme' } } },
})
class AcmeOnlyTool extends ToolContext {
  async execute() {
    return { served: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [KeptUnderTool, WhoAmITool, AcmeOnlyTool] })
class DeskApp {}

const HOST = 'desk.example.com';
const ISSUER = `http://${HOST}`;
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';
const BROWSER_CLIENT = 'desk-client';
const AGENT = 'assistant';
const AGENT_SECRET = 'assistant-test-value';
const ACME = 'https://acme.idp.example';
const GLOBEX = 'https://globex.idp.example';
const LOGIN = 'https://login.example.com';
/** What the provider people sign in through calls itself in its ID tokens, when that is not its issuer. */
const LOGIN_TENANT = 'https://login.example.com/tenants/desk';

type AuthConfig = NonNullable<FrontMcpConfigInput['auth']>;

const servers: TestFetchServer[] = [];
const realFetch = globalThis.fetch;
let idpKey: CryptoKey;
let idTokenIssuer = LOGIN;
let idpJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  idpKey = pair.privateKey;
  idpJwk = { ...(await exportJWK(pair.publicKey)), kid: 'idp-1', alg: 'ES256', use: 'sig' };
  // The provider people sign in through; nothing else is reachable
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== LOGIN) return new Response('not found', { status: 404 });
    if (url.pathname === '/userinfo') return Response.json({ sub: 'dana' });
    const idToken = await sign({ iss: idTokenIssuer, aud: 'desk-upstream', sub: 'dana' });
    return Response.json({ access_token: 'login-token', token_type: 'Bearer', expires_in: 3600, id_token: idToken });
  }) as typeof fetch;
});

afterEach(() => {
  idTokenIssuer = LOGIN;
  jest.useRealTimers();
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await disposeServers(servers);
});

const sign = (claims: Record<string, unknown>, typ?: string) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: 'ES256', kid: 'idp-1', ...(typ && { typ }) })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(idpKey);

const entryOf = (issuer: string, fields: Partial<IdJagGrantEntry> = {}): IdJagGrantEntry => ({
  profile: 'id-jag',
  issuer,
  jwks: { keys: [idpJwk] },
  subjectPrefix: 'acme:',
  ...fields,
});

async function serverWith(auth: Record<string, unknown>) {
  const agent = {
    clientId: AGENT,
    clientSecret: AGENT_SECRET,
    tokenEndpointAuthMethod: 'client_secret_post',
    grantTypes: [JWT_BEARER_GRANT_TYPE],
  };
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    auth: {
      mode: 'local',
      local: { issuer: ISSUER },
      dcr: { clients: [{ clientId: BROWSER_CLIENT, redirectUris: [REDIRECT_URI] }, agent] },
      ...auth,
    } as unknown as AuthConfig,
    authorities: { claimsMapping: { tenantId: 'tenant' } },
  });
  servers.push(server);
  return server;
}

async function redeem(server: TestFetchServer, claims: Record<string, unknown> = {}) {
  const assertion = await sign(
    { iss: ACME, sub: 'U1', aud: ISSUER, jti: `jti-${Math.random()}`, client_id: AGENT, ...claims },
    'oauth-id-jag+jwt',
  );
  const response = await postForm(
    server.handler,
    '/oauth/token',
    { grant_type: JWT_BEARER_GRANT_TYPE, assertion, client_id: AGENT, client_secret: AGENT_SECRET },
    HOST,
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const call = async (server: TestFetchServer, tool: string, body: Record<string, unknown>) =>
  callToolWithToken(server.handler, tool, String(body['access_token']), HOST);

/** Dana signs in with a browser: on the login page, and at the provider when there is one. */
async function signIn(server: TestFetchServer): Promise<Record<string, unknown>> {
  const scope = server.instance.getScopes()[0] as Scope;
  const browser = new CookieJar();
  const authorize = authorizePath({ client_id: BROWSER_CLIENT, redirect_uri: REDIRECT_URI, scope: 'openid' });
  let page = await httpGet(server.handler, authorize, HOST, {}, browser);
  if (page.status === 200) {
    const form = {
      pending_auth_id: inputValue(await page.text(), 'pending_auth_id') ?? '',
      email: 'dana@desk.example',
    };
    const isFederated = (scope.auth.options as { providers?: unknown[] }).providers !== undefined;
    const fields = isFederated ? { ...form, federated: 'true', providers: 'login' } : form;
    page = await postForm(server.handler, '/oauth/callback', fields, HOST, {}, browser);
  }
  if ((page.headers.get('location') ?? '').startsWith(LOGIN)) {
    const state = redirectParams(page).get('state') ?? '';
    page = await runProviderCallback(scope, 'login', { code: 'login-code', state }, HOST, undefined, browser);
    if (page.status === 200) page = await approveClient(scope, page, HOST, browser);
  }
  const code = redirectParams(page).get('code') ?? '';
  return (await exchangeCode(server.handler, { code, clientId: BROWSER_CLIENT, redirectUri: REDIRECT_URI }, HOST)).body;
}

const PROVIDER = {
  id: 'login',
  issuer: LOGIN,
  authorizeUrl: `${LOGIN}/authorize`,
  tokenUrl: `${LOGIN}/token`,
  userInfoEndpoint: `${LOGIN}/userinfo`,
  clientId: 'desk-upstream',
};

describe('the user assertionGrants.resolvePerson names', () => {
  const signInWith = (claims: Record<string, unknown> = {}) => ({
    authenticate: async () => ({ ok: true, sub: 'desk-dana', claims }),
  });

  const remoteWith = (providerConfig: Record<string, unknown> = {}) => ({
    mode: 'remote',
    provider: LOGIN,
    clientId: 'desk-upstream',
    clientSecret: 'upstream-test-value',
    providerConfig: { id: 'login', discoveryEnabled: false, jwks: { keys: [idpJwk] }, ...providerConfig },
  });

  // The options are made in the test: the provider's keys are there only then
  it.each<[string, () => Record<string, unknown>, Record<string, unknown>]>([
    ['their login on the page', () => signInWith(), { sub: 'desk-dana' }],
    [
      'their login in a tenant',
      () => ({ ...signInWith({ org: 'acme' }), tenant: 'org' }),
      { sub: 'desk-dana', tenant: 'acme' },
    ],
    ['their sign-in at one of several providers', () => ({ providers: [PROVIDER] }), { sub: 'dana', issuer: LOGIN }],
    ["their sign-in at remote mode's provider", () => remoteWith(), { sub: 'dana' }],
    [
      'their sign-in at a provider that names them with one of its additionalIssuers',
      () => remoteWith({ additionalIssuers: [LOGIN_TENANT] }),
      { sub: 'dana', issuer: LOGIN_TENANT },
    ],
    [
      'their sign-in at a provider with verifyIssuer: false',
      () => remoteWith({ verifyIssuer: false }),
      { sub: 'dana', issuer: LOGIN_TENANT },
    ],
  ])('is the same caller as in %s', async (_case, auth, person) => {
    idTokenIssuer = String(person['issuer'] ?? LOGIN);
    const named = await serverWith({
      ...auth(),
      assertionGrants: { issuers: [entryOf(ACME)], resolvePerson: () => person },
    });

    const signedIn = await call(named, 'kept_under', await signIn(named));
    const asserted = await call(named, 'kept_under', (await redeem(named)).body);

    expect(signedIn).toMatchObject({ status: 200, result: { caller: { sub: person['sub'] } } });
    expect(asserted.result).toEqual(signedIn.result);
  });

  it("is this server's own user, not one of its only provider, when the answer names no issuer", async () => {
    const server = await serverWith({
      providers: [PROVIDER],
      assertionGrants: { issuers: [entryOf(ACME)], resolvePerson: () => ({ sub: 'dana' }) },
    });
    const signedIn = await call(server, 'kept_under', await signIn(server));
    const asserted = await call(server, 'kept_under', (await redeem(server)).body);

    expect(signedIn.result?.['caller']).toMatchObject({ sub: 'dana', issuer: LOGIN });
    expect(asserted.result?.['caller']).toMatchObject({ sub: 'dana' });
    for (const [store, key] of Object.entries(signedIn.result ?? {})) {
      expect(asserted.result?.[store]).not.toEqual(key);
    }
  });

  it('is refused with an issuer no provider names people with', async () => {
    for (const [auth, issuer] of [
      [{ providers: [PROVIDER] }, LOGIN_TENANT],
      [remoteWith(), LOGIN_TENANT],
      [remoteWith({ verifyIssuer: false }), 'http://login.example.com'],
      [remoteWith({ verifyIssuer: false }), 'login'],
    ] as const) {
      const resolvePerson = () => ({ sub: 'dana', issuer });
      const server = await serverWith({ ...auth, assertionGrants: { issuers: [entryOf(ACME)], resolvePerson } });
      expect(await redeem(server)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    }
  });

  it('is the user of a provider without an issuer, however the answer spells its token endpoint', async () => {
    const tokenUrl = `${LOGIN}/token/`;
    for (const issuer of [tokenUrl, `${LOGIN}/token`]) {
      const server = await serverWith({
        providers: [{ ...PROVIDER, issuer: undefined, tokenUrl }],
        assertionGrants: { issuers: [entryOf(ACME)], resolvePerson: () => ({ sub: 'dana', issuer }) },
      });
      const signedIn = await call(server, 'kept_under', await signIn(server));
      const asserted = await call(server, 'kept_under', (await redeem(server)).body);
      expect(signedIn.result?.['caller']).toMatchObject({ sub: 'dana', issuer: tokenUrl });
      expect(asserted.result).toEqual(signedIn.result);
    }
  });

  it('gets no token for a tenant auth.issuerTenants does not list for their provider', async () => {
    const tenants = ['acme', 'globex'];
    const server = await serverWith({
      providers: [PROVIDER],
      tenant: 'tenant',
      issuerTenants: { [LOGIN]: ['acme'] },
      assertionGrants: {
        issuers: [entryOf(ACME)],
        resolvePerson: () => ({ sub: 'dana', issuer: LOGIN, tenant: tenants.shift() }),
      },
    });
    const listed = await redeem(server);
    expect((await call(server, 'whoami', listed.body)).result).toMatchObject({ tenant: 'acme' });
    expect(await redeem(server)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });

  it("is in the entry's tenant when the provider they sign in through issued the ID-JAG, and in no other", async () => {
    const entry = entryOf(LOGIN, { tenants: ['acme'], organization: 'acme' });
    const tenants = ['acme', 'globex'];
    const server = await serverWith({
      providers: [PROVIDER],
      tenant: 'tenant',
      tenantRequired: false,
      assertionGrants: {
        issuers: [],
        resolveIssuer: () => entry,
        resolvePerson: () => ({ sub: 'dana', issuer: LOGIN, tenant: tenants.shift() }),
      },
    });
    const { body } = await redeem(server, { iss: LOGIN });
    expect((await call(server, 'whoami', body)).result).toEqual({ sub: 'dana', tenant: 'acme' });
    expect(await redeem(server, { iss: LOGIN })).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });

  it('is nobody without an answer: the person shares no key with the user of the same name', async () => {
    const auth = { ...signInWith(), assertionGrants: { issuers: [entryOf(ACME, { subjectPrefix: '' })] } };
    const server = await serverWith(auth);

    const own = await call(server, 'kept_under', await signIn(server));
    const theirs = await call(server, 'kept_under', (await redeem(server, { sub: 'desk-dana' })).body);

    expect(theirs.result?.['caller']).toMatchObject({ sub: 'desk-dana' });
    for (const [store, key] of Object.entries(own.result ?? {})) expect(theirs.result?.[store]).not.toEqual(key);
  });

  it('gives a person without an account access_denied', async () => {
    const server = await serverWith({ assertionGrants: { issuers: [entryOf(ACME)], resolvePerson: () => false } });
    expect(await redeem(server)).toEqual({
      status: 400,
      body: { error: 'access_denied', error_description: 'Access to this server was denied' },
    });
  });

  it('loses their token with the entry it was issued under', async () => {
    let known: IdJagGrantEntry | undefined = entryOf(ACME);
    const clock = fakeDate();
    const server = await serverWith({
      assertionGrants: { issuers: [], resolveIssuer: () => known, resolvePerson: () => ({ sub: 'desk-dana' }) },
    });
    const { body } = await redeem(server);
    expect((await call(server, 'whoami', body)).result).toEqual({ sub: 'desk-dana', tenant: null });

    known = undefined;
    clock.advance(60_000);
    expect((await call(server, 'whoami', body)).status).toBe(401);
  });
});

/** Time that only `Date` follows, so nothing that waits is held up. */
function fakeDate() {
  const real = ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate'] as const;
  jest.useFakeTimers({ doNotFake: [...real, 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  return { advance: (ms: number) => jest.setSystemTime(Date.now() + ms) };
}

describe('the customers assertionGrants.resolveIssuer knows', () => {
  const customers = () =>
    new Map([
      [ACME, entryOf(ACME, { tenant: 'acme', organization: 'acme' })],
      [GLOBEX, entryOf(GLOBEX, { subjectPrefix: 'globex:', tenant: 'globex', organization: 'globex' })],
    ]);
  const serverFor = (resolveIssuer: unknown) =>
    serverWith({ tenant: 'tenant', assertionGrants: { issuers: [], resolveIssuer } });

  it('are served in their own tenants, for tools and their rules', async () => {
    const stored = customers();
    const server = await serverFor(async (issuer: string) => stored.get(issuer));

    const acme = await redeem(server);
    const globex = await redeem(server, { iss: GLOBEX });

    expect((await call(server, 'whoami', acme.body)).result).toEqual({ sub: 'acme:U1', tenant: 'acme' });
    expect((await call(server, 'whoami', globex.body)).result).toEqual({ sub: 'globex:U1', tenant: 'globex' });
    expect((await call(server, 'acme_only', acme.body)).result).toEqual({ served: true });
    expect((await call(server, 'acme_only', globex.body)).result).toBeUndefined();
  });

  it('are in the tenant their ID-JAG names from the list of the entry, on a server with auth.tenant', async () => {
    const resolveIssuer = () => entryOf(ACME, { tenants: ['acme'], organization: 'acme' });
    const server = await serverFor(resolveIssuer);
    const { body } = await redeem(server, { tenant: 'acme' });
    expect((await call(server, 'acme_only', body)).result).toEqual({ served: true });

    const without = await serverWith({ assertionGrants: { issuers: [], resolveIssuer } });
    expect(await redeem(without, { tenant: 'acme' })).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });

  it('list the tenants of the tokens issued under their entry, and no others', async () => {
    const stored = customers();
    const server = await serverFor(async (issuer: string) => stored.get(issuer));
    const { body } = await redeem(server);
    const auth = server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth;

    const claims = decodeJwtPayload(String(body['access_token']));
    expect(auth.tenantOptionsOf(claims)).toEqual(auth.tenantOptionsWith(stored.get(ACME)));
    expect(auth.tenantOptionsOf(claims)).toMatchObject({ assertionGrants: { issuers: [stored.get(ACME)] } });
    expect(auth.tenantOptionsOf({ sub: 'dana', iss: ACME })).toBe(auth.options);
  });

  it('are asked for once a minute, not at each request', async () => {
    const stored = customers();
    const resolveIssuer = jest.fn(async (issuer: string) => stored.get(issuer));
    const server = await serverFor(resolveIssuer);

    const { body } = await redeem(server);
    await Promise.all(Array.from({ length: 5 }, () => call(server, 'whoami', body)));

    expect(resolveIssuer.mock.calls).toEqual([[ACME]]);
  });

  it('end within a minute after they were removed, and alone', async () => {
    const stored = customers();
    const clock = fakeDate();
    const server = await serverFor(async (issuer: string) => stored.get(issuer));
    const [acme, globex] = [await redeem(server), await redeem(server, { iss: GLOBEX })];

    stored.delete(ACME);
    clock.advance(60_000);

    const ended = await call(server, 'whoami', acme.body);
    expect(ended.status).toBe(401);
    expect(ended.wwwAuthenticate).toContain('was changed or removed');
    expect(await redeem(server)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect((await call(server, 'whoami', globex.body)).status).toBe(200);
  });

  it('are refused while the host cannot say whether it knows them', async () => {
    const stored = customers();
    let fails = false;
    const clock = fakeDate();
    const server = await serverFor(async (issuer: string) => {
      if (fails) throw new Error('database down');
      return stored.get(issuer);
    });
    const { body } = await redeem(server);

    fails = true;
    clock.advance(60_000);
    const unchecked = await call(server, 'whoami', body);
    expect(unchecked.status).toBe(401);
    expect(unchecked.wwwAuthenticate).toContain('could not be checked');
    const headers = { authorization: `Bearer ${String(body['access_token'])}` };
    const userinfo = await httpGet(server.handler, '/oauth/userinfo', HOST, headers);
    expect(await userinfo.json()).toEqual({
      error: 'invalid_token',
      error_description: 'The identity provider entry of this token could not be checked',
    });
    expect(await redeem(server)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });

    fails = false;
    expect((await call(server, 'whoami', body)).status).toBe(200);
  });

  it('are asked for by 600 requests a minute at most for each address', async () => {
    const server = await serverWith({ assertionGrants: { issuers: [], resolveIssuer: () => undefined } });
    // One instant, so the limiter never blends in a previous minute's count
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      for (let index = 0; index < 600; index++) expect((await redeem(server)).status).toBe(400);
      expect((await redeem(server)).status).toBe(429);
    } finally {
      clock.mockRestore();
    }
  });

  it('are announced: the metadata lists the grant and the ID-JAG profile', async () => {
    const server = await serverFor(() => undefined);
    const metadata = await httpGet(server.handler, '/.well-known/oauth-authorization-server', HOST);
    expect(await metadata.json()).toMatchObject({
      grant_types_supported: expect.arrayContaining([JWT_BEARER_GRANT_TYPE]),
      authorization_grant_profiles_supported: [ID_JAG_GRANT_PROFILE],
    });
  });

  it('need no entry of their own to start with, but the server needs one of the two', async () => {
    await expect(serverWith({ assertionGrants: { issuers: [] } })).rejects.toThrow(/issuers/);
    const resolvePerson = () => undefined;
    const wag = { profile: 'wag', id: 'a', issuer: ACME, jwks: { keys: [idpJwk] } };
    await expect(serverWith({ assertionGrants: { issuers: [wag], resolvePerson } })).rejects.toThrow(/resolvePerson/);
  });
});
