/**
 * Identity assertions (ID-JAG, SEP-990): with a `profile: 'id-jag'` entry in `auth.assertionGrants`, the token endpoint
 * redeems an ID-JAG an enterprise identity provider issued for a registered client, for a token naming the user.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { ID_JAG_GRANT_PROFILE, JWT_BEARER_GRANT_TYPE } from '@frontmcp/auth';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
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

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    const { sub, tenantId } = this.auth.user;
    return { sub, principal: this.auth.principal.kind, scopes: this.auth.scopes, ...(tenantId && { tenantId }) };
  }
}

@App({ id: 'chat', name: 'Chat', tools: [WhoAmITool] })
class ChatApp {}

const HOST = 'chat.example.com';
const ISSUER = `http://${HOST}`;
const IDP = 'https://acme.idp.example';
const AGENT_ID = 'enterprise-agent';
const AGENT_SECRET = 'enterprise-agent-test-value';
const PUBLIC_AGENT_ID = 'desktop-agent';

const servers: TestFetchServer[] = [];
let idpKey: CryptoKey;
let idpJwk: JWK;
let strangerKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  idpKey = pair.privateKey;
  idpJwk = { ...(await exportJWK(pair.publicKey)), kid: 'idp-1', alg: 'ES256', use: 'sig' };
  strangerKey = (await generateKeyPair('ES256')).privateKey;
});

afterAll(async () => {
  await disposeServers(servers);
});

/** `auth.assertionGrants` with one `id-jag` entry per issuer given. */
const grants = (...issuers: Array<Record<string, unknown>>) => ({
  issuers: issuers.map((issuer) => ({ profile: 'id-jag', jwks: { keys: [idpJwk] }, ...issuer })),
});

async function serverWith(extra: Record<string, unknown> = {}) {
  const auth = {
    mode: 'local',
    local: { issuer: ISSUER },
    allowedScopes: ['chat.read', 'chat.history'],
    assertionGrants: grants({ issuer: IDP, subjectPrefix: 'acme:' }),
    dcr: {
      clients: [
        {
          clientId: AGENT_ID,
          clientSecret: AGENT_SECRET,
          tokenEndpointAuthMethod: 'client_secret_basic',
          grantTypes: [JWT_BEARER_GRANT_TYPE],
        },
        { clientId: PUBLIC_AGENT_ID, grantTypes: [JWT_BEARER_GRANT_TYPE] },
        {
          clientId: 'code-only',
          clientSecret: 'code-only-test-value',
          tokenEndpointAuthMethod: 'client_secret_basic',
          grantTypes: ['authorization_code'],
          redirectUris: ['http://127.0.0.1:5555/cb'],
        },
        { clientId: 'desktop-app', redirectUris: ['http://127.0.0.1:5555/cb'] },
      ],
    },
    ...extra,
  } as NonNullable<FrontMcpConfigInput['auth']>;
  const server = await createTestFetchServer({ info: { name: 'id-jag', version: '1.0.0' }, apps: [ChatApp], auth });
  servers.push(server);
  return server;
}

function idJag(
  claims: Record<string, unknown> = {},
  options: { typ?: string | null; key?: CryptoKey; expiresIn?: string } = {},
): Promise<string> {
  return new SignJWT({
    iss: IDP,
    sub: 'U019488227',
    aud: ISSUER,
    jti: `jti-${Math.random()}`,
    client_id: AGENT_ID,
    scope: 'chat.read chat.history admin',
    email: 'dana@acme.example',
    ...claims,
  })
    .setProtectedHeader({
      alg: 'ES256',
      kid: 'idp-1',
      ...(options.typ !== null && { typ: options.typ ?? 'oauth-id-jag+jwt' }),
    })
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? '5m')
    .sign(options.key ?? idpKey);
}

const basic = (clientId: string, secret: string) => `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`;

async function redeem(
  server: TestFetchServer,
  assertion: string,
  form: Record<string, string> = {},
  headers: Record<string, string> = {},
  host = HOST,
) {
  const response = await postForm(
    server.handler,
    '/oauth/token',
    { grant_type: JWT_BEARER_GRANT_TYPE, assertion, ...form },
    host,
    { authorization: basic(AGENT_ID, AGENT_SECRET), ...headers },
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe('ID-JAG grant (SEP-990)', () => {
  it('issues an access token for the asserted user, audience-restricted to this server, without a refresh token', async () => {
    const server = await serverWith();

    const issued = await redeem(server, await idJag());

    expect(issued.status).toBe(200);
    expect(issued.body).toEqual({
      access_token: expect.any(String),
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'chat.read chat.history',
    });
    const accessToken = issued.body['access_token'] as string;
    expect(decodeJwtPayload(accessToken)).toMatchObject({
      sub: 'acme:U019488227',
      client_id: AGENT_ID,
      gty: JWT_BEARER_GRANT_TYPE,
      email: 'dana@acme.example',
      iss: ISSUER,
      aud: ISSUER,
      frontmcp_server: 'id-jag',
      sub_id: { format: 'iss_sub', iss: IDP, sub: 'acme:U019488227' },
    });
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'whoami', arguments: {} },
      { headers: { host: HOST, authorization: `Bearer ${accessToken}` } },
    );
    expect((message.result as { structuredContent?: unknown }).structuredContent).toEqual({
      sub: 'acme:U019488227',
      principal: 'person',
      scopes: ['chat.read', 'chat.history'],
    });
  });

  it('says in the access token that the provider did not verify the email', async () => {
    const server = await serverWith();

    const issued = await redeem(server, await idJag({ email_verified: false }));

    expect(decodeJwtPayload(issued.body['access_token'] as string)).toMatchObject({
      email: 'dana@acme.example',
      email_verified: false,
    });
  });

  it('names the identity provider without the slash its issuer has at the end', async () => {
    const server = await serverWith({ assertionGrants: grants({ issuer: `${IDP}/` }) });

    const issued = await redeem(server, await idJag({ iss: `${IDP}/` }));

    expect(decodeJwtPayload(issued.body['access_token'] as string)).toMatchObject({
      sub_id: { format: 'iss_sub', iss: IDP, sub: 'U019488227' },
    });
  });

  it("names no identity provider for an entry whose subjects are the server's own", async () => {
    const server = await serverWith({ assertionGrants: grants({ issuer: IDP, subjects: 'server' }) });

    const issued = await redeem(server, await idJag());

    const claims = decodeJwtPayload(issued.body['access_token'] as string);
    expect(claims).toMatchObject({ sub: 'U019488227' });
    expect(claims).not.toHaveProperty('sub_id');
  });

  it('accepts the same ID-JAG again while it is valid (draft §4.4.3)', async () => {
    const server = await serverWith();
    const assertion = await idJag();

    expect((await redeem(server, assertion)).status).toBe(200);
    expect((await redeem(server, assertion)).status).toBe(200);
  });

  it('ignores a resource that is not a string, as an ID-JAG takes none', async () => {
    const server = await serverWith();
    const response = await server.handler(
      new Request(`http://${HOST}/oauth/token`, {
        method: 'POST',
        headers: { host: HOST, 'content-type': 'application/json', authorization: basic(AGENT_ID, AGENT_SECRET) },
        body: JSON.stringify({ grant_type: JWT_BEARER_GRANT_TYPE, assertion: await idJag(), resource: null }),
      }),
    );

    expect(response.status).toBe(200);
  });

  it('narrows to the requested scopes', async () => {
    const server = await serverWith();
    const issued = await redeem(server, await idJag(), { scope: 'chat.read' });
    expect(issued.body['scope']).toBe('chat.read');
  });

  it('lets a registered public client redeem an ID-JAG naming it', async () => {
    const server = await serverWith();
    const response = await postForm(
      server.handler,
      '/oauth/token',
      {
        grant_type: JWT_BEARER_GRANT_TYPE,
        assertion: await idJag({ client_id: PUBLIC_AGENT_ID }),
        client_id: PUBLIC_AGENT_ID,
      },
      HOST,
    );
    expect(response.status).toBe(200);
  });

  it.each([
    ['another typ', () => idJag({}, { typ: 'JWT' })],
    ['a key the issuer does not hold', () => idJag({}, { key: strangerKey })],
    ['an expired assertion', () => idJag({}, { expiresIn: '-2m' })],
    ['another audience', () => idJag({ aud: 'https://other.example' })],
    ['two audiences', () => idJag({ aud: [ISSUER, 'https://other.example'] })],
    ['another client', () => idJag({ client_id: 'someone-else' })],
    ['another resource', () => idJag({ resource: 'https://other.example/mcp' })],
    ['an untrusted issuer', () => idJag({ iss: 'https://evil.example' })],
    ['a key binding this server cannot check', () => idJag({ cnf: { jkt: 'thumbprint' } })],
    ['a reserved subject', () => idJag({ sub: 'anon:1' })],
  ])('refuses %s with invalid_grant', async (_case, makeAssertion) => {
    const server = await serverWith({ assertionGrants: grants({ issuer: IDP }) });

    const refused = await redeem(server, await makeAssertion());

    expect(refused.status).toBe(400);
    expect(refused.body['error']).toBe('invalid_grant');
  });

  it('refuses a subject from an unprefixed issuer that would pass as a user of a prefixed one', async () => {
    const server = await serverWith({
      assertionGrants: grants({ issuer: IDP }, { issuer: 'https://other.idp.example', subjectPrefix: 'other:' }),
    });

    expect((await redeem(server, await idJag({ sub: 'U1' }))).status).toBe(200);
    const posing = await redeem(server, await idJag({ sub: 'other:U1' }));
    expect(posing.status).toBe(400);
    expect(posing.body['error']).toBe('invalid_grant');
  });

  it('puts the asserted tenant in the token only when its issuer may name it', async () => {
    const server = await serverWith({
      tenant: 'tenant',
      assertionGrants: grants(
        { issuer: IDP, subjectPrefix: 'acme:', tenants: ['acme'] },
        { issuer: 'https://other.idp.example', subjectPrefix: 'other:' },
      ),
    });

    const issued = await redeem(server, await idJag({ tenant: 'acme' }));
    expect(issued.status).toBe(200);
    expect(decodeJwtPayload(issued.body['access_token'] as string)['tenant']).toBe('acme');
    // The tenants the entry lists count when the token is used, too
    const { result } = await callToolWithToken(server.handler, 'whoami', issued.body['access_token'] as string, HOST);
    expect(result).toMatchObject({ sub: 'acme:U019488227', tenantId: 'acme' });

    for (const claims of [{ tenant: 'globex' }, { iss: 'https://other.idp.example', tenant: 'acme' }]) {
      const refused = await redeem(server, await idJag(claims));
      expect(refused.status).toBe(400);
      expect(refused.body['error']).toBe('invalid_grant');
    }
  });

  it('gives the tenant auth.tenant reads from another claim, when the entry lists it', async () => {
    const server = await serverWith({
      tenant: ({ email }: { email?: string }) => email?.split('@')[1],
      assertionGrants: grants({ issuer: IDP, subjects: 'server', tenants: ['acme.example'] }),
    });

    const issued = await redeem(server, await idJag());

    const { result } = await callToolWithToken(server.handler, 'whoami', issued.body['access_token'] as string, HOST);
    expect(result).toMatchObject({ sub: 'U019488227', tenantId: 'acme.example' });
  });

  it.each([
    ['the tenant claim', 'tenant', { tenant: 'acme.example' }],
    ['another claim auth.tenant reads', ({ email }: { email?: string }) => email?.split('@')[1], {}],
  ])(
    'takes the tenants of an ID-JAG from its entry, not from auth.issuerTenants: %s',
    async (_from, tenant, claims) => {
      const issuerTenants = { [IDP]: ['acme.example'] };
      const listed = grants({ issuer: IDP, tenants: ['acme.example'] });
      const unlisted = grants({ issuer: IDP });

      const [accepted, refused] = await Promise.all(
        [listed, unlisted].map(async (assertionGrants) =>
          redeem(await serverWith({ tenant, issuerTenants, assertionGrants }), await idJag(claims)),
        ),
      );

      expect(accepted.status).toBe(200);
      expect(refused).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    },
  );

  it.each([
    ['two issuers without a subjectPrefix', [{}, {}]],
    ['two issuers with the same subjectPrefix', [{ subjectPrefix: 'acme:' }, { subjectPrefix: 'acme:' }]],
    ['a subjectPrefix in a reserved namespace', [{ subjectPrefix: 'cli' }]],
    ['an http jwksUri off this machine', [{ jwks: undefined, jwksUri: 'http://acme.idp.example/keys' }]],
    [
      'two issuers listing the same tenant',
      [
        { subjectPrefix: 'acme:', tenants: ['acme'] },
        { subjectPrefix: 'other:', tenants: ['acme'] },
      ],
    ],
  ])('refuses to start with %s', async (_case, overrides) => {
    const issuers = overrides.map((override, index) => ({ issuer: `${IDP}/${index}`, ...override }));
    await expect(serverWith({ assertionGrants: grants(...issuers) })).rejects.toThrow(/subjectPrefix|jwksUri|tenant/);
  });

  it('refuses to start with auth.idJag, naming auth.assertionGrants', async () => {
    await expect(serverWith({ idJag: { issuers: [{ issuer: IDP, jwks: { keys: [idpJwk] } }] } })).rejects.toThrow(
      "auth.idJag was replaced by auth.assertionGrants.issuers with profile: 'id-jag'",
    );
  });

  it('refuses a client with a wrong secret, an unknown client, and one that did not declare the grant', async () => {
    const server = await serverWith();
    const assertion = await idJag();

    expect((await redeem(server, assertion, {}, { authorization: basic(AGENT_ID, 'wrong') })).body['error']).toBe(
      'invalid_client',
    );
    expect(
      (await redeem(server, await idJag({ client_id: 'stranger' }), {}, { authorization: basic('stranger', 'x') }))
        .body['error'],
    ).toBe('invalid_client');
    const codeOnly = await redeem(
      server,
      await idJag({ client_id: 'code-only' }),
      {},
      { authorization: basic('code-only', 'code-only-test-value') },
    );
    expect(codeOnly.body['error']).toBe('unauthorized_client');
  });

  it('refuses the grant on a server without auth.assertionGrants', async () => {
    const server = await serverWith({ assertionGrants: undefined });
    const refused = await redeem(server, await idJag());
    expect(refused.body['error']).toBe('unsupported_grant_type');
  });

  it('advertises the grant and the ID-JAG profile in the authorization server metadata', async () => {
    const withIdJag = await httpGet((await serverWith()).handler, '/.well-known/oauth-authorization-server', HOST);
    const metadata = (await withIdJag.json()) as Record<string, unknown>;
    expect(metadata['grant_types_supported']).toContain(JWT_BEARER_GRANT_TYPE);
    expect(metadata['authorization_grant_profiles_supported']).toEqual([ID_JAG_GRANT_PROFILE]);

    const without = await httpGet(
      (await serverWith({ assertionGrants: undefined })).handler,
      '/.well-known/oauth-authorization-server',
      HOST,
    );
    const plain = (await without.json()) as Record<string, unknown>;
    expect(plain['grant_types_supported']).not.toContain(JWT_BEARER_GRANT_TYPE);
    expect(plain).not.toHaveProperty('authorization_grant_profiles_supported');
  });
});

describe('jwt-bearer dispatch by typ', () => {
  const JWKS_URI = 'https://acme.idp.example/jwks';
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  const keyFetches = () => fetchSpy.mock.calls.filter(([url]) => String(url).startsWith(JWKS_URI)).length;
  const remoteKeysServer = () =>
    serverWith({ assertionGrants: grants({ issuer: IDP, jwks: undefined, jwksUri: JWKS_URI }) });

  it('takes a workload grant to the wag profile, and keeps redeeming ID-JAGs next to a wag entry', async () => {
    const wagEntry = {
      profile: 'wag',
      id: 'acme-agents',
      issuer: 'https://wip.acme.example',
      jwks: { keys: [idpJwk] },
    };
    const server = await serverWith({
      assertionGrants: { issuers: [...grants({ issuer: IDP, subjectPrefix: 'acme:' }).issuers, wagEntry] },
    });

    // A WAG request needs a resource; without one it gets invalid_target, never the ID-JAG checks
    const refused = await redeem(server, await idJag({ iss: wagEntry.issuer }, { typ: 'oauth-wag+jwt' }));
    expect(refused.status).toBe(400);
    expect(refused.body['error']).toBe('invalid_target');
    expect((await redeem(server, await idJag())).status).toBe(200);

    const metadataResponse = await httpGet(server.handler, '/.well-known/oauth-authorization-server', HOST);
    const metadata = (await metadataResponse.json()) as Record<string, unknown>;
    expect(metadata['authorization_grant_profiles_supported']).toEqual([
      ID_JAG_GRANT_PROFILE,
      'urn:ietf:params:oauth:grant-profile:wag',
    ]);
  });

  it('advertises the jwt-bearer grant and the wag profile when its only entries are wag entries', async () => {
    const server = await serverWith({
      assertionGrants: {
        issuers: [{ profile: 'wag', id: 'acme-agents', issuer: 'https://wip.acme.example', jwks: { keys: [idpJwk] } }],
      },
    });
    const metadataResponse = await httpGet(server.handler, '/.well-known/oauth-authorization-server', HOST);
    const metadata = (await metadataResponse.json()) as Record<string, unknown>;
    expect(metadata['grant_types_supported']).toContain(JWT_BEARER_GRANT_TYPE);
    expect(metadata['authorization_grant_profiles_supported']).toEqual(['urn:ietf:params:oauth:grant-profile:wag']);
  });

  it('refuses an ID-JAG before client authentication when its only entries are wag entries', async () => {
    const server = await serverWith({
      assertionGrants: {
        issuers: [{ profile: 'wag', id: 'acme-agents', issuer: 'https://wip.acme.example', jwks: { keys: [idpJwk] } }],
      },
    });

    const refused = await redeem(server, await idJag(), {}, { authorization: basic(AGENT_ID, 'not-the-secret') });

    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({ error: 'invalid_grant', error_description: 'This server does not redeem ID-JAGs' });
  });

  it.each(['OAUTH-ID-JAG+JWT', 'application/oauth-id-jag+jwt'])('takes typ %s as an ID-JAG', async (typ) => {
    const server = await serverWith();
    expect((await redeem(server, await idJag({}, { typ }))).status).toBe(200);
  });

  it.each([
    ['JWT', 'JWT'],
    ['jwt', 'jwt'],
    ['no typ', null],
  ])('refuses %s with invalid_grant, naming the typ', async (_case, typ) => {
    const server = await serverWith();
    const refused = await redeem(server, await idJag({}, { typ }));
    expect(refused.status).toBe(400);
    expect(refused.body).toEqual({
      error: 'invalid_grant',
      error_description:
        "The assertion's typ names no grant profile this server accepts; the platform must issue a typed grant",
    });
  });

  it('refuses an HS256 or unsigned assertion naming a trusted issuer before any key fetch', async () => {
    const server = await remoteKeysServer();
    const claims = { iss: IDP, sub: 'U1', aud: ISSUER, jti: 'j-hs', client_id: AGENT_ID };
    const hs256 = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256', typ: 'oauth-id-jag+jwt' })
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(JSON.stringify(idpJwk)));
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'none', typ: 'oauth-id-jag+jwt' })}.${encode(claims)}.`;

    for (const assertion of [hs256, unsigned]) {
      const refused = await redeem(server, assertion);
      expect(refused.body['error']).toBe('invalid_grant');
    }
    expect(keyFetches()).toBe(0);
  });

  it('answers an ID-JAG without client_id with invalid_request, before any key fetch', async () => {
    const server = await remoteKeysServer();
    const response = await postForm(
      server.handler,
      '/oauth/token',
      { grant_type: JWT_BEARER_GRANT_TYPE, assertion: await idJag({ client_id: PUBLIC_AGENT_ID }) },
      HOST,
    );

    expect(response.status).toBe(400);
    expect(((await response.json()) as Record<string, unknown>)['error']).toBe('invalid_request');
    expect(keyFetches()).toBe(0);
  });
});

describe('the wag: subject namespace', () => {
  /** Sign a person in on the local page, `authenticate()` naming `sub`, and return the callback's response. */
  async function signInAs(sub: string): Promise<Response> {
    const server = await serverWith({ authenticate: async () => ({ ok: true, sub }) });
    const browser = new CookieJar();
    const page = await httpGet(
      server.handler,
      authorizePath({ client_id: 'desktop-app', redirect_uri: 'http://127.0.0.1:5555/cb', state: 'st' }),
      HOST,
      {},
      browser,
    );
    return postForm(
      server.handler,
      '/oauth/callback',
      { pending_auth_id: inputValue(await page.text(), 'pending_auth_id') ?? '' },
      HOST,
      { origin: ISSUER },
      browser,
    );
  }

  it('refuses a person whose authenticate() subject starts with wag:, and signs in any other', async () => {
    expect((await signInAs('wag:acme:a1')).status).toBe(400);
    expect((await signInAs('acme:a1')).status).toBe(302);
  });

  it('refuses an ID-JAG from an unprefixed issuer whose subject starts with wag:', async () => {
    const server = await serverWith({ assertionGrants: grants({ issuer: IDP }) });

    const refused = await redeem(server, await idJag({ sub: 'wag:acme:a1' }));

    expect(refused.status).toBe(400);
    expect(refused.body['error']).toBe('invalid_grant');
  });
});

describe('the issuer an assertion names', () => {
  const ENV_NAMES = ['NODE_ENV', 'FRONTMCP_PUBLIC_URL', 'FRONTMCP_ALLOWED_HOSTS'] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of ENV_NAMES) saved[name] = process.env[name];
  });

  afterEach(() => {
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it('refuses to start in production without a pinned issuer or allowed hosts, naming FRONTMCP_PUBLIC_URL', async () => {
    process.env['NODE_ENV'] = 'production';
    delete process.env['FRONTMCP_PUBLIC_URL'];
    delete process.env['FRONTMCP_ALLOWED_HOSTS'];

    await expect(serverWith({ local: undefined })).rejects.toThrow(/FRONTMCP_PUBLIC_URL/);
  });

  it('starts on a loopback issuer outside production, and takes an ID-JAG sent to it there', async () => {
    const server = await serverWith({ local: undefined });
    const loopback = 'localhost:4100';

    const issued = await redeem(server, await idJag({ aud: `http://${loopback}` }), {}, {}, loopback);
    expect(issued.status).toBe(200);
    const elsewhere = await redeem(server, await idJag(), {}, {}, HOST);
    expect(elsewhere.body['error']).toBe('invalid_grant');
  });

  it('compares aud with FRONTMCP_PUBLIC_URL only, and gives the token the pinned resource', async () => {
    process.env['FRONTMCP_PUBLIC_URL'] = 'https://mcp.example.com';
    const server = await serverWith({ local: undefined });

    const forOther = await redeem(server, await idJag({ aud: 'https://other.example' }), {}, {}, 'other.example');
    expect(forOther.body['error']).toBe('invalid_grant');
    const issued = await redeem(server, await idJag({ aud: 'https://mcp.example.com' }), {}, {}, 'other.example');
    expect(issued.status).toBe(200);
    expect(decodeJwtPayload(issued.body['access_token'] as string)).toMatchObject({
      iss: 'https://mcp.example.com',
      aud: 'https://mcp.example.com',
    });
  });

  it('with local.issuer pinned, gives the token the pinned audience whatever Host the request names', async () => {
    delete process.env['FRONTMCP_PUBLIC_URL'];
    const server = await serverWith();
    const assertion = await idJag();

    const onPinnedHost = await redeem(server, assertion);
    const onOtherHost = await redeem(server, assertion, {}, {}, 'other.example');
    expect(onPinnedHost.status).toBe(200);
    expect(onOtherHost.status).toBe(200);
    expect(decodeJwtPayload(onPinnedHost.body['access_token'] as string)['aud']).toBe(ISSUER);
    expect(decodeJwtPayload(onOtherHost.body['access_token'] as string)['aud']).toBe(ISSUER);
  });

  it("with local.issuer pinned, serves a grant's token on any Host and a signed-in token on its own", async () => {
    delete process.env['FRONTMCP_PUBLIC_URL'];
    const server = await serverWith({ authenticate: async () => ({ ok: true, sub: 'dana' }) });
    const redirectUri = 'http://127.0.0.1:5555/cb';
    const grantToken = (await redeem(server, await idJag(), {}, {}, 'other.example')).body['access_token'] as string;
    const browser = new CookieJar();
    const page = await httpGet(
      server.handler,
      authorizePath({ client_id: 'desktop-app', redirect_uri: redirectUri, state: 'st' }),
      HOST,
      {},
      browser,
    );
    const callback = await postForm(
      server.handler,
      '/oauth/callback',
      { pending_auth_id: inputValue(await page.text(), 'pending_auth_id') ?? '' },
      HOST,
      { origin: ISSUER },
      browser,
    );
    const code = redirectParams(callback).get('code') ?? '';
    const signedIn = (await exchangeCode(server.handler, { code, clientId: 'desktop-app', redirectUri }, HOST)).body[
      'access_token'
    ] as string;

    expect(decodeJwtPayload(grantToken)).toMatchObject({ aud: ISSUER, gty: JWT_BEARER_GRANT_TYPE });
    expect(decodeJwtPayload(signedIn)).toMatchObject({ aud: ISSUER });
    expect(decodeJwtPayload(signedIn)).not.toHaveProperty('gty');
    expect((await callToolWithToken(server.handler, 'whoami', grantToken, 'other.example')).status).toBe(200);
    expect((await callToolWithToken(server.handler, 'whoami', signedIn, HOST)).status).toBe(200);
    expect((await callToolWithToken(server.handler, 'whoami', signedIn, 'other.example')).status).toBe(401);
  });

  it('accepts its own token on an MCP request that reached it over http behind a TLS proxy it does not trust', async () => {
    delete process.env['FRONTMCP_PUBLIC_URL'];
    const pinnedIssuer = `https://${HOST}`;
    const server = await serverWith({ local: { issuer: pinnedIssuer } });

    const issued = await redeem(server, await idJag({ aud: pinnedIssuer }));
    expect(issued.status).toBe(200);
    const accessToken = issued.body['access_token'] as string;
    expect(decodeJwtPayload(accessToken)['aud']).toBe(pinnedIssuer);
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'whoami', arguments: {} },
      { headers: { host: HOST, authorization: `Bearer ${accessToken}` } },
    );
    expect((message.result as { structuredContent?: unknown }).structuredContent).toMatchObject({
      sub: 'acme:U019488227',
    });
  });

  it('with only allowed hosts, takes an ID-JAG sent on a listed Host and refuses one on another', async () => {
    process.env['FRONTMCP_ALLOWED_HOSTS'] = HOST;
    const server = await serverWith({ local: undefined });

    expect((await redeem(server, await idJag())).status).toBe(200);
    const unlisted = await redeem(server, await idJag({ aud: 'http://other.example' }), {}, {}, 'other.example');
    expect(unlisted.body['error']).toBe('invalid_grant');
  });

  it('with only allowed hosts, matches a Host an IP address is listed as, spelled out in full or in short', async () => {
    process.env['FRONTMCP_ALLOWED_HOSTS'] = '[0:0:0:0:0:0:0:1],127.1';
    const server = await serverWith({ local: undefined });
    const discovery = '/.well-known/oauth-authorization-server';

    for (const host of ['[0:0:0:0:0:0:0:1]', '127.1']) {
      const metadata = (await (await httpGet(server.handler, discovery, host)).json()) as Record<string, unknown>;
      expect(metadata['authorization_grant_profiles_supported']).toEqual([ID_JAG_GRANT_PROFILE]);
    }
    const issued = await redeem(server, await idJag({ aud: 'http://[::1]' }), {}, {}, '[0:0:0:0:0:0:0:1]');
    expect(issued.status).toBe(200);
  });

  it('with only allowed hosts, advertises the ID-JAG profile on a listed Host and not on another', async () => {
    process.env['FRONTMCP_ALLOWED_HOSTS'] = HOST;
    const server = await serverWith({ local: undefined });
    const discovery = '/.well-known/oauth-authorization-server';

    const listed = (await (await httpGet(server.handler, discovery, HOST)).json()) as Record<string, unknown>;
    const unlisted = (await (await httpGet(server.handler, discovery, 'other.example')).json()) as Record<
      string,
      unknown
    >;

    expect(listed['grant_types_supported']).toContain(JWT_BEARER_GRANT_TYPE);
    expect(listed['authorization_grant_profiles_supported']).toEqual([ID_JAG_GRANT_PROFILE]);
    expect(unlisted['grant_types_supported']).not.toContain(JWT_BEARER_GRANT_TYPE);
    expect(unlisted).not.toHaveProperty('authorization_grant_profiles_supported');
  });
});
