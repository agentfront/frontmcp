/**
 * Identity assertions (ID-JAG, SEP-990): with `auth.idJag`, the token endpoint redeems an ID-JAG an enterprise
 * identity provider issued for a registered client, for an access token naming the asserted user.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { ID_JAG_GRANT_PROFILE, JWT_BEARER_GRANT_TYPE } from '@frontmcp/auth';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { decodeJwtPayload, disposeServers, httpGet, postForm } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { sub: this.auth.user.sub, principal: this.auth.principal.kind, scopes: this.auth.scopes };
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

async function serverWith(extra: Record<string, unknown> = {}) {
  const auth = {
    mode: 'local',
    allowedScopes: ['chat.read', 'chat.history'],
    idJag: { issuers: [{ issuer: IDP, jwks: { keys: [idpJwk] }, subjectPrefix: 'acme:' }] },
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
  options: { typ?: string; key?: CryptoKey; expiresIn?: string } = {},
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
    .setProtectedHeader({ alg: 'ES256', kid: 'idp-1', typ: options.typ ?? 'oauth-id-jag+jwt' })
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? '5m')
    .sign(options.key ?? idpKey);
}

const basic = (clientId: string, secret: string) => `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`;

async function redeem(server: TestFetchServer, assertion: string, form: Record<string, string> = {}, headers = {}) {
  const response = await postForm(
    server.handler,
    '/oauth/token',
    { grant_type: JWT_BEARER_GRANT_TYPE, assertion, ...form },
    HOST,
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
      email: 'dana@acme.example',
      iss: ISSUER,
      aud: ISSUER,
      frontmcp_server: 'id-jag',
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

  it('accepts the same ID-JAG again while it is valid (draft §4.4.3)', async () => {
    const server = await serverWith();
    const assertion = await idJag();

    expect((await redeem(server, assertion)).status).toBe(200);
    expect((await redeem(server, assertion)).status).toBe(200);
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
    const server = await serverWith({ idJag: { issuers: [{ issuer: IDP, jwks: { keys: [idpJwk] } }] } });

    const refused = await redeem(server, await makeAssertion());

    expect(refused.status).toBe(400);
    expect(refused.body['error']).toBe('invalid_grant');
  });

  it('refuses a subject from an unprefixed issuer that would pass as a user of a prefixed one', async () => {
    const server = await serverWith({
      idJag: {
        issuers: [
          { issuer: IDP, jwks: { keys: [idpJwk] } },
          { issuer: 'https://other.idp.example', jwks: { keys: [idpJwk] }, subjectPrefix: 'other:' },
        ],
      },
    });

    expect((await redeem(server, await idJag({ sub: 'U1' }))).status).toBe(200);
    const posing = await redeem(server, await idJag({ sub: 'other:U1' }));
    expect(posing.status).toBe(400);
    expect(posing.body['error']).toBe('invalid_grant');
  });

  it('puts the asserted tenant in the token only when its issuer may name it', async () => {
    const server = await serverWith({
      tenant: 'tenant',
      idJag: {
        issuers: [
          { issuer: IDP, jwks: { keys: [idpJwk] }, subjectPrefix: 'acme:', tenants: ['acme'] },
          { issuer: 'https://other.idp.example', jwks: { keys: [idpJwk] }, subjectPrefix: 'other:' },
        ],
      },
    });

    const issued = await redeem(server, await idJag({ tenant: 'acme' }));
    expect(issued.status).toBe(200);
    expect(decodeJwtPayload(issued.body['access_token'] as string)['tenant']).toBe('acme');

    for (const claims of [{ tenant: 'globex' }, { iss: 'https://other.idp.example', tenant: 'acme' }]) {
      const refused = await redeem(server, await idJag(claims));
      expect(refused.status).toBe(400);
      expect(refused.body['error']).toBe('invalid_grant');
    }
  });

  it.each([
    ['two issuers without a subjectPrefix', [{}, {}]],
    ['two issuers with the same subjectPrefix', [{ subjectPrefix: 'acme:' }, { subjectPrefix: 'acme:' }]],
    ['an http jwksUri off this machine', [{ jwks: undefined, jwksUri: 'http://acme.idp.example/keys' }]],
    [
      'two issuers listing the same tenant',
      [
        { subjectPrefix: 'acme:', tenants: ['acme'] },
        { subjectPrefix: 'other:', tenants: ['acme'] },
      ],
    ],
  ])('refuses to start with %s', async (_case, overrides) => {
    const issuers = overrides.map((override, index) => ({
      issuer: `${IDP}/${index}`,
      jwks: { keys: [idpJwk] },
      ...override,
    }));
    await expect(serverWith({ idJag: { issuers } })).rejects.toThrow(/subjectPrefix|jwksUri|tenant/);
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

  it('refuses the grant on a server without auth.idJag', async () => {
    const server = await serverWith({ idJag: undefined });
    const refused = await redeem(server, await idJag());
    expect(refused.body['error']).toBe('unsupported_grant_type');
  });

  it('advertises the grant and the ID-JAG profile in the authorization server metadata', async () => {
    const withIdJag = await httpGet((await serverWith()).handler, '/.well-known/oauth-authorization-server', HOST);
    const metadata = (await withIdJag.json()) as Record<string, unknown>;
    expect(metadata['grant_types_supported']).toContain(JWT_BEARER_GRANT_TYPE);
    expect(metadata['authorization_grant_profiles_supported']).toEqual([ID_JAG_GRANT_PROFILE]);

    const without = await httpGet(
      (await serverWith({ idJag: undefined })).handler,
      '/.well-known/oauth-authorization-server',
      HOST,
    );
    const plain = (await without.json()) as Record<string, unknown>;
    expect(plain['grant_types_supported']).not.toContain(JWT_BEARER_GRANT_TYPE);
    expect(plain).not.toHaveProperty('authorization_grant_profiles_supported');
  });
});
