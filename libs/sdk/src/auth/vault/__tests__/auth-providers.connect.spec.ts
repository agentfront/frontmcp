/**
 * The connect page of an `authProvidersVault` provider that declares `connect` (#1631): a tool that needs the
 * credential answers with a link signed for the caller, which works once, in transparent and remote mode. Driven over
 * the fetch handler, as an MCP client and the user's browser would.
 */
import 'reflect-metadata';

import { SignJWT } from 'jose';

import { browserSigninCookieName, browserSigninCookieValue, type CredentialProviderConfig } from '@frontmcp/auth';
import { MemoryStorageAdapter } from '@frontmcp/utils';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
  type JsonRpcMessage,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { CookieJar, disposeServers, httpGet, postForm } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';
import { type LocalPrimaryAuth } from '../../instances/instance.local-primary-auth';

@Tool({ name: 'crm_contact', inputSchema: {}, authProviders: ['crm'] })
class CrmContactTool extends ToolContext {
  async execute() {
    const resolved = await this.authProviders.get('crm');
    const key = resolved?.credential.type === 'api_key' ? resolved.credential.key : '';
    return { keyEndsWith: key.slice(-4) };
  }
}

@Tool({ name: 'token_contact', inputSchema: {}, authProviders: ['token'] })
class TokenContactTool extends ToolContext {
  async execute() {
    const resolved = await this.authProviders.get('token');
    const key = resolved?.credential.type === 'api_key' ? resolved.credential.key : '';
    return { keyEndsWith: key.slice(-4) };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [CrmContactTool] })
class DeskApp {}

@App({ id: 'tokens', name: 'Tokens', tools: [TokenContactTool] })
class TokensApp {}

const HOST = 'desk.example.com';
const RESOURCE = `http://${HOST}`;
const SECRET = 'c'.repeat(64);

const crm: CredentialProviderConfig = {
  name: 'crm',
  scope: 'user',
  loading: 'lazy',
  factory: async () => null,
  connect: {
    label: 'CRM API key',
    verify: async ({ value }) =>
      value.startsWith('crm_')
        ? { ok: true, credential: { type: 'api_key', key: value, headerName: 'X-Api-Key' } }
        : { ok: false, message: "That isn't a CRM API key." },
  },
};

type AuthConfig = NonNullable<FrontMcpConfigInput['auth']>;

const servers: TestFetchServer[] = [];
const savedSecrets = { JWT_SECRET: process.env['JWT_SECRET'], VAULT_SECRET: process.env['VAULT_SECRET'] };

beforeAll(() => {
  process.env['JWT_SECRET'] = SECRET;
  delete process.env['VAULT_SECRET'];
});

afterAll(async () => {
  await disposeServers(servers);
  for (const [name, value] of Object.entries(savedSecrets)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

async function serverWith(
  auth: AuthConfig,
  provider = crm,
  storage?: MemoryStorageAdapter,
  app: typeof DeskApp = DeskApp,
): Promise<TestFetchServer> {
  const server = await createTestFetchServer({
    info: { name: 'desk-connect', version: '1.0.0' },
    apps: [app],
    auth,
    authProvidersVault: { providers: [provider], ...(storage && { storage: { adapter: storage } }) },
  });
  servers.push(server);
  return server;
}

async function callContact(
  server: TestFetchServer,
  token: string,
  tool = 'crm_contact',
  path = '/',
): Promise<JsonRpcMessage> {
  const { message } = await rpc20260728(
    server.handler,
    'tools/call',
    { name: tool, arguments: {} },
    { path, headers: { host: HOST, authorization: `Bearer ${token}` } },
  );
  return message;
}

/** The link a refused call carries, as a path and query on the server. */
async function connectPathFrom(
  server: TestFetchServer,
  token: string,
  tool = 'crm_contact',
  path = '/',
): Promise<string> {
  const message = await callContact(server, token, tool, path);
  expect(message.error?.code).toBe(-32001);
  const authUrl = String((message.error?.data as { authUrl?: unknown }).authUrl);
  expect(authUrl.startsWith(`${RESOURCE}/oauth/connect?token=`)).toBe(true);
  return authUrl.slice(RESOURCE.length);
}

async function submit(server: TestFetchServer, connectPath: string, value: string): Promise<string> {
  const token = new URLSearchParams(connectPath.split('?')[1]).get('token') ?? '';
  const response = await postForm(server.handler, '/oauth/connect', { token, value }, HOST);
  return response.text();
}

describe.each([
  [
    'transparent',
    async () => {
      const issuer: TestJwtIssuer = await createTestJwtIssuer();
      const server = await serverWith({
        mode: 'transparent',
        provider: issuer.issuer,
        providerConfig: { jwks: issuer.jwks },
        expectedAudience: RESOURCE,
      } as AuthConfig);
      return { server, tokenFor: (sub: string) => issuer.sign({ aud: RESOURCE }, sub) };
    },
  ],
  [
    'remote',
    async () => {
      const server = await serverWith({
        mode: 'remote',
        provider: 'https://idp.example.com',
        clientId: 'desk-upstream',
        clientSecret: 'upstream-secret',
        expectedAudience: RESOURCE,
      } as AuthConfig);
      const auth = server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth;
      const tokenFor = (sub: string) =>
        new SignJWT({ sub, scope: 'openid' })
          .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
          .setIssuer(auth.issuer)
          .setAudience(RESOURCE)
          .setIssuedAt()
          .setExpirationTime('10m')
          .sign(new TextEncoder().encode(SECRET));
      return { server, tokenFor };
    },
  ],
])('the connect page of an authProvidersVault provider in %s mode', (_mode, start) => {
  let server: TestFetchServer;
  let tokenFor: (sub: string) => Promise<string>;

  beforeAll(async () => {
    ({ server, tokenFor } = await start());
  });

  it('is linked from the refused call, keeps what the user enters, and the call then runs', async () => {
    const alice = await tokenFor('alice');
    const connectPath = await connectPathFrom(server, alice);

    const page = await httpGet(server.handler, connectPath, HOST);
    const pageHtml = await page.text();
    const refused = await submit(server, connectPath, 'not-a-key');
    const accepted = await submit(server, connectPath, 'crm_alice_7Kd2');

    expect(page.status).toBe(200);
    expect(pageHtml).toContain('CRM API key');
    expect(refused).toContain('That isn&#39;t a CRM API key.');
    expect(accepted).toContain('&quot;crm&quot; is now connected');
    expect((await callContact(server, alice)).result?.['structuredContent']).toEqual({ keyEndsWith: '7Kd2' });
  });

  it('works once', async () => {
    const connectPath = await connectPathFrom(server, await tokenFor('bob'));
    await submit(server, connectPath, 'crm_bob_first');

    expect(await submit(server, connectPath, 'crm_bob_again')).toContain('This connect link was already used');
    expect((await callContact(server, await tokenFor('bob'))).result?.['structuredContent']).toEqual({
      keyEndsWith: 'irst',
    });
  });

  it('names the account it connects the credential for', async () => {
    const connectPath = await connectPathFrom(server, await tokenFor('frank'));

    expect(await (await httpGet(server.handler, connectPath, HOST)).text()).toContain('For frank');
  });

  it('stops taking values after five tries, even a right one', async () => {
    const connectPath = await connectPathFrom(server, await tokenFor('grace'));
    for (let attempt = 1; attempt <= 5; attempt++) await submit(server, connectPath, `wrong-${attempt}`);

    expect(await submit(server, connectPath, 'crm_grace_right')).toContain('tried too many times');
    expect((await callContact(server, await tokenFor('grace'))).error?.code).toBe(-32001);
  });

  it('keeps the credential for the caller it was made for, never another', async () => {
    const connectPath = await connectPathFrom(server, await tokenFor('carol'));
    await submit(server, connectPath, 'crm_carol_c4r0');

    expect((await callContact(server, await tokenFor('dave'))).error?.code).toBe(-32001);
  });

  it('refuses a link whose token was changed', async () => {
    const connectPath = await connectPathFrom(server, await tokenFor('erin'));

    const response = await httpGet(server.handler, `${connectPath.slice(0, -4)}AAAA`, HOST);

    expect(response.status).toBe(400);
    expect(await response.text()).toContain('invalid_token');
  });
});

describe('the connect page of a provider in transparent mode', () => {
  let issuer: TestJwtIssuer;
  const transparent = () =>
    ({
      mode: 'transparent',
      provider: issuer.issuer,
      providerConfig: { jwks: issuer.jwks },
      expectedAudience: RESOURCE,
    }) as AuthConfig;
  const tokenFor = (sub: string) => issuer.sign({ aud: RESOURCE }, sub);

  beforeAll(async () => {
    issuer = await createTestJwtIssuer();
  });

  it('keeps what the user enters for a provider named as a field of the page, such as token', async () => {
    const server = await serverWith(transparent(), { ...crm, name: 'token' }, undefined, TokensApp);
    const connectPath = await connectPathFrom(server, await tokenFor('henry'), 'token_contact');

    expect(await submit(server, connectPath, 'crm_henry_h3nr')).toContain('&quot;token&quot; is now connected');
    expect((await callContact(server, await tokenFor('henry'), 'token_contact')).result?.['structuredContent']).toEqual(
      { keyEndsWith: 'h3nr' },
    );
  });

  it('refuses a value when connect.verify throws before it returns a promise', async () => {
    const throwing = {
      ...crm,
      connect: {
        verify: (() => {
          throw new Error('verifier misconfigured');
        }) as unknown as NonNullable<CredentialProviderConfig['connect']>['verify'],
      },
    };
    const server = await serverWith(transparent(), throwing);
    const connectPath = await connectPathFrom(server, await tokenFor('ivan'));

    expect(await submit(server, connectPath, 'crm_ivan_1van')).toContain('Could not connect. Please try again.');
  });

  it('keeps nothing when the link expires while connect.verify checks the value', async () => {
    const realNow = Date.now;
    const slow = {
      ...crm,
      connect: {
        verify: async ({ value }: { value: string }) => {
          const later = realNow() + 11 * 60_000;
          jest.spyOn(Date, 'now').mockImplementation(() => later);
          return { ok: true as const, credential: { type: 'api_key' as const, key: value, headerName: 'X-Api-Key' } };
        },
      },
    };
    const server = await serverWith(transparent(), slow);
    const connectPath = await connectPathFrom(server, await tokenFor('judy'));

    const answer = await submit(server, connectPath, 'crm_judy_jud1');
    jest.restoreAllMocks();

    expect(answer).toContain('This connect link expired');
    expect((await callContact(server, await tokenFor('judy'))).error?.code).toBe(-32001);
  });
});

describe('a credential kept through the connect page', () => {
  it('is kept until it is revoked, not for cacheTtl', async () => {
    const issuer = await createTestJwtIssuer();
    const storage = new MemoryStorageAdapter({ enableSweeper: false });
    const writes = jest.spyOn(storage, 'set');
    const server = await serverWith(
      {
        mode: 'transparent',
        provider: issuer.issuer,
        providerConfig: { jwks: issuer.jwks },
        expectedAudience: RESOURCE,
      } as AuthConfig,
      { ...crm, cacheTtl: 1_000 },
      storage,
    );

    await submit(server, await connectPathFrom(server, await issuer.sign({ aud: RESOURCE }, 'alice')), 'crm_kept');

    const credentialWrite = writes.mock.calls.find(([key]) => /^authproviders:user:[0-9a-f]+:crm$/.test(key));
    expect(credentialWrite).toBeDefined();
    expect(credentialWrite?.[2]).toBeUndefined();
  });
});

describe('a provider without connect', () => {
  it('answers a refused call with no link in transparent mode, as before', async () => {
    const issuer = await createTestJwtIssuer();
    const server = await serverWith(
      {
        mode: 'transparent',
        provider: issuer.issuer,
        providerConfig: { jwks: issuer.jwks },
        expectedAudience: RESOURCE,
      } as AuthConfig,
      { ...crm, connect: undefined },
    );

    const message = await callContact(server, await issuer.sign({ aud: RESOURCE }, 'alice'));

    expect(message.error?.code).toBe(-32001);
    expect(message.error?.data).not.toHaveProperty('authUrl');
    expect((await httpGet(server.handler, '/oauth/connect?token=x', HOST)).status).toBe(404);
  });
});

describe('connect on a provider whose scope is not user', () => {
  it('stops the server from starting', async () => {
    await expect(
      createTestFetchServer({
        info: { name: 'desk-connect', version: '1.0.0' },
        apps: [DeskApp],
        authProvidersVault: { providers: [{ ...crm, scope: 'session' }] },
      }),
    ).rejects.toThrow(/connect is for a provider whose scope is user/);
  });
});

describe('the connect link of a server with an entry path', () => {
  it('opens at the root, where the page is, and its form goes there too', async () => {
    const issuer = await createTestJwtIssuer();
    const server = await createTestFetchServer({
      info: { name: 'desk-entry-path', version: '1.0.0' },
      apps: [DeskApp],
      http: { entryPath: '/mcp' },
      auth: {
        mode: 'transparent',
        provider: issuer.issuer,
        providerConfig: { jwks: issuer.jwks },
        expectedAudience: RESOURCE,
      } as AuthConfig,
      authProvidersVault: { providers: [crm] },
    });
    servers.push(server);

    const token = await issuer.sign({ aud: RESOURCE }, 'alice');
    const connectPath = await connectPathFrom(server, token, 'crm_contact', '/mcp');

    const page = await httpGet(server.handler, connectPath, HOST);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('action="/oauth/connect"');
  });
});

describe('auth.connect.requireSignedInBrowser', () => {
  const remote = {
    mode: 'remote',
    provider: 'https://idp.example.com',
    clientId: 'desk-upstream',
    clientSecret: 'upstream-secret',
    expectedAudience: RESOURCE,
  };
  const authOf = (server: TestFetchServer) => server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth;

  it('opens a link in the browser its user signed in with, and in no other', async () => {
    const server = await serverWith({ ...remote, connect: { requireSignedInBrowser: true } } as AuthConfig);
    const auth = authOf(server);
    const token = await auth.signAccessToken({ sub: 'alice' }, ['openid'], RESOURCE, undefined, auth.issuer);
    const connectPath = await connectPathFrom(server, token);
    const cookieOf = (sub: string) => `${browserSigninCookieName()}=${browserSigninCookieValue([], sub, SECRET)}`;
    const openWith = (cookie: string) => httpGet(server.handler, connectPath, HOST, { cookie }, new CookieJar());

    expect((await openWith(cookieOf('alice'))).status).toBe(200);
    expect((await openWith(cookieOf('bob'))).status).toBe(403);
    const refused = await openWith('');
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain('signed_in_browser_required');
  });

  it('is named once by a server that makes links and does not set it', async () => {
    const auth = authOf(await serverWith(remote as AuthConfig));
    const decided = authOf(await serverWith({ ...remote, connect: { requireSignedInBrowser: false } } as AuthConfig));

    expect(auth).toHaveProperty('notedUnboundConnectLinks', true);
    expect(decided).toHaveProperty('notedUnboundConnectLinks', false);
  });
});
