/**
 * The connect page of an `authProvidersVault` provider that declares `connect` (#1631): a tool that needs the
 * credential answers with a link signed for the caller, which works once, in transparent and remote mode. Driven over
 * the fetch handler, as an MCP client and the user's browser would.
 */
import 'reflect-metadata';

import { SignJWT } from 'jose';

import {
  browserSigninCookieValue,
  credentialUserOwner,
  issuerTenantSubjectKey,
  qualifiedUser,
  type CredentialProviderConfig,
  type CredentialUseEvent,
} from '@frontmcp/auth';
import { MemoryStorageAdapter } from '@frontmcp/utils';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
  type JsonRpcMessage,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { codeInputName, disposeServers, httpGet, postForm } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';
import type { FrontMcpContext } from '../../../context/frontmcp-context';
import { type LocalPrimaryAuth } from '../../instances/instance.local-primary-auth';
import { clientAsksByFormElicitation, connectCodePromptOf, showConfirmationCode } from '../auth-providers.connect';
import { CREDENTIAL_CHANGES } from '../credential-changes';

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
const SERVER_NAME = 'desk-connect';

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

/** For the suites on what the page does with a value, whichever mode serves it. */
const WITHOUT_CODE = { confirmationCode: false };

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
  extra: Partial<FrontMcpConfigInput> & { confirmationCode?: boolean } = {},
): Promise<TestFetchServer> {
  const { confirmationCode, ...config } = extra;
  const server = await createTestFetchServer({
    info: { name: SERVER_NAME, version: '1.0.0' },
    apps: [app],
    auth,
    authProvidersVault: {
      providers: [provider],
      ...(storage && { storage: { adapter: storage } }),
      ...(confirmationCode !== undefined && { confirmationCode }),
    },
    ...config,
  });
  servers.push(server);
  return server;
}

async function callContact(server: TestFetchServer, token: string, tool = 'crm_contact'): Promise<JsonRpcMessage> {
  const { message } = await rpc20260728(
    server.handler,
    'tools/call',
    { name: tool, arguments: {} },
    { headers: { host: HOST, authorization: `Bearer ${token}` } },
  );
  return message;
}

/** The link a refused call carries, as a path and query on the server. */
async function connectPathFrom(server: TestFetchServer, token: string, tool = 'crm_contact'): Promise<string> {
  const message = await callContact(server, token, tool);
  // An isError result naming the connect page for the model (#1704 D4)
  expect(message.result?.['isError']).toBe(true);
  const authUrl = String((message.result?.['_meta'] as { authUrl?: unknown }).authUrl);
  expect(authUrl.startsWith(`${RESOURCE}/oauth/connect?token=`)).toBe(true);
  return authUrl.slice(RESOURCE.length);
}

async function submit(
  server: TestFetchServer,
  connectPath: string,
  value: string,
  browser: Record<string, string> = {},
  confirmationCode?: string,
): Promise<string> {
  const token = new URLSearchParams(connectPath.split('?')[1]).get('token') ?? '';
  const form: Record<string, string> = { token, value };
  if (confirmationCode !== undefined) {
    const page = await (await httpGet(server.handler, connectPath, HOST, browser)).text();
    form[codeInputName(page) ?? ''] = confirmationCode;
  }
  const response = await postForm(server.handler, '/oauth/connect', form, HOST, browser);
  return response.text();
}

/** The `Cookie` header of a browser that signed in to a local or remote server as `subs` (#1694). */
function signedInBrowser(server: TestFetchServer, ...subs: string[]): Record<string, string> {
  const auth = server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth;
  const ownerOf = (sub: string) => credentialUserOwner({ sub, principalIssuer: auth.userStoreIssuer });
  const signinOf = (sub: string) => {
    const owner = ownerOf(sub);
    const exp = Date.now() + 60_000;
    const names = typeof owner === 'string' ? { sub } : { sub, qualified: owner.qualified };
    return { ...names, server: SERVER_NAME, exp };
  };
  let value = '';
  for (const sub of subs) {
    const earlier = subs.slice(0, subs.indexOf(sub)).map(signinOf);
    value = browserSigninCookieValue(earlier, ownerOf(sub), auth.signingSecret, Date.now(), SERVER_NAME);
  }
  return { cookie: `frontmcp_browser=${value}` };
}

function remoteMode(extra: Partial<AuthConfig> = {}): AuthConfig {
  return {
    mode: 'remote',
    provider: 'https://idp.example.com',
    clientId: 'desk-upstream',
    clientSecret: 'upstream-secret',
    expectedAudience: RESOURCE,
    // The stand-in provider serves no metadata: keep the 1.x appended endpoints (BC2-024)
    providerConfig: { discoveryEnabled: false },
    ...extra,
  } as AuthConfig;
}

function remoteTokenFor(server: TestFetchServer): (sub: string) => Promise<string> {
  const auth = server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth;
  return (sub) =>
    new SignJWT({ sub, scope: 'openid', frontmcp_server: SERVER_NAME })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(auth.issuer)
      .setAudience(RESOURCE)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(new TextEncoder().encode(SECRET));
}

describe.each([
  [
    'transparent',
    async () => {
      const issuer: TestJwtIssuer = await createTestJwtIssuer();
      const auth = {
        mode: 'transparent',
        provider: issuer.issuer,
        providerConfig: { jwks: issuer.jwks },
        expectedAudience: RESOURCE,
      } as AuthConfig;
      const server = await serverWith(auth, crm, undefined, DeskApp, WITHOUT_CODE);
      return { server, tokenFor: (sub: string) => issuer.sign({ aud: RESOURCE }, sub), browserOf: () => ({}) };
    },
  ],
  [
    'remote',
    async () => {
      const server = await serverWith(remoteMode());
      return { server, tokenFor: remoteTokenFor(server), browserOf: (sub: string) => signedInBrowser(server, sub) };
    },
  ],
])('the connect page of an authProvidersVault provider in %s mode', (_mode, start) => {
  let server: TestFetchServer;
  let tokenFor: (sub: string) => Promise<string>;
  let browserOf: (sub: string) => Record<string, string>;

  beforeAll(async () => {
    ({ server, tokenFor, browserOf } = await start());
  });

  it('is linked from the refused call, keeps what the user enters, and the call then runs', async () => {
    const alice = await tokenFor('alice');
    const connectPath = await connectPathFrom(server, alice);

    const page = await httpGet(server.handler, connectPath, HOST, browserOf('alice'));
    const pageHtml = await page.text();
    const refused = await submit(server, connectPath, 'not-a-key', browserOf('alice'));
    const accepted = await submit(server, connectPath, 'crm_alice_7Kd2', browserOf('alice'));

    expect(page.status).toBe(200);
    expect(pageHtml).toContain('CRM API key');
    expect(refused).toContain('That isn&#39;t a CRM API key.');
    expect(accepted).toContain('&quot;crm&quot; is now connected');
    expect((await callContact(server, alice)).result?.['structuredContent']).toEqual({ keyEndsWith: '7Kd2' });
  });

  it('works once', async () => {
    const connectPath = await connectPathFrom(server, await tokenFor('bob'));
    await submit(server, connectPath, 'crm_bob_first', browserOf('bob'));

    expect(await submit(server, connectPath, 'crm_bob_again', browserOf('bob'))).toContain(
      'This connect link was already used',
    );
    expect((await callContact(server, await tokenFor('bob'))).result?.['structuredContent']).toEqual({
      keyEndsWith: 'irst',
    });
  });

  it('names the account it connects the credential for', async () => {
    const connectPath = await connectPathFrom(server, await tokenFor('frank'));

    expect(await (await httpGet(server.handler, connectPath, HOST, browserOf('frank'))).text()).toContain('For frank');
  });

  it('stops taking values after five tries, even a right one', async () => {
    const connectPath = await connectPathFrom(server, await tokenFor('grace'));
    for (let attempt = 1; attempt <= 5; attempt++) {
      await submit(server, connectPath, `wrong-${attempt}`, browserOf('grace'));
    }

    expect(await submit(server, connectPath, 'crm_grace_right', browserOf('grace'))).toContain('tried too many times');
    expect((await callContact(server, await tokenFor('grace'))).result?.['isError']).toBe(true);
  });

  it('keeps the credential for the caller it was made for, never another', async () => {
    const connectPath = await connectPathFrom(server, await tokenFor('carol'));
    await submit(server, connectPath, 'crm_carol_c4r0', browserOf('carol'));

    expect((await callContact(server, await tokenFor('dave'))).result?.['isError']).toBe(true);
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
    const server = await serverWith(transparent(), { ...crm, name: 'token' }, undefined, TokensApp, WITHOUT_CODE);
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
    const server = await serverWith(transparent(), throwing, undefined, DeskApp, WITHOUT_CODE);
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
    const server = await serverWith(transparent(), slow, undefined, DeskApp, WITHOUT_CODE);
    const connectPath = await connectPathFrom(server, await tokenFor('judy'));

    const answer = await submit(server, connectPath, 'crm_judy_jud1');
    jest.restoreAllMocks();

    expect(answer).toContain('This connect link expired');
    expect((await callContact(server, await tokenFor('judy'))).result?.['isError']).toBe(true);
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
      DeskApp,
      WITHOUT_CODE,
    );

    await submit(server, await connectPathFrom(server, await issuer.sign({ aud: RESOURCE }, 'alice')), 'crm_kept');

    const credentialWrite = writes.mock.calls.find(([key]) =>
      /^authproviders:[0-9a-f]{16}:q:user:[0-9a-f]+:crm$/.test(key),
    );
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

    expect(message.result?.['isError']).toBe(true);
    expect(message.result?.['_meta']).not.toHaveProperty('authUrl');
    expect((await httpGet(server.handler, '/oauth/connect?token=x', HOST)).status).toBe(404);
  });
});

describe('connect on a provider whose scope is not user', () => {
  it('stops the server from starting', async () => {
    await expect(
      createTestFetchServer({
        info: { name: SERVER_NAME, version: '1.0.0' },
        apps: [DeskApp],
        authProvidersVault: { providers: [{ ...crm, scope: 'session' }] },
      }),
    ).rejects.toThrow(/connect is for a provider whose scope is user/);
  });
});

describe('the connect page of a provider in remote mode, bound to the signed-in browser (#1694)', () => {
  let server: TestFetchServer;
  let tokenFor: (sub: string) => Promise<string>;

  beforeAll(async () => {
    server = await serverWith(remoteMode());
    tokenFor = remoteTokenFor(server);
  });

  it.each([
    ['not signed in', 'kate', () => ({})],
    ['signed in as another user', 'karl', () => signedInBrowser(server, 'mallory')],
  ])('is refused in a browser %s, and stays usable for its user', async (_case, user, browserOf) => {
    const connectPath = await connectPathFrom(server, await tokenFor(user));

    const page = await httpGet(server.handler, connectPath, HOST, browserOf());
    for (let attempt = 1; attempt <= 6; attempt++) {
      expect(await submit(server, connectPath, 'crm_mallory_m4ll', browserOf())).toContain(
        'signed_in_browser_required',
      );
    }

    expect(page.status).toBe(403);
    expect(await page.text()).toContain(`This connect link is for ${user}`);
    expect((await callContact(server, await tokenFor(user))).result?.['isError']).toBe(true);
    expect(await submit(server, connectPath, 'crm_right_r1ght', signedInBrowser(server, user))).toContain(
      'is now connected',
    );
  });

  it('opens in a browser where its user signed in among others', async () => {
    const connectPath = await connectPathFrom(server, await tokenFor('liam'));

    const page = await httpGet(server.handler, connectPath, HOST, signedInBrowser(server, 'liam', 'mia'));

    expect(page.status).toBe(200);
  });

  it('opens in any browser with connect.requireSignedInBrowser: false', async () => {
    const anyBrowser = remoteMode({ connect: { requireSignedInBrowser: false } } as Partial<AuthConfig>);
    const unbound = await serverWith(anyBrowser, crm, undefined, DeskApp, WITHOUT_CODE);
    const connectPath = await connectPathFrom(unbound, await remoteTokenFor(unbound)('noah'));

    expect((await httpGet(unbound.handler, connectPath, HOST)).status).toBe(200);
    expect(await submit(unbound, connectPath, 'crm_noah_n0ah')).toContain('is now connected');
  });
});

describe('the connect page of a user in a tenant, bound to the signed-in browser (#1694)', () => {
  let server: TestFetchServer;
  let auth: LocalPrimaryAuth;

  beforeAll(async () => {
    server = await serverWith(
      remoteMode({
        tenant: 'org',
        providerConfig: { discoveryEnabled: false, forwardClaims: ['org'] },
      } as Partial<AuthConfig>),
    );
    auth = server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth;
  });

  const tokenIn = (sub: string, org: string) =>
    new SignJWT({ sub, scope: 'openid', org, frontmcp_server: SERVER_NAME })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(auth.issuer)
      .setAudience(RESOURCE)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(new TextEncoder().encode(SECRET));

  const browserSignedInTo = (sub: string, org: string) => {
    const owner = qualifiedUser(sub, issuerTenantSubjectKey(auth.issuer, org, sub));
    const value = browserSigninCookieValue([], owner, auth.signingSecret, Date.now(), SERVER_NAME);
    return { cookie: `frontmcp_browser=${value}` };
  };

  it('is refused in a browser signed in as the same subject in another tenant, and opens for its own tenant', async () => {
    const connectPath = await connectPathFrom(server, await tokenIn('123', 'tenant-b'));

    const otherTenant = await httpGet(server.handler, connectPath, HOST, browserSignedInTo('123', 'tenant-a'));
    const bareSubject = await httpGet(server.handler, connectPath, HOST, signedInBrowser(server, '123'));
    const refusedSubmit = await submit(server, connectPath, 'crm_planted_p1an', browserSignedInTo('123', 'tenant-a'));

    expect(otherTenant.status).toBe(403);
    expect(bareSubject.status).toBe(403);
    expect(refusedSubmit).toContain('signed_in_browser_required');
    expect((await callContact(server, await tokenIn('123', 'tenant-b'))).result?.['isError']).toBe(true);
    expect(await submit(server, connectPath, 'crm_tenant_b0b0', browserSignedInTo('123', 'tenant-b'))).toContain(
      'is now connected',
    );
    expect((await callContact(server, await tokenIn('123', 'tenant-a'))).result?.['isError']).toBe(true);
  });
});

describe('the connect page of a user of another issuer, bound to the signed-in browser', () => {
  const PARTNER_ISSUER = 'https://partner.example.com';
  let server: TestFetchServer;
  let auth: LocalPrimaryAuth;

  beforeAll(async () => {
    server = await serverWith(
      remoteMode({
        providerConfig: { discoveryEnabled: false, additionalIssuers: [PARTNER_ISSUER] },
      } as Partial<AuthConfig>),
    );
    auth = server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth;
  });

  const partnerTokenFor = (sub: string) =>
    new SignJWT({
      sub,
      scope: 'openid',
      sub_id: { format: 'iss_sub', iss: PARTNER_ISSUER, sub },
      frontmcp_server: SERVER_NAME,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(auth.issuer)
      .setAudience(RESOURCE)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(new TextEncoder().encode(SECRET));

  const browserSignedInAsPartner = (sub: string) => {
    const owner = credentialUserOwner({ sub, principalIssuer: PARTNER_ISSUER });
    const value = browserSigninCookieValue([], owner, auth.signingSecret, Date.now(), SERVER_NAME);
    return { cookie: `frontmcp_browser=${value}` };
  };

  it("opens where that issuer's user signed in, and is refused where the same subject of the own issuer did", async () => {
    const connectPath = await connectPathFrom(server, await partnerTokenFor('olga'));

    const ownIssuerBrowser = await httpGet(server.handler, connectPath, HOST, signedInBrowser(server, 'olga'));
    const partnerBrowser = await httpGet(server.handler, connectPath, HOST, browserSignedInAsPartner('olga'));

    expect(ownIssuerBrowser.status).toBe(403);
    expect(partnerBrowser.status).toBe(200);
    expect(await submit(server, connectPath, 'crm_olga_0lga', browserSignedInAsPartner('olga'))).toContain(
      'is now connected',
    );
    expect((await callContact(server, await partnerTokenFor('olga'))).result?.['structuredContent']).toEqual({
      keyEndsWith: '0lga',
    });
  });
});

describe('a confirmation code on the connect page (#1694)', () => {
  const URL_MODE = { elicitation: { url: {} } };
  let issuer: TestJwtIssuer;
  let server: TestFetchServer;

  beforeAll(async () => {
    issuer = await createTestJwtIssuer();
    server = await serverWith(
      {
        mode: 'transparent',
        provider: issuer.issuer,
        providerConfig: { jwks: issuer.jwks },
        expectedAudience: RESOURCE,
      } as AuthConfig,
      crm,
      undefined,
      DeskApp,
      { confirmationCode: true, elicitation: { enabled: true } },
    );
  });

  async function askedPage(sub: string): Promise<{ connectPath: string; code: string }> {
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'crm_contact', arguments: {} },
      {
        headers: { host: HOST, authorization: `Bearer ${await issuer.sign({ aud: RESOURCE }, sub)}` },
        capabilities: URL_MODE,
      },
    );
    const asked = (message.result?.['inputRequests'] as Record<string, { params: { url: string; message: string } }>)[
      'connect-crm'
    ].params;
    const code = asked.message.match(/confirmation code: (\S+)$/)?.[1] ?? '';
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    return { connectPath: asked.url.slice(RESOURCE.length), code };
  }

  it('is shown only with the URL elicitation, and the page takes a value only with it', async () => {
    const { connectPath, code } = await askedPage('olivia');

    const pageHtml = await (await httpGet(server.handler, connectPath, HOST)).text();
    const withoutCode = await submit(server, connectPath, 'crm_olivia_0l1v', {}, '');
    const withCode = await submit(server, connectPath, 'crm_olivia_0l1v', {}, code.toLowerCase());

    expect(codeInputName(pageHtml)).toBeDefined();
    expect(withoutCode).toContain('The confirmation code does not match this link.');
    expect(withCode).toContain('is now connected');
  });

  it('counts a wrong code as one of the five attempts', async () => {
    const { connectPath, code } = await askedPage('paul');
    for (let attempt = 1; attempt <= 5; attempt++) await submit(server, connectPath, 'crm_paul_p4ul', {}, 'AAAA-AAAA');

    expect(await submit(server, connectPath, 'crm_paul_p4ul', {}, code)).toContain('tried too many times');
  });

  it('reports a wrong code as a refused connect (#1672)', async () => {
    const uses: CredentialUseEvent[] = [];
    const stop = server.instance
      .getScopes()[0]
      .providers.get(CREDENTIAL_CHANGES)
      .onUse((use) => void uses.push(use));
    const { connectPath } = await askedPage('ruth');

    await submit(server, connectPath, 'crm_ruth_ru7h', {}, 'AAAA-AAAA');
    stop();

    expect(uses.map(({ type, reason }) => ({ type, reason }))).toEqual([
      { type: 'connect-refused', reason: 'confirmation_code_mismatch' },
    ]);
  });

  it('gives a retry that carries the answer to the URL elicitation no link that skips the code', async () => {
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'crm_contact', arguments: {}, inputResponses: { 'connect-crm': { action: 'accept', content: {} } } },
      {
        headers: { host: HOST, authorization: `Bearer ${await issuer.sign({ aud: RESOURCE }, 'sara')}` },
        capabilities: URL_MODE,
      },
    );

    expect(message.result?.['isError']).toBe(true);
    expect((message.result?.['_meta'] as { authUrl?: unknown } | undefined)?.authUrl).toBeUndefined();
    expect(JSON.stringify(message.result)).not.toContain('/oauth/connect');
  });

  it('gives a client without URL-mode elicitation no link, since no browser binds it to its user', async () => {
    const message = await callContact(server, await issuer.sign({ aud: RESOURCE }, 'quinn'));

    expect(message.result?.['isError']).toBe(true);
    expect((message.result?.['_meta'] as { authUrl?: unknown } | undefined)?.authUrl).toBeUndefined();
    expect(JSON.stringify(message.result)).not.toContain('/oauth/connect');
  });

  describe('for a client that shows forms but not URL elicitation (#1849)', () => {
    const FORM_MODE = { elicitation: { form: {} } };

    async function callWithForms(token: string, retry: Record<string, unknown> = {}): Promise<JsonRpcMessage> {
      const { message } = await rpc20260728(
        server.handler,
        'tools/call',
        { name: 'crm_contact', arguments: {}, ...retry },
        { headers: { host: HOST, authorization: `Bearer ${token}` }, capabilities: FORM_MODE },
      );
      return message;
    }

    async function shownCode(token: string): Promise<{ key: string; code: string; requestState: unknown }> {
      const first = await callWithForms(token);
      expect(first.result?.['resultType']).toBe('input_required');
      expect(JSON.stringify(first.result)).not.toContain('/oauth/connect');
      const requests = first.result?.['inputRequests'] as Record<
        string,
        { method: string; params: { mode: string; message: string } }
      >;
      const [key, request] = Object.entries(requests)[0];
      expect(key).toMatch(/^connect-code-crm-/);
      expect(request.method).toBe('elicitation/create');
      expect(request.params.mode).toBe('form');
      const code = request.params.message.match(/confirmation code: ([0-9A-Z]{4}-[0-9A-Z]{4})/)?.[1] ?? '';
      expect(code).not.toBe('');
      return { key, code, requestState: first.result?.['requestState'] };
    }

    it('shows the code by form, then gives the model the link that asks for that code', async () => {
      const token = await issuer.sign({ aud: RESOURCE }, 'uma');
      const { key, code, requestState } = await shownCode(token);

      const answered = await callWithForms(token, {
        inputResponses: { [key]: { action: 'accept', content: {} } },
        requestState,
      });
      const authUrl = String((answered.result?.['_meta'] as { authUrl?: unknown }).authUrl);
      const connectPath = authUrl.slice(RESOURCE.length);

      expect(answered.result?.['isError']).toBe(true);
      expect(authUrl.startsWith(`${RESOURCE}/oauth/connect?token=`)).toBe(true);
      expect(JSON.stringify(answered.result)).not.toContain(code);
      expect(await submit(server, connectPath, 'crm_uma_planted', {}, '')).toContain(
        'The confirmation code does not match this link.',
      );
      expect(await submit(server, connectPath, 'crm_uma_um4a', {}, code)).toContain('is now connected');
      expect((await callContact(server, token)).result?.['structuredContent']).toEqual({ keyEndsWith: 'um4a' });
    });

    it('gives no link when the user declines the code', async () => {
      const token = await issuer.sign({ aud: RESOURCE }, 'vic');
      const { key, requestState } = await shownCode(token);

      const declined = await callWithForms(token, {
        inputResponses: { [key]: { action: 'decline' } },
        requestState,
      });

      expect(declined.result?.['isError']).toBe(true);
      expect((declined.result?.['_meta'] as { authUrl?: unknown }).authUrl).toBeUndefined();
      expect(JSON.stringify(declined.result)).not.toContain('/oauth/connect');
    });

    it('asks again with a new code when a retry lacks the first round state, so no answer opens another link', async () => {
      const token = await issuer.sign({ aud: RESOURCE }, 'wes');
      const { key, code } = await shownCode(token);

      const retried = await callWithForms(token, { inputResponses: { [key]: { action: 'accept', content: {} } } });
      const [nextKey, next] = Object.entries(
        retried.result?.['inputRequests'] as Record<string, { params: { message: string } }>,
      )[0];

      expect(retried.result?.['resultType']).toBe('input_required');
      expect(nextKey).not.toBe(key);
      expect(next.params.message).not.toContain(code);
    });
  });
});

describe('a confirmation code without the option', () => {
  /** What a client that opens pages is asked when the call needs the provider. */
  async function asked(server: TestFetchServer, token: string): Promise<{ url: string; message: string }> {
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'crm_contact', arguments: {} },
      { headers: { host: HOST, authorization: `Bearer ${token}` }, capabilities: { elicitation: { url: {} } } },
    );
    const requests = message.result?.['inputRequests'] as Record<string, { params: { url: string; message: string } }>;
    return requests['connect-crm'].params;
  }

  it.each([
    [
      'in transparent mode',
      async () => {
        const issuer = await createTestJwtIssuer();
        const auth = {
          mode: 'transparent',
          provider: issuer.issuer,
          providerConfig: { jwks: issuer.jwks },
          expectedAudience: RESOURCE,
        } as AuthConfig;
        return { auth, tokenFor: () => (sub: string) => issuer.sign({ aud: RESOURCE }, sub) };
      },
    ],
    [
      'in static mode',
      async () => ({
        auth: { mode: 'static', tokens: ['static-key-of-the-desk-app-0123456789'] } as AuthConfig,
        tokenFor: () => async () => 'static-key-of-the-desk-app-0123456789',
      }),
    ],
    [
      'with connect.requireSignedInBrowser: false',
      async () => ({
        auth: remoteMode({ connect: { requireSignedInBrowser: false } } as Partial<AuthConfig>),
        tokenFor: remoteTokenFor,
      }),
    ],
  ])('is asked for %s', async (_name, start) => {
    const { auth, tokenFor } = await start();
    const server = await serverWith(auth, crm, undefined, DeskApp, { elicitation: { enabled: true } });
    const { url, message } = await asked(server, await tokenFor(server)('xena'));
    const connectPath = url.slice(RESOURCE.length);
    const code = message.match(/confirmation code: (\S+)$/)?.[1] ?? '';

    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(codeInputName(await (await httpGet(server.handler, connectPath, HOST)).text())).toBeDefined();
    expect(await submit(server, connectPath, 'crm_xena_x3na', {}, code)).toContain('is now connected');
  });

  it('is not asked for where the link opens only in the browser its user signed in with', async () => {
    const server = await serverWith(remoteMode(), crm, undefined, DeskApp, { elicitation: { enabled: true } });
    const { url, message } = await asked(server, await remoteTokenFor(server)('yuri'));

    expect(message).not.toContain('confirmation code');
    expect(
      await submit(server, url.slice(RESOURCE.length), 'crm_yuri_yur1', signedInBrowser(server, 'yuri')),
    ).toContain('is now connected');
  });
});

describe('a confirmation code on a connect page bound to the signed-in browser (#1694)', () => {
  const URL_MODE = { elicitation: { url: {} } };
  let server: TestFetchServer;
  let tokenFor: (sub: string) => Promise<string>;

  beforeAll(async () => {
    server = await serverWith(remoteMode(), crm, undefined, DeskApp, {
      confirmationCode: true,
      elicitation: { enabled: true },
    });
    tokenFor = remoteTokenFor(server);
  });

  it('gives a retry that carries the answer to the URL elicitation a link that asks for no code', async () => {
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'crm_contact', arguments: {}, inputResponses: { 'connect-crm': { action: 'accept', content: {} } } },
      { headers: { host: HOST, authorization: `Bearer ${await tokenFor('sara')}` }, capabilities: URL_MODE },
    );
    const authUrl = String((message.result?.['_meta'] as { authUrl?: unknown } | undefined)?.authUrl);
    const connectPath = authUrl.slice(RESOURCE.length);
    const browser = signedInBrowser(server, 'sara');

    expect(message.result?.['isError']).toBe(true);
    expect(JSON.stringify(message.result)).not.toMatch(/confirmation code/i);
    expect(await (await httpGet(server.handler, connectPath, HOST, browser)).text()).not.toContain('confirmationCode');
    expect(await submit(server, connectPath, 'crm_sara_s4ra', browser)).toContain('is now connected');
  });

  it("isn't asked for by the link a client without URL-mode elicitation gives the model", async () => {
    const message = await callContact(server, await tokenFor('quinn'));
    const connectPath = await connectPathFrom(server, await tokenFor('quinn'));
    const browser = signedInBrowser(server, 'quinn');

    expect(JSON.stringify(message.result)).not.toMatch(/confirmation code/i);
    expect(await (await httpGet(server.handler, connectPath, HOST, browser)).text()).not.toContain('confirmationCode');
    expect(await submit(server, connectPath, 'crm_quinn_qu1n', browser)).toContain('is now connected');
  });

  it('asks a client that shows forms nothing, and gives it the link that asks for no code (#1849)', async () => {
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'crm_contact', arguments: {} },
      { headers: { host: HOST, authorization: `Bearer ${await tokenFor('rory')}` }, capabilities: { elicitation: {} } },
    );
    const authUrl = String((message.result?.['_meta'] as { authUrl?: unknown } | undefined)?.authUrl);
    const browser = signedInBrowser(server, 'rory');

    expect(message.result?.['isError']).toBe(true);
    expect(JSON.stringify(message.result)).not.toMatch(/confirmation code/i);
    expect(await submit(server, authUrl.slice(RESOURCE.length), 'crm_rory_r0ry', browser)).toContain(
      'is now connected',
    );
  });
});

describe('the outcomes of a connect page, as credential uses (#1672)', () => {
  let server: TestFetchServer;
  let tokenFor: (sub: string) => Promise<string>;
  let uses: CredentialUseEvent[];

  beforeAll(async () => {
    server = await serverWith(remoteMode());
    tokenFor = remoteTokenFor(server);
    uses = [];
    server.instance
      .getScopes()[0]
      .providers.get(CREDENTIAL_CHANGES)
      .onUse((use) => void uses.push(use));
  });

  beforeEach(() => {
    uses.length = 0;
  });

  const outcomes = () => uses.map(({ type, providers, reason }) => ({ type, providers, reason }));

  it('reports a page refused to another browser, a rejected value, the connect, and a link used again', async () => {
    const connectPath = await connectPathFrom(server, await tokenFor('rita'));

    await httpGet(server.handler, connectPath, HOST, signedInBrowser(server, 'mallory'));
    await submit(server, connectPath, 'not-a-key', signedInBrowser(server, 'rita'));
    await submit(server, connectPath, 'crm_rita_r1ta', signedInBrowser(server, 'rita'));
    await submit(server, connectPath, 'crm_rita_again', signedInBrowser(server, 'rita'));

    expect(outcomes()).toEqual([
      { type: 'connect-refused', providers: ['crm'], reason: 'signed_in_browser_required' },
      { type: 'connect-refused', providers: ['crm'], reason: 'value_rejected' },
      { type: 'connect-used', providers: ['crm'], reason: undefined },
      { type: 'connect-refused', providers: ['crm'], reason: 'used' },
    ]);
    expect(uses[0].caller.user?.sub).toBe('rita');
    expect(JSON.stringify(uses)).not.toContain('crm_rita');
  });

  it('reports a link tried too many times', async () => {
    const connectPath = await connectPathFrom(server, await tokenFor('sam'));
    for (let attempt = 1; attempt <= 6; attempt++) {
      await submit(server, connectPath, `wrong-${attempt}`, signedInBrowser(server, 'sam'));
    }

    expect(outcomes().at(-1)).toEqual({ type: 'connect-refused', providers: ['crm'], reason: 'exhausted' });
  });

  it('reports a link opened after it expired, and still refuses it', async () => {
    const connectPath = await connectPathFrom(server, await tokenFor('tess'));
    const later = Date.now() + 11 * 60_000;
    jest.spyOn(Date, 'now').mockImplementation(() => later);
    try {
      const page = await submit(server, connectPath, 'crm_tess_t3ss', signedInBrowser(server, 'tess'));

      expect(page).toContain('invalid or has expired');
    } finally {
      jest.restoreAllMocks();
    }

    expect(outcomes()).toEqual([{ type: 'connect-refused', providers: ['crm'], reason: 'expired' }]);
    expect(uses[0].caller.user?.sub).toBe('tess');
  });
});

describe('showing a confirmation code by form on a session (#1849)', () => {
  function sessionContext(elicit?: jest.Mock): FrontMcpContext {
    return {
      getMrtrExchange: () => undefined,
      transport: elicit && { supportsElicit: true, elicit },
    } as unknown as FrontMcpContext;
  }

  const page = { provider: 'crm', toolId: 'crm_contact', code: 'K7QM-2XRA', key: 'connect-code-crm-1' };

  it('sends one form elicitation with the code and an empty form, and reports whether the user accepted', async () => {
    const elicit = jest.fn().mockResolvedValueOnce({ status: 'accept' }).mockResolvedValueOnce({ status: 'decline' });
    const logger = { warn: jest.fn() };

    expect(await showConfirmationCode(sessionContext(elicit), page, logger)).toBe(true);
    expect(await showConfirmationCode(sessionContext(elicit), page, logger)).toBe(false);
    expect(elicit).toHaveBeenCalledWith(expect.stringContaining('confirmation code: K7QM-2XRA'), expect.anything(), {
      mode: 'form',
    });
    expect(elicit.mock.calls[0][1].safeParse({}).success).toBe(true);
  });

  it('reports not shown, with a warning that names no code, when the elicitation fails or there is no transport', async () => {
    const warn = jest.fn();

    expect(
      await showConfirmationCode(sessionContext(jest.fn().mockRejectedValue(new Error('timeout'))), page, { warn }),
    ).toBe(false);
    expect(await showConfirmationCode(sessionContext(), page, { warn })).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('K7QM');
  });

  it('counts a client as showing forms only with elicitation enabled and form mode declared, or no mode at all', () => {
    const ctx = (elicitation?: Record<string, unknown>, exchange?: unknown): FrontMcpContext =>
      ({ sessionId: 's1', getMrtrExchange: () => exchange, elicitation }) as unknown as FrontMcpContext;
    const notifications = (enabled: boolean, elicitation?: Record<string, unknown>) => ({
      elicitationEnabled: enabled,
      getClientCapabilities: () => (elicitation ? { elicitation } : {}),
    });

    expect(clientAsksByFormElicitation(notifications(true, {}), ctx())).toBe(true);
    expect(clientAsksByFormElicitation(notifications(true, { form: {} }), ctx())).toBe(true);
    expect(clientAsksByFormElicitation(notifications(true, { url: {} }), ctx())).toBe(false);
    expect(clientAsksByFormElicitation(notifications(true), ctx())).toBe(false);
    expect(clientAsksByFormElicitation(notifications(false, { form: {} }), ctx())).toBe(false);
    expect(clientAsksByFormElicitation(notifications(true), ctx(undefined, { supportsElicitation: () => true }))).toBe(
      true,
    );
  });

  it('prompts for a code only a client that shows forms and is not asked to open the page itself', () => {
    const logger = { warn: jest.fn() };
    const promptOf = (elicitation: Record<string, unknown>, enabled = true) =>
      connectCodePromptOf(
        { sessionId: 's1', getMrtrExchange: () => undefined } as unknown as FrontMcpContext,
        { elicitationEnabled: enabled, getClientCapabilities: () => ({ elicitation }) },
        'crm_contact',
        logger,
      );

    expect(promptOf({ form: {} })).toBeInstanceOf(Function);
    expect(promptOf({ form: {}, url: {} })).toBeUndefined();
    expect(promptOf({ url: {} })).toBeUndefined();
    expect(promptOf({ form: {} }, false)).toBeUndefined();
  });
});
