/**
 * The tokens a server issues name it (`frontmcp_server`, its `info.name`). While nothing configures the server's
 * address, it serves only tokens that name it or name no server. A configured address (FRONTMCP_PUBLIC_URL,
 * `local.issuer`, `expectedAudience`, allowed hosts) decides as before, and one other than `local.issuer` says so at
 * startup. With `future.strictRequestHost`, only `local.issuer` skips the check of the server a token names.
 */
import 'reflect-metadata';

import { SignJWT } from 'jose';

import { ISSUING_SERVER_CLAIM } from '@frontmcp/auth';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  authorizePath,
  callToolWithToken,
  decodeJwtPayload,
  disposeServers,
  exchangeCode,
  httpGet,
  inputValue,
  postForm,
  redirectParams,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import {
  App,
  HttpRoute,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../common';
import { HttpRouteContext } from '../../common/interfaces/http-route.interface';
import { type LocalPrimaryAuth } from '../instances/instance.local-primary-auth';
import { ISSUING_SERVER_NOT_CHECKED_WARNING } from '../request-host-checks';

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { sub: this.auth.user.sub };
  }
}

@HttpRoute({ method: 'GET', path: '/api/me', auth: 'bearer' })
class MeRoute extends HttpRouteContext {
  handle() {
    return { sub: this.auth.user.sub };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WhoAmITool], routes: [MeRoute] })
class DeskApp {}

const warnings: string[] = [];

@LogTransport({ name: 'IssuingServerWarningCapture', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

const CAPTURE_WARNINGS = {
  logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
} as Partial<FrontMcpConfigInput>;
const STRICT = { future: { strictRequestHost: true } } as Partial<FrontMcpConfigInput>;

const JWT_SECRET = 'i'.repeat(64);
const CLIENT_ID = 'desk-client';
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';
const AGENT = { id: 'desk-agent', secret: 'desk-agent-secret-0123456789abcdef0123' };
const DESK = 'desk.example.com';
const BILLING = 'billing.example.com';
const ENV_KEYS = ['JWT_SECRET', 'FRONTMCP_PUBLIC_URL', 'FRONTMCP_PUBLIC_HOST', 'FRONTMCP_ALLOWED_HOSTS'] as const;

type AuthConfig = NonNullable<FrontMcpConfigInput['auth']>;

const servers: TestFetchServer[] = [];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

beforeAll(() => {
  process.env['JWT_SECRET'] = JWT_SECRET;
});

afterEach(() => {
  delete process.env['FRONTMCP_PUBLIC_URL'];
  delete process.env['FRONTMCP_PUBLIC_HOST'];
  delete process.env['FRONTMCP_ALLOWED_HOSTS'];
});

afterAll(async () => {
  await disposeServers(servers);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function localAuth(extra: Record<string, unknown> = {}): AuthConfig {
  return {
    mode: 'local',
    clientCredentials: true,
    dcr: {
      clients: [
        { clientId: CLIENT_ID, redirectUris: [REDIRECT_URI] },
        {
          clientId: AGENT.id,
          clientSecret: AGENT.secret,
          tokenEndpointAuthMethod: 'client_secret_post',
          grantTypes: ['client_credentials'],
        },
      ],
    },
    ...extra,
  } as AuthConfig;
}

async function serverNamed(
  name: string,
  auth: AuthConfig = localAuth(),
  extra: Partial<FrontMcpConfigInput> = {},
): Promise<TestFetchServer> {
  const server = await createTestFetchServer({ info: { name, version: '1.0.0' }, apps: [DeskApp], auth, ...extra });
  servers.push(server);
  return server;
}

function localAuthOf(server: TestFetchServer): LocalPrimaryAuth {
  return server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth;
}

async function signIn(server: TestFetchServer, host: string): Promise<{ access: string; refresh: string }> {
  const page = await httpGet(
    server.handler,
    authorizePath({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, scope: 'openid', state: 's' }),
    host,
  );
  const pendingAuthId = inputValue(await page.text(), 'pending_auth_id') ?? '';
  const callback = await httpGet(
    server.handler,
    `/oauth/callback?${new URLSearchParams({ pending_auth_id: pendingAuthId, email: 'nour@example.com' })}`,
    host,
  );
  const code = redirectParams(callback).get('code') ?? '';
  const tokens = await exchangeCode(server.handler, { code, clientId: CLIENT_ID, redirectUri: REDIRECT_URI }, host);
  expect(tokens.status).toBe(200);
  return { access: String(tokens.body['access_token']), refresh: String(tokens.body['refresh_token']) };
}

async function grant(server: TestFetchServer, host: string, form: Record<string, string>): Promise<string> {
  const response = await postForm(server.handler, '/oauth/token', form, host);
  expect(response.status).toBe(200);
  return String(((await response.json()) as Record<string, unknown>)['access_token']);
}

async function bearerStatus(server: TestFetchServer, path: string, token: string, host: string): Promise<number> {
  const response = await server.handler(
    new Request(`http://${host}${path}`, { headers: { host, authorization: `Bearer ${token}` } }),
  );
  await response.body?.cancel().catch(() => undefined);
  return response.status;
}

/** A token signed with JWT_SECRET for `server` at `host`, as it would issue one, naming `issuingServer` (or none). */
function tokenFor(server: TestFetchServer, host: string, issuingServer?: string): Promise<string> {
  const auth = localAuthOf(server);
  const request = { headers: { host }, protocol: 'http' } as never;
  return new SignJWT({
    sub: 'user-1',
    scope: 'openid',
    ...(issuingServer && { [ISSUING_SERVER_CLAIM]: issuingServer }),
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(auth.issuerFor(request))
    .setAudience(`http://${host}`)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(new TextEncoder().encode(JWT_SECRET));
}

describe('the tokens a server issues name it', () => {
  let desk: TestFetchServer;

  beforeAll(async () => {
    desk = await serverNamed('desk', localAuth({ allowDefaultPublic: true }));
  });

  it('on the access token of a sign-in and on the one a refresh issues', async () => {
    const { access, refresh } = await signIn(desk, DESK);
    const refreshed = await grant(desk, DESK, {
      grant_type: 'refresh_token',
      refresh_token: refresh,
      client_id: CLIENT_ID,
    });

    expect(decodeJwtPayload(access)[ISSUING_SERVER_CLAIM]).toBe('desk');
    expect(decodeJwtPayload(refreshed)[ISSUING_SERVER_CLAIM]).toBe('desk');
  });

  it('on an anonymous-grant token and a client_credentials token', async () => {
    const anonymous = await grant(desk, DESK, { grant_type: 'anonymous', client_id: CLIENT_ID });
    const machine = await grant(desk, DESK, {
      grant_type: 'client_credentials',
      client_id: AGENT.id,
      client_secret: AGENT.secret,
    });

    expect(decodeJwtPayload(anonymous)[ISSUING_SERVER_CLAIM]).toBe('desk');
    expect(decodeJwtPayload(machine)[ISSUING_SERVER_CLAIM]).toBe('desk');
  });

  it('whatever claim of that name an authenticate() verifier returns', async () => {
    const warnings: string[] = [];
    const auth = localAuthOf(desk);
    const claims = auth.accessTokenClaims(
      { sub: 'user-1' },
      ['openid'],
      { customClaims: { [ISSUING_SERVER_CLAIM]: 'billing', plan: 'pro' } },
      (message) => warnings.push(message),
    );
    const token = await auth.signAccessToken({ sub: 'user-1' }, ['openid'], undefined, {
      customClaims: { [ISSUING_SERVER_CLAIM]: 'billing' },
    });

    expect(claims[ISSUING_SERVER_CLAIM]).toBeUndefined();
    expect(claims['plan']).toBe('pro');
    expect(warnings).toEqual([expect.stringContaining(`"${ISSUING_SERVER_CLAIM}"`)]);
    expect(decodeJwtPayload(token)[ISSUING_SERVER_CLAIM]).toBe('desk');
  });
});

describe('a server with no configured address', () => {
  let desk: TestFetchServer;
  let billing: TestFetchServer;

  beforeAll(async () => {
    desk = await serverNamed('desk');
    billing = await serverNamed('billing');
  });

  it('follows the request for its address', () => {
    expect(localAuthOf(desk).addressFollowsRequest()).toBe(true);
  });

  it("refuses another server's token on a tool call, userinfo and a bearer route", async () => {
    const { access } = await signIn(billing, BILLING);

    for (const host of [BILLING, DESK]) {
      expect((await callToolWithToken(desk.handler, 'whoami', access, host)).status).toBe(401);
      expect(await bearerStatus(desk, '/oauth/userinfo', access, host)).toBe(401);
      expect(await bearerStatus(desk, '/api/me', access, host)).toBe(401);
    }
    expect((await callToolWithToken(billing.handler, 'whoami', access, BILLING)).status).toBe(200);
  });

  it("refuses another server's anonymous and client_credentials tokens", async () => {
    const open = await serverNamed('open', localAuth({ allowDefaultPublic: true }));
    const anonymous = await grant(open, BILLING, { grant_type: 'anonymous', client_id: CLIENT_ID });
    const machine = await grant(billing, BILLING, {
      grant_type: 'client_credentials',
      client_id: AGENT.id,
      client_secret: AGENT.secret,
    });

    expect((await callToolWithToken(desk.handler, 'whoami', anonymous, BILLING)).status).toBe(401);
    expect((await callToolWithToken(desk.handler, 'whoami', machine, BILLING)).status).toBe(401);
    expect((await callToolWithToken(billing.handler, 'whoami', machine, BILLING)).status).toBe(200);
  });

  it('names itself on the tokens sign-in and refresh issue', async () => {
    const { access, refresh } = await signIn(desk, BILLING);
    const refreshed = await grant(desk, BILLING, {
      grant_type: 'refresh_token',
      refresh_token: refresh,
      client_id: CLIENT_ID,
    });

    expect((await callToolWithToken(billing.handler, 'whoami', access, BILLING)).status).toBe(401);
    expect((await callToolWithToken(billing.handler, 'whoami', refreshed, BILLING)).status).toBe(401);
  });

  it('serves the tokens of a server with the same name, as replicas share them', async () => {
    const replica = await serverNamed('desk');
    const { access } = await signIn(desk, DESK);

    const call = await callToolWithToken(replica.handler, 'whoami', access, DESK);

    expect(call.status).toBe(200);
    expect(call.result?.['sub']).toBeDefined();
  });

  it('serves a token that names no issuing server, as tokens signed elsewhere with JWT_SECRET do', async () => {
    const token = await tokenFor(desk, DESK);

    expect((await callToolWithToken(desk.handler, 'whoami', token, DESK)).status).toBe(200);
    expect(await bearerStatus(desk, '/oauth/userinfo', token, DESK)).toBe(200);
    expect(await bearerStatus(desk, '/api/me', token, DESK)).toBe(200);
  });

  it('serves a token that names it, and refuses one with the same issuer and audience that names another', async () => {
    expect((await callToolWithToken(desk.handler, 'whoami', await tokenFor(desk, DESK, 'desk'), DESK)).status).toBe(
      200,
    );
    expect((await callToolWithToken(desk.handler, 'whoami', await tokenFor(desk, DESK, 'billing'), DESK)).status).toBe(
      401,
    );
  });
});

describe('a configured address with future.strictRequestHost', () => {
  it.each<[string, () => Promise<TestFetchServer>]>([
    [
      'FRONTMCP_PUBLIC_URL',
      () => {
        process.env['FRONTMCP_PUBLIC_URL'] = `http://${DESK}`;
        return serverNamed('desk-pinned-s', localAuth(), STRICT);
      },
    ],
    [
      'FRONTMCP_PUBLIC_HOST',
      () => {
        process.env['FRONTMCP_PUBLIC_HOST'] = DESK;
        return serverNamed('desk-host-s', localAuth(), STRICT);
      },
    ],
    [
      'expectedAudience',
      () => serverNamed('desk-audience-s', localAuth({ expectedAudience: `http://${DESK}` }), STRICT),
    ],
    [
      'dnsRebindingProtection.allowedHosts',
      () =>
        serverNamed('desk-hosts-s', localAuth(), {
          ...STRICT,
          http: { security: { dnsRebindingProtection: { allowedHosts: [DESK] } } },
        } as Partial<FrontMcpConfigInput>),
    ],
    [
      'FRONTMCP_ALLOWED_HOSTS',
      () => {
        process.env['FRONTMCP_ALLOWED_HOSTS'] = DESK;
        return serverNamed('desk-env-hosts-s', localAuth(), STRICT);
      },
    ],
  ])('with %s, refuses a token whose issuer and audience match when it names another server', async (_l, start) => {
    const server = await start();

    expect(localAuthOf(server).addressFollowsRequest()).toBe(false);
    expect(
      (await callToolWithToken(server.handler, 'whoami', await tokenFor(server, DESK, 'billing'), DESK)).status,
    ).toBe(401);
    expect((await callToolWithToken(server.handler, 'whoami', await tokenFor(server, DESK), DESK)).status).toBe(200);
  });

  it('with local.issuer, serves a token whose issuer and audience match whichever server it names', async () => {
    const server = await serverNamed('desk-issuer-s', localAuth({ local: { issuer: `http://${DESK}` } }), STRICT);

    expect(
      (await callToolWithToken(server.handler, 'whoami', await tokenFor(server, DESK, 'billing'), DESK)).status,
    ).toBe(200);
  });

  it('refuses a token a sibling whose address follows the Host issued under this server’s Host', async () => {
    const sibling = await serverNamed('billing-unpinned-s');
    const { access } = await signIn(sibling, DESK);
    const strict = await serverNamed('desk-listed-s', localAuth(), {
      ...STRICT,
      http: { security: { dnsRebindingProtection: { allowedHosts: [DESK] } } },
    } as Partial<FrontMcpConfigInput>);
    const lenient = await serverNamed('desk-listed-l', localAuth(), {
      http: { security: { dnsRebindingProtection: { allowedHosts: [DESK] } } },
    } as Partial<FrontMcpConfigInput>);

    expect(decodeJwtPayload(access)['frontmcp_server']).toBe('billing-unpinned-s');
    expect((await callToolWithToken(strict.handler, 'whoami', access, DESK)).status).toBe(401);
    expect((await callToolWithToken(lenient.handler, 'whoami', access, DESK)).status).toBe(200);
  });
});

describe('a configured address decides as before', () => {
  it.each<[string, () => Promise<TestFetchServer>]>([
    [
      'FRONTMCP_PUBLIC_URL',
      () => {
        process.env['FRONTMCP_PUBLIC_URL'] = `http://${DESK}`;
        return serverNamed('desk-pinned');
      },
    ],
    [
      'FRONTMCP_PUBLIC_HOST',
      () => {
        process.env['FRONTMCP_PUBLIC_HOST'] = DESK;
        return serverNamed('desk-host');
      },
    ],
    ['local.issuer', () => serverNamed('desk-issuer', localAuth({ local: { issuer: `http://${DESK}` } }))],
    ['expectedAudience', () => serverNamed('desk-audience', localAuth({ expectedAudience: `http://${DESK}` }))],
    [
      'dnsRebindingProtection.allowedHosts',
      () =>
        serverNamed('desk-hosts', localAuth(), {
          http: { security: { dnsRebindingProtection: { allowedHosts: [DESK] } } },
        } as Partial<FrontMcpConfigInput>),
    ],
    [
      'FRONTMCP_ALLOWED_HOSTS',
      () => {
        process.env['FRONTMCP_ALLOWED_HOSTS'] = DESK;
        return serverNamed('desk-env-hosts');
      },
    ],
  ])('with %s, a token whose issuer and audience match is served whichever server it names', async (_label, start) => {
    const server = await start();

    expect(localAuthOf(server).addressFollowsRequest()).toBe(false);
    expect(
      (await callToolWithToken(server.handler, 'whoami', await tokenFor(server, DESK, 'billing'), DESK)).status,
    ).toBe(200);
  });

  it('with FRONTMCP_PUBLIC_URL, tokens are checked against the configured address as before', async () => {
    const billing = await serverNamed('billing-pinned');
    const { access } = await signIn(billing, BILLING);
    process.env['FRONTMCP_PUBLIC_URL'] = `http://${DESK}`;
    const desk = await serverNamed('desk-pinned-2');

    expect((await callToolWithToken(desk.handler, 'whoami', access, BILLING)).status).toBe(401);
  });

  it.each<[string, () => Promise<TestFetchServer>]>([
    [
      'FRONTMCP_PUBLIC_URL',
      () => {
        process.env['FRONTMCP_PUBLIC_URL'] = `http://${DESK}`;
        return serverNamed('desk-pinned-w', localAuth(), CAPTURE_WARNINGS);
      },
    ],
    [
      'expectedAudience',
      () => serverNamed('desk-audience-w', localAuth({ expectedAudience: `http://${DESK}` }), CAPTURE_WARNINGS),
    ],
    [
      'dnsRebindingProtection.allowedHosts',
      () =>
        serverNamed('desk-hosts-w', localAuth(), {
          ...CAPTURE_WARNINGS,
          http: { security: { dnsRebindingProtection: { allowedHosts: [DESK] } } },
        } as Partial<FrontMcpConfigInput>),
    ],
  ])(
    'with %s and no local.issuer, warns once at startup that it does not check the issuing server',
    async (_l, start) => {
      warnings.length = 0;
      await start();

      const found = warnings.filter((message) => message === ISSUING_SERVER_NOT_CHECKED_WARNING);
      expect(found).toHaveLength(1);
      expect(found[0]).toContain('future: { strictRequestHost: true }');
    },
  );

  it.each<[string, () => Promise<TestFetchServer>]>([
    ['no configured address', () => serverNamed('desk-open-w', localAuth(), CAPTURE_WARNINGS)],
    [
      'local.issuer',
      () => serverNamed('desk-issuer-w', localAuth({ local: { issuer: `http://${DESK}` } }), CAPTURE_WARNINGS),
    ],
    [
      'future.strictRequestHost',
      () => {
        process.env['FRONTMCP_PUBLIC_URL'] = `http://${DESK}`;
        return serverNamed('desk-strict-w', localAuth(), { ...CAPTURE_WARNINGS, ...STRICT });
      },
    ],
  ])('with %s, says nothing about the issuing server at startup', async (_label, start) => {
    warnings.length = 0;
    await start();

    expect(warnings.filter((message) => message === ISSUING_SERVER_NOT_CHECKED_WARNING)).toEqual([]);
  });

  it('with an allow-list that turns dnsRebindingProtection off, the address follows the request again', async () => {
    const server = await serverNamed('desk-off', localAuth(), {
      http: { security: { dnsRebindingProtection: { enabled: false, allowedHosts: [DESK] } } },
    } as Partial<FrontMcpConfigInput>);

    expect(localAuthOf(server).addressFollowsRequest()).toBe(true);
  });
});
