/**
 * Remote mode and the claims of the provider's sign-in. FrontMCP's token takes the provider's `sub`, `email` and
 * `name`. By default nothing else is added (this default does not change in 2.0), and the first sign-in whose
 * provider sends other claims logs a debug line, not a warning, naming `providerConfig.forwardClaims`. With it, the listed claims are added, under the names it gives them; the
 * ones it does not list stay out, and a claim FrontMCP sets itself (`sub`, `scope`, `roles`) is never overwritten.
 */
import 'reflect-metadata';

import * as dns from 'node:dns';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  approveClient,
  authorizePath,
  decodeJwtPayload,
  disposeServers,
  exchangeCode,
  httpGet,
  redirectParams,
  runProviderCallback,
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
import { type Scope } from '../../scope/scope.instance';

jest.mock('node:dns', () => ({ promises: { lookup: jest.fn() } }));
jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  pinnedFetch: () => (input: string | URL, init?: RequestInit) => fetch(input, init),
}));

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { sub: this.auth.user.sub };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WhoAmITool] })
class DeskApp {}

const warnings: string[] = [];
const debugLines: string[] = [];

@LogTransport({ name: 'ForwardClaimsWarnings', description: 'Keeps the warnings and debug lines for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
    if (record.level === LogLevel.Debug) debugLines.push(record.message);
  }
}

const IDP = 'https://accounts.idp.example.com';
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';
const HOST = 'desk.example.com';
const NOTE = 'List the ones to add in providerConfig.forwardClaims';

/** What the provider's userinfo endpoint says of the user. */
const USERINFO = {
  sub: 'idp|nour',
  email: 'nour@example.com',
  name: 'Nour',
  tenant: 'acme',
  groups: ['admins'],
  roles: ['owner'],
  scope: 'everything',
};
let userinfo: Record<string, unknown> = USERINFO;

const realFetch = globalThis.fetch;

beforeAll(() => {
  (dns.promises.lookup as unknown as jest.Mock).mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (!url.hostname.endsWith('idp.example.com')) return realFetch(input, init);
    if (url.href === `${IDP}/token`) {
      return Response.json({ access_token: 'idp-access-token', token_type: 'Bearer', expires_in: 3600 });
    }
    if (url.href === `${IDP}/userinfo`) return Response.json(userinfo);
    // The provider's metadata, which remote mode reads its endpoints from by default (BC2-024)
    if (url.href === `${IDP}/.well-known/oauth-authorization-server`) {
      return Response.json({
        issuer: IDP,
        authorization_endpoint: `${IDP}/authorize`,
        token_endpoint: `${IDP}/token`,
        userinfo_endpoint: `${IDP}/userinfo`,
        jwks_uri: `${IDP}/.well-known/jwks.json`,
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
});

const servers: TestFetchServer[] = [];

afterAll(async () => {
  globalThis.fetch = realFetch;
  await disposeServers(servers);
});

beforeEach(() => {
  userinfo = USERINFO;
  warnings.length = 0;
  debugLines.length = 0;
});

async function remoteServer(providerConfig: Record<string, unknown> = {}) {
  const server = await createTestFetchServer({
    info: { name: 'remote-desk', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Debug, enableConsole: false, transports: [WarningCapture] },
    auth: {
      mode: 'remote',
      provider: IDP,
      clientId: 'desk-upstream',
      clientSecret: 'upstream-secret',
      providerConfig: { id: 'idp', ...providerConfig },
    },
  } as FrontMcpConfigInput);
  servers.push(server);
  return { server, scope: server.instance.getScopes()[0] as Scope };
}

/** Sign in through the stand-in provider; returns the claims of the token FrontMCP mints. */
async function signIn(providerConfig?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { server, scope } = await remoteServer(providerConfig);
  const registration = await server.handler(
    new Request(`http://${HOST}/oauth/register`, {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none' }),
    }),
  );
  const clientId = String(((await registration.json()) as Record<string, unknown>)['client_id']);
  const authorize = await httpGet(
    server.handler,
    authorizePath({ client_id: clientId, redirect_uri: REDIRECT_URI, scope: 'openid', state: 'client-state' }),
    HOST,
  );
  const providerState = redirectParams(authorize).get('state') ?? '';
  const approval = await runProviderCallback(scope, 'idp', { code: 'idp-code', state: providerState }, HOST);
  const callback = await approveClient(scope, approval, HOST);
  const code = redirectParams(callback).get('code') ?? '';
  const tokens = await exchangeCode(server.handler, { code, clientId, redirectUri: REDIRECT_URI }, HOST);
  expect(tokens.status).toBe(200);
  return decodeJwtPayload(String(tokens.body['access_token']));
}

describe("remote mode and the provider's claims", () => {
  // First: the debug line is logged once per process
  it('adds only the claims forwardClaims lists, and never one FrontMCP sets itself', async () => {
    const claims = await signIn({ forwardClaims: ['tenant', 'scope', 'roles', 'sub'] });

    expect(claims['tenant']).toBe('acme');
    expect(claims['groups']).toBeUndefined();
    expect(claims['sub']).toBe('idp|nour');
    expect(claims['scope']).not.toBe('everything');
    expect(claims['roles']).toBeUndefined();
    expect(debugLines.filter((message) => message.includes(NOTE))).toHaveLength(0);
  });

  it('adds a claim under the name a forwardClaims record gives it', async () => {
    const claims = await signIn({ forwardClaims: { roles: 'idp_roles', groups: 'idp_groups' } });

    expect(claims['idp_roles']).toEqual(['owner']);
    expect(claims['idp_groups']).toEqual(['admins']);
    expect(claims['roles']).toBeUndefined();
    expect(claims['tenant']).toBeUndefined();
  });

  it('adds none of them by default, with one debug line, not a warning, naming the option', async () => {
    const first = await signIn();
    const second = await signIn();

    for (const claims of [first, second]) {
      expect(claims['sub']).toBe('idp|nour');
      expect(claims['email']).toBe('nour@example.com');
      expect(claims['tenant']).toBeUndefined();
      expect(claims['groups']).toBeUndefined();
      expect(claims['roles']).toBeUndefined();
    }
    expect(debugLines.filter((message) => message.includes(NOTE))).toHaveLength(1);
    expect(warnings.filter((message) => message.includes(NOTE))).toHaveLength(0);
  });

  it('says so in the token unless the provider verified the email, and nothing without an email', async () => {
    for (const says of [{ email_verified: false }, { email_verified: 'false' }, {}]) {
      userinfo = { ...USERINFO, ...says };
      expect(await signIn()).toMatchObject({ email: 'nour@example.com', email_verified: false });
    }

    for (const says of [{ email_verified: true }, { email_verified: 'true' }, { email: undefined }]) {
      userinfo = { ...USERINFO, ...says };
      expect(await signIn()).not.toHaveProperty('email_verified');
    }
  });

  it('takes the word of `verifiesEmail` where the provider says nothing', async () => {
    userinfo = USERINFO;
    expect(await signIn({ verifiesEmail: true })).not.toHaveProperty('email_verified');
    userinfo = { ...USERINFO, email_verified: false };
    expect(await signIn({ verifiesEmail: true })).toMatchObject({ email_verified: false });
  });
});
