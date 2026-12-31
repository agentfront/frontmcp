/**
 * The two sign-in extensions of MCP in `capabilities.extensions`: a server announces one over HTTP when its own
 * authorization server redeems the grant at that address, and its authorization server metadata says the same.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { CLIENT_ASSERTION_TYPE_JWT_BEARER, JWT_BEARER_GRANT_TYPE } from '@frontmcp/auth';
import {
  ENTERPRISE_MANAGED_AUTHORIZATION_EXTENSION_ID as ENTERPRISE,
  OAUTH_CLIENT_CREDENTIALS_EXTENSION_ID as MACHINE,
} from '@frontmcp/protocol';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers, httpGet, postForm } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, LogLevel, type FrontMcpConfigInput } from '../../common';
import { connect } from '../../direct';

@App({ id: 'desk', name: 'Desk' })
class DeskApp {}

const HOST = 'desk.example.com';
const ISSUER = `http://${HOST}`;
const PROVIDER = 'https://idp.example.com';
const ID_JAG_PROFILE_URN = 'urn:ietf:params:oauth:grant-profile:id-jag';
const SECRET = 'agent-test-value';

const servers: TestFetchServer[] = [];
let key: CryptoKey;
let jwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  key = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
});

afterAll(() => disposeServers(servers));

const agent = (extra: Record<string, unknown> = {}) => ({
  clientId: 'agent',
  clientSecret: SECRET,
  tokenEndpointAuthMethod: 'client_secret_post',
  grantTypes: ['client_credentials', JWT_BEARER_GRANT_TYPE],
  ...extra,
});
const machines = { clientCredentials: true };
const enterprise = () => ({
  assertionGrants: { issuers: [{ profile: 'id-jag', id: 'idp', issuer: PROVIDER, jwks: { keys: [jwk] } }] },
});
const pinned = { local: { issuer: ISSUER } };

const configOf = (auth: Record<string, unknown>) =>
  ({
    info: { name: 'auth-extensions', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off, enableConsole: false },
    auth: { mode: 'local', dcr: { clients: [agent()] }, ...auth },
  }) as unknown as FrontMcpConfigInput;

async function serve(auth: Record<string, unknown>) {
  const server = await createTestFetchServer(configOf(auth));
  servers.push(server);
  return server;
}

const sign = (typ: string, claims: Record<string, unknown>) =>
  new SignJWT({ jti: crypto.randomUUID(), ...claims })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1', typ })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);

const idJagForm = async () => ({
  grant_type: JWT_BEARER_GRANT_TYPE,
  assertion: await sign('oauth-id-jag+jwt', { iss: PROVIDER, sub: 'dana', aud: ISSUER, client_id: 'agent' }),
});

async function tokenWith(server: TestFetchServer, form: Record<string, string>, host = HOST) {
  const credentials = { client_id: 'agent', client_secret: SECRET };
  const response = await postForm(server.handler, '/oauth/token', { ...credentials, ...form }, host);
  expect(response.status).toBe(200);
  return ((await response.json()) as { access_token: string }).access_token;
}

type Extensions = Record<string, unknown> | undefined;
const signInIds = (extensions: Extensions) =>
  Object.fromEntries(Object.entries(extensions ?? {}).filter(([id]) => id === MACHINE || id === ENTERPRISE));

/** What `server/discover`, `initialize` and the authorization server metadata say about the two extensions. */
async function announcedBy({ handler }: TestFetchServer, token?: string, host = HOST) {
  const authorization: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  const { message } = await rpc20260728(handler, 'server/discover', {}, { headers: { host, ...authorization } });
  const discovered = message.result as { capabilities: { extensions?: Record<string, unknown> } };

  const initialized = await handler(
    new Request(`http://${host}/`, {
      method: 'POST',
      headers: {
        host,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...authorization,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } },
      }),
    }),
  );
  const answer = (await initialized.text()).replace(/^[\s\S]*?data: /, '');
  const session = (JSON.parse(answer) as { result: typeof discovered }).result;

  const metadata = await httpGet(handler, '/.well-known/oauth-authorization-server', host);
  const published = (metadata.headers.get('content-type') ?? '').includes('json')
    ? ((await metadata.json()) as Record<string, unknown>)
    : {};
  return {
    discover: signInIds(discovered.capabilities.extensions),
    initialize: signInIds(session.capabilities.extensions),
    grantTypes: (published['grant_types_supported'] as string[] | undefined) ?? [],
    profiles: published['authorization_grant_profiles_supported'],
    metadata: published,
  };
}

describe('The sign-in extensions a server announces', () => {
  it('are both, with an empty value, when it redeems both grants', async () => {
    const server = await serve({ ...pinned, ...machines, ...enterprise() });

    const { discover, initialize, grantTypes, profiles, metadata } = await announcedBy(
      server,
      await tokenWith(server, { grant_type: 'client_credentials' }),
    );

    expect(discover).toEqual({ [MACHINE]: {}, [ENTERPRISE]: {} });
    expect(initialize).toEqual(discover);
    expect(grantTypes).toEqual(expect.arrayContaining(['client_credentials', JWT_BEARER_GRANT_TYPE]));
    expect(profiles).toEqual([ID_JAG_PROFILE_URN]);
    expect(metadata).toMatchObject({
      issuer: ISSUER,
      token_endpoint: `${ISSUER}/oauth/token`,
      token_endpoint_auth_methods_supported: expect.arrayContaining([
        'client_secret_basic',
        'client_secret_post',
        'private_key_jwt',
      ]),
      token_endpoint_auth_signing_alg_values_supported: expect.arrayContaining(['RS256', 'ES256']),
    });
  });

  it('are the client credentials one alone without an issuer of ID-JAGs', async () => {
    const server = await serve({ ...pinned, ...machines });
    const announced = await announcedBy(server, await tokenWith(server, { grant_type: 'client_credentials' }));

    expect(announced).toMatchObject({ discover: { [MACHINE]: {} }, initialize: { [MACHINE]: {} } });
    expect(announced.discover).not.toHaveProperty([ENTERPRISE]);
    expect(announced.profiles).toBeUndefined();
  });

  it('are the enterprise one alone without the client credentials grant', async () => {
    const server = await serve({ ...pinned, ...enterprise() });
    const announced = await announcedBy(server, await tokenWith(server, await idJagForm()));

    expect(announced.discover).toEqual({ [ENTERPRISE]: {} });
    expect(announced.initialize).toEqual({ [ENTERPRISE]: {} });
    expect(announced.grantTypes).not.toContain('client_credentials');
    expect(announced.profiles).toEqual([ID_JAG_PROFILE_URN]);
  });

  it('do not have the client credentials one when no client may use the grant', async () => {
    const onlyIdJags = { dcr: { clients: [agent({ grantTypes: [JWT_BEARER_GRANT_TYPE] })] } };
    const server = await serve({ ...pinned, ...machines, ...enterprise(), ...onlyIdJags });
    const announced = await announcedBy(server, await tokenWith(server, await idJagForm()));

    expect(announced.discover).toEqual({ [ENTERPRISE]: {} });
    expect(announced.grantTypes).not.toContain('client_credentials');
  });

  it('follow the address: an address nothing configures redeems no assertion', async () => {
    const signer = agent({
      clientId: 'signer',
      clientSecret: undefined,
      tokenEndpointAuthMethod: 'private_key_jwt',
      jwks: { keys: [jwk] },
    });
    const server = await serve({ ...machines, ...enterprise(), dcr: { clients: [signer] } });
    const grantsAt = async (host: string) => {
      const metadata = await httpGet(server.handler, '/.well-known/oauth-authorization-server', host);
      return ((await metadata.json()) as { grant_types_supported: string[] }).grant_types_supported;
    };
    const LOOPBACK = 'localhost:3001';
    const assertion = await sign('JWT', { iss: 'signer', sub: 'signer', aud: `http://${LOOPBACK}` });
    const token = await tokenWith(
      server,
      {
        grant_type: 'client_credentials',
        client_id: 'signer',
        client_secret: '',
        client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER,
        client_assertion: assertion,
      },
      LOOPBACK,
    );

    expect((await announcedBy(server, token, LOOPBACK)).discover).toEqual({ [MACHINE]: {}, [ENTERPRISE]: {} });
    expect(await grantsAt(LOOPBACK)).toEqual(expect.arrayContaining(['client_credentials', JWT_BEARER_GRANT_TYPE]));
    expect(await grantsAt(HOST)).toEqual(['authorization_code', 'refresh_token']);
  });

  it('are none in public and in transparent mode', async () => {
    const issuer = await createTestJwtIssuer();
    const transparent = {
      mode: 'transparent',
      provider: issuer.issuer,
      providerConfig: { jwks: issuer.jwks },
      expectedAudience: ISSUER,
    };
    const token = await issuer.sign({ aud: ISSUER }, 'dana');
    const served = [
      await announcedBy(await serve({ mode: 'public', dcr: undefined })),
      await announcedBy(await serve({ ...transparent, dcr: undefined }), token),
    ];

    for (const { discover, initialize } of served) expect([discover, initialize]).toEqual([{}, {}]);
  });

  it('are none in process, where nobody signs in at a token endpoint', async () => {
    const client = await connect(configOf({ ...pinned, ...machines, ...enterprise() }) as never);
    const { extensions } = client.getCapabilities() as { extensions?: Record<string, unknown> };
    await client.close();

    expect(signInIds(extensions)).toEqual({});
  });
});
