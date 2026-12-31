/**
 * A server on Vercel that configures no address, driven over the Node handler and the fetch handler: what it says about
 * itself is what it accepts, so a client that signs for, or asks a token for, the addresses in its metadata gets in.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';

import { CimdService, CLIENT_ASSERTION_TYPE_JWT_BEARER, DpopKey } from '@frontmcp/auth';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  authorizePath,
  CookieJar,
  decodeJwtPayload,
  httpGet,
  inputValue,
  PKCE_VERIFIER,
  postForm,
  redirectParams,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import {
  App,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import type { WebFetchHandler } from '../../transport/web-fetch-handler';

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { sub: this.auth.user.sub };
  }
}

@Tool({ name: 'crm_contact', inputSchema: {}, authProviders: ['crm'] })
class CrmContactTool extends ToolContext {
  async execute() {
    return {};
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WhoAmITool, CrmContactTool] })
class DeskApp {}

const warnings: string[] = [];

@LogTransport({ name: 'WarningCapture', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

const HOST = 'desk.example.org';
const OTHER_DOMAIN = 'www.example.org';
// ChatGPT may name the token endpoint as well as the issuer
const CIMD_CLIENT = 'https://chatgpt.com/oauth/client.json';
const REDIRECT = 'http://127.0.0.1:5555/cb';
const LOCAL_AUTH = { mode: 'local', dpop: {} } as AuthConfig;
const ENV_KEYS = [
  'JWT_SECRET',
  'FRONTMCP_PUBLIC_URL',
  'FRONTMCP_PUBLIC_HOST',
  'FRONTMCP_ALLOWED_HOSTS',
  'FRONTMCP_TRUST_PROXY',
  'VERCEL',
  'VERCEL_ENV',
  'VERCEL_PROJECT_PRODUCTION_URL',
];

type AuthConfig = NonNullable<FrontMcpConfigInput['auth']>;
type StartHandler = (config: FrontMcpConfigInput) => Promise<WebFetchHandler>;

const closers: Array<() => Promise<unknown>> = [];
const savedEnv: Record<string, string | undefined> = {};
let clientKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  clientKey = pair.privateKey;
  const publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'desk-1', alg: 'ES256', use: 'sig' };
  jest.spyOn(CimdService.prototype, 'resolveClientMetadata').mockResolvedValue({
    isCimdClient: true,
    metadata: {
      client_id: CIMD_CLIENT,
      client_name: 'Desk companion',
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'private_key_jwt',
      jwks: { keys: [publicJwk] },
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    },
    fromCache: true,
  });
});

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env['JWT_SECRET'] = 's'.repeat(32);
  Object.assign(process.env, { VERCEL: '1', VERCEL_ENV: 'production', VERCEL_PROJECT_PRODUCTION_URL: HOST });
});

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

afterAll(() => jest.restoreAllMocks());

/** The Node handler, behind a listener without TLS, as Vercel runs it. */
async function startNodeHandler(config: FrontMcpConfigInput): Promise<WebFetchHandler> {
  const listener = (await FrontMcpInstance.createHandler(config)) as http.RequestListener;
  const server = http.createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address() as AddressInfo;
  return async (request) => {
    const { pathname, search } = new URL(request.url);
    const body = await request.text();
    return new Promise((resolve, reject) => {
      const headers = Object.fromEntries(request.headers);
      const sent = http.request(
        { host: '127.0.0.1', port, path: `${pathname}${search}`, method: request.method, headers, agent: false },
        async (response) => {
          const text = (await response.toArray()).join('');
          const named = Object.entries(response.headersDistinct).flatMap(([name, values]) =>
            (values ?? []).map((value): [string, string] => [name, value]),
          );
          resolve(new Response(text || null, { status: response.statusCode, headers: named }));
        },
      );
      sent.on('error', reject).end(body);
    });
  };
}

async function startFetchHandler(config: FrontMcpConfigInput): Promise<WebFetchHandler> {
  const { handler, instance } = await createTestFetchServer(config);
  closers.push(() => instance.disposeScopes());
  return handler;
}

const serverConfig = (auth: AuthConfig): FrontMcpConfigInput => ({
  info: { name: 'desk', version: '1.0.0' },
  apps: [DeskApp],
  http: { entryPath: '/mcp' },
  logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
  auth,
});

async function documentAt(handler: WebFetchHandler, url: string): Promise<Record<string, unknown>> {
  const { host, pathname } = new URL(url);
  const response = await httpGet(handler, pathname, host);
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

function callWhoAmI(handler: WebFetchHandler, headers: Record<string, string>, host = HOST) {
  return rpc20260728(
    handler,
    'tools/call',
    { name: 'whoami', arguments: {} },
    { path: '/mcp', headers: { host, ...headers } },
  );
}

/** What a client learns from a refused call: the resource it asks a token for, and the server that issues it. */
async function discover(handler: WebFetchHandler, host = HOST) {
  const refused = await callWhoAmI(handler, {}, host);
  expect(refused.status).toBe(401);
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(refused.headers.get('www-authenticate') ?? '')?.[1] ?? '';
  const { resource, authorization_servers } = await documentAt(handler, metadataUrl);
  return { metadataUrl, resource: String(resource), issuer: (authorization_servers as string[])[0] };
}

async function authorizationServerOf(handler: WebFetchHandler, issuer: string) {
  const { origin, pathname } = new URL(issuer);
  return documentAt(handler, `${origin}/.well-known/oauth-authorization-server${pathname}`);
}

function assertionFor(audience: string): Promise<string> {
  return new SignJWT({ jti: crypto.randomUUID() })
    .setProtectedHeader({ alg: 'ES256', kid: 'desk-1' })
    .setIssuer(CIMD_CLIENT)
    .setSubject(CIMD_CLIENT)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime('2m')
    .sign(clientKey);
}

async function signIn(handler: WebFetchHandler, audience: string, headers: Record<string, string> = {}, host = HOST) {
  const browser = new CookieJar();
  const query = { client_id: CIMD_CLIENT, redirect_uri: REDIRECT, state: 's1' };
  const page = await httpGet(handler, authorizePath(query), host, {}, browser);
  const form = { pending_auth_id: inputValue(await page.text(), 'pending_auth_id') ?? '', email: 'nour@example.com' };
  const callback = await postForm(handler, '/oauth/callback', form, host, { origin: `https://${host}` }, browser);
  const exchange = {
    grant_type: 'authorization_code',
    code: redirectParams(callback).get('code') ?? '',
    redirect_uri: REDIRECT,
    code_verifier: PKCE_VERIFIER,
    client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER,
    client_assertion: await assertionFor(audience),
  };
  const response = await postForm(handler, '/oauth/token', exchange, host, headers);
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe.each<[string, StartHandler]>([
  ['the Node handler', startNodeHandler],
  ['the fetch handler', startFetchHandler],
])('a server on Vercel with no configured address, on %s', (_name, start) => {
  it('names its production address with https everywhere', async () => {
    const handler = await start(serverConfig(LOCAL_AUTH));

    const { metadataUrl, resource, issuer } = await discover(handler);
    const metadata = await authorizationServerOf(handler, issuer);

    expect(new URL(metadataUrl).origin).toBe(`https://${HOST}`);
    expect([resource, issuer]).toEqual([`https://${HOST}/mcp`, `https://${HOST}/mcp`]);
    expect(metadata).toMatchObject({ issuer, token_endpoint: `https://${HOST}/oauth/token` });
  });

  it.each(['issuer', 'token_endpoint'])(
    'signs in a client whose assertion names the %s of the metadata',
    async (field) => {
      const handler = await start(serverConfig(LOCAL_AUTH));
      const { resource, issuer } = await discover(handler);
      const metadata = await authorizationServerOf(handler, issuer);

      const issued = await signIn(handler, String(metadata[field]));

      expect(issued.status).toBe(200);
      const accessToken = String(issued.body['access_token']);
      expect(decodeJwtPayload(accessToken)).toMatchObject({ iss: issuer, aud: resource });
      expect((await callWhoAmI(handler, { authorization: `Bearer ${accessToken}` })).status).toBe(200);
    },
  );

  it('takes DPoP proofs for the token endpoint and the resource it names', async () => {
    const handler = await start(serverConfig(LOCAL_AUTH));
    const { resource, issuer } = await discover(handler);
    const { token_endpoint } = await authorizationServerOf(handler, issuer);
    const key = await DpopKey.generate();

    const issued = await signIn(handler, issuer, { dpop: await key.proof('POST', String(token_endpoint)) });

    expect(issued.body['token_type']).toBe('DPoP');
    const accessToken = String(issued.body['access_token']);
    const dpop = await key.proof('POST', resource, { accessToken });
    expect((await callWhoAmI(handler, { authorization: `DPoP ${accessToken}`, dpop })).status).toBe(200);
  });

  it("takes a provider's token for the resource it names, in transparent mode", async () => {
    const provider = await createTestJwtIssuer();
    const auth = { mode: 'transparent', provider: provider.issuer, providerConfig: { jwks: provider.jwks } };
    const handler = await start(serverConfig(auth as AuthConfig));
    const { resource } = await discover(handler);

    const accepted = await provider.sign({ aud: resource }, 'nour');
    expect((await callWhoAmI(handler, { authorization: `Bearer ${accepted}` })).status).toBe(200);
  });

  it('names another domain of the project with https too, and takes no assertion for it', async () => {
    const handler = await start(serverConfig(LOCAL_AUTH));
    const { resource, issuer } = await discover(handler, OTHER_DOMAIN);

    expect(resource).toBe(`https://${OTHER_DOMAIN}/mcp`);
    warnings.length = 0;
    expect((await signIn(handler, issuer, {}, OTHER_DOMAIN)).body['error']).toBe('invalid_client');
    expect(warnings).toContainEqual(
      expect.stringMatching(/wrong_audience.*desk\.example\.org.*set FRONTMCP_PUBLIC_URL/),
    );
  });

  it.each([
    ['FRONTMCP_PUBLIC_URL', { FRONTMCP_PUBLIC_URL: 'https://mcp.example.com' }, LOCAL_AUTH],
    ['local.issuer', {}, { ...LOCAL_AUTH, local: { issuer: 'https://mcp.example.com/mcp' } } as AuthConfig],
  ])('names the address of %s before the one of Vercel', async (_setting, env, auth) => {
    Object.assign(process.env, env);
    const handler = await start(serverConfig(auth));

    expect((await discover(handler)).issuer).toBe('https://mcp.example.com/mcp');
  });

  it('keeps issuing under its http:// issuer from before with local.issuer, for a resource with https', async () => {
    const issuer = `http://${HOST}/mcp`;
    const handler = await start(serverConfig({ ...LOCAL_AUTH, local: { issuer } } as AuthConfig));

    const accessToken = String((await signIn(handler, issuer)).body['access_token']);

    expect(decodeJwtPayload(accessToken)).toMatchObject({ iss: issuer, aud: `https://${HOST}/mcp` });
    expect((await callWhoAmI(handler, { authorization: `Bearer ${accessToken}` })).status).toBe(200);
  });

  it('names a preview deployment by its own host, never by the production address', async () => {
    process.env['VERCEL_ENV'] = 'preview';
    const handler = await start(serverConfig(LOCAL_AUTH));

    expect((await discover(handler, 'desk-git-main.example.app')).issuer).toBe('http://desk-git-main.example.app/mcp');
  });
});

describe('a link to connect an account, made without a request on Vercel', () => {
  async function linkOrigin(auth: AuthConfig): Promise<string> {
    const provider = {
      name: 'crm',
      scope: 'user',
      loading: 'lazy',
      origins: ['https://crm.example.com'],
      factory: async () => null,
      connect: { verify: async () => ({ ok: false, message: 'no' }) },
    };
    const server = await FrontMcpInstance.createDirect({
      ...serverConfig(auth),
      authProvidersVault: { providers: [provider] },
    } as unknown as FrontMcpConfigInput);
    closers.push(() => server.dispose());
    const result = await server.callTool('crm_contact', {}, { authContext: { user: { sub: 'nour' } } });
    return new URL(String(result._meta?.['authUrl'])).origin;
  }

  it("leads to Vercel's production address, or to the address the server configures", async () => {
    expect(await linkOrigin(LOCAL_AUTH)).toBe(`https://${HOST}`);
    const issuer = 'https://mcp.example.com/mcp';
    expect(await linkOrigin({ ...LOCAL_AUTH, local: { issuer } } as AuthConfig)).toBe('https://mcp.example.com');
  });

  it('does not lead to the address of Vercel with FRONTMCP_PUBLIC_HOST', async () => {
    process.env['FRONTMCP_PUBLIC_HOST'] = 'mcp.example.com';

    expect(new URL(await linkOrigin(LOCAL_AUTH)).hostname).toBe('localhost');
  });
});
