/**
 * A client assertion names the issuer that the authorization server metadata publishes (RFC 10070 §4). Whatever
 * configures the server's address, a client that reads the metadata and signs for the issuer it finds gets a token.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { CLIENT_ASSERTION_TYPE_JWT_BEARER } from '@frontmcp/auth';

import { httpGet, postForm } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, LogLevel, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

const CLIENT_ID = 'signing-agent';
const ENV_KEYS = ['FRONTMCP_PUBLIC_URL', 'FRONTMCP_PUBLIC_HOST', 'FRONTMCP_TRUST_PROXY', 'FRONTMCP_ALLOWED_HOSTS'];
const DISCOVERY = '/.well-known/oauth-authorization-server';

const previousEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
let privateKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'agent-1', alg: 'ES256' };
});

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

afterAll(() => {
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const localAuth = (extra: Record<string, unknown> = {}) => ({
  mode: 'local' as const,
  clientCredentials: true,
  allowedScopes: ['reports:read'],
  dcr: {
    clients: [
      {
        clientId: CLIENT_ID,
        tokenEndpointAuthMethod: 'private_key_jwt' as const,
        jwks: { keys: [publicJwk] },
        grantTypes: ['client_credentials' as const],
        scope: 'reports:read',
      },
    ],
  },
  ...extra,
});

interface Setup {
  config?: () => Record<string, unknown>;
  env?: Record<string, string>;
  /** Where the client reaches the server, when that is not `desk.example.com`. */
  host?: string;
  headers?: Record<string, string>;
  /** The path of the authorization server, after the well-known one. */
  path?: string;
  issuer: string;
}

@App({ id: 'desk', name: 'Desk' })
class DeskApp {}

const allowedHosts = (...hosts: string[]) => ({
  http: { security: { dnsRebindingProtection: { enabled: true, allowedHosts: hosts } } },
});

const setups: Array<[string, Setup]> = [
  [
    'local.issuer, written with a trailing slash and read under any Host',
    {
      config: () => ({ auth: localAuth({ local: { issuer: 'https://desk.example.com/' } }) }),
      host: 'internal:3000',
      issuer: 'https://desk.example.com',
    },
  ],
  [
    'FRONTMCP_PUBLIC_URL',
    {
      env: { FRONTMCP_PUBLIC_URL: 'https://desk.example.com' },
      host: 'internal:3000',
      issuer: 'https://desk.example.com',
    },
  ],
  [
    'FRONTMCP_PUBLIC_URL with an entry path',
    {
      env: { FRONTMCP_PUBLIC_URL: 'https://desk.example.com' },
      config: () => ({ http: { entryPath: '/mcp' } }),
      path: '/mcp',
      issuer: 'https://desk.example.com/mcp',
    },
  ],
  ['allowed hosts', { config: () => allowedHosts('desk.example.com'), issuer: 'http://desk.example.com' }],
  [
    'allowed hosts with an entry path',
    {
      config: () => ({
        http: { entryPath: '/mcp', ...allowedHosts('desk.example.com').http },
      }),
      path: '/mcp',
      issuer: 'http://desk.example.com/mcp',
    },
  ],
  [
    'allowed hosts behind a trusted proxy that ends TLS',
    {
      env: { FRONTMCP_TRUST_PROXY: '1' },
      config: () => allowedHosts('desk.example.com'),
      headers: { 'x-forwarded-proto': 'https' },
      issuer: 'https://desk.example.com',
    },
  ],
  [
    'allowed hosts behind a proxy whose headers are not trusted',
    {
      config: () => allowedHosts('desk.example.com'),
      headers: { 'x-forwarded-proto': 'https' },
      issuer: 'http://desk.example.com',
    },
  ],
  [
    'the first origin of expectedAudience',
    {
      config: () => ({ auth: localAuth({ expectedAudience: ['http://desk.example.com', 'http://help.example.com'] }) }),
      issuer: 'http://desk.example.com',
    },
  ],
  [
    'the second origin of expectedAudience, with an entry path',
    {
      config: () => ({
        auth: localAuth({ expectedAudience: ['http://desk.example.com/mcp', 'http://help.example.com/mcp'] }),
        http: { entryPath: '/mcp' },
      }),
      host: 'help.example.com',
      path: '/mcp',
      issuer: 'http://help.example.com/mcp',
    },
  ],
  [
    'an https origin of expectedAudience behind a proxy that ends TLS and whose headers are not trusted',
    {
      config: () => ({
        auth: localAuth({ expectedAudience: ['https://desk.example.com', 'https://help.example.com'] }),
      }),
      headers: { 'x-forwarded-proto': 'https' },
      issuer: 'http://desk.example.com',
    },
  ],
  ['nothing, on a loopback address', { host: 'localhost:3001', issuer: 'http://localhost:3001' }],
  [
    'nothing, on a loopback address with an entry path',
    {
      config: () => ({ http: { entryPath: '/mcp' } }),
      host: '127.0.0.1:3001',
      path: '/mcp',
      issuer: 'http://127.0.0.1:3001/mcp',
    },
  ],
];

const splitApps = (auth: Record<string, unknown>) => {
  @App({ id: 'billing', name: 'Billing', auth: localAuth() })
  class BillingApp {}
  @App({ id: 'support', name: 'Support', auth: localAuth(auth) })
  class SupportApp {}
  return { apps: [BillingApp, SupportApp], splitByApp: true, auth: undefined };
};

const splitSetups: Array<[string, Setup]> = [
  [
    'allowed hosts, for an app of a server with splitByApp',
    {
      config: () => ({ ...splitApps({}), ...allowedHosts('desk.example.com') }),
      path: '/support',
      issuer: 'http://desk.example.com/support',
    },
  ],
  [
    'FRONTMCP_PUBLIC_URL, for an app of a server with splitByApp',
    {
      env: { FRONTMCP_PUBLIC_URL: 'https://desk.example.com' },
      config: () => splitApps({}),
      path: '/support',
      issuer: 'https://desk.example.com/support',
    },
  ],
  [
    'expectedAudience, for an app of a server with splitByApp',
    {
      config: () => splitApps({ expectedAudience: ['https://desk.example.com/support'] }),
      path: '/support',
      issuer: 'http://desk.example.com/support',
    },
  ],
];

async function serve({ config, env }: Setup) {
  Object.assign(process.env, env);
  return FrontMcpInstance.createFetchHandler({
    info: { name: 'assertion-issuer', version: '1.0.0' },
    apps: [DeskApp],
    auth: localAuth(),
    logging: { level: LogLevel.Off },
    ...config?.(),
  } as FrontMcpConfigInput);
}

const assertionFor = (audience: string) =>
  new SignJWT({ jti: crypto.randomUUID() })
    .setProtectedHeader({ alg: 'ES256', kid: 'agent-1', typ: 'client-authentication+jwt' })
    .setIssuer(CLIENT_ID)
    .setSubject(CLIENT_ID)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime('2m')
    .sign(privateKey);

describe('The issuer a client assertion names', () => {
  it.each([...setups, ...splitSetups])('is the published one with %s', async (_label, setup) => {
    const { host = 'desk.example.com', headers = {}, path = '', issuer } = setup;
    const handler = await serve(setup);

    const discovery = await httpGet(handler, `${DISCOVERY}${path}`, host, headers);
    const metadata = (await discovery.json()) as { issuer: string; token_endpoint: string };
    const answer = await postForm(
      handler,
      new URL(metadata.token_endpoint).pathname,
      {
        grant_type: 'client_credentials',
        client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER,
        client_assertion: await assertionFor(metadata.issuer),
      },
      host,
      headers,
    );

    expect(metadata.issuer).toBe(issuer);
    expect(metadata).toMatchObject({
      grant_types_supported: expect.arrayContaining(['client_credentials']),
      token_endpoint_auth_methods_supported: expect.arrayContaining(['private_key_jwt']),
    });
    expect({ status: answer.status, body: await answer.json() }).toMatchObject({
      status: 200,
      body: { token_type: 'Bearer' },
    });
  });

  it('is not the token endpoint, which clients made for 1.x name', async () => {
    const handler = await serve({ config: () => allowedHosts('desk.example.com'), issuer: '' });
    const answer = await postForm(
      handler,
      '/oauth/token',
      {
        grant_type: 'client_credentials',
        client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER,
        client_assertion: await assertionFor('http://desk.example.com/oauth/token'),
      },
      'desk.example.com',
    );

    expect([answer.status, await answer.json()]).toEqual([
      401,
      { error: 'invalid_client', error_description: 'Client authentication failed' },
    ]);
  });
});
