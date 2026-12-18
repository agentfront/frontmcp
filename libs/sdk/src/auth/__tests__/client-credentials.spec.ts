/**
 * The `client_credentials` grant (RFC 6749 §4.4, #1574): off unless `auth.clientCredentials` is set, then open to the
 * `dcr.clients` entries that list it and authenticate with their secret or a `private_key_jwt` assertion. The token
 * names the client as a `machine` principal, carries the client's scopes at most, and has no refresh token.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { CLIENT_ASSERTION_TYPE_JWT_BEARER } from '@frontmcp/auth';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  authorizePath,
  CookieJar,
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
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../common';

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { principal: this.auth.principal, scopes: this.auth.scopes, callerKey: this.authInfo.clientId };
  }
}

@Tool({ name: 'run_report', inputSchema: {}, authorities: 'machines' })
class RunReportTool extends ToolContext {
  async execute() {
    return { ran: true };
  }
}

@Tool({ name: 'approve_refund', inputSchema: {}, authorities: 'people' })
class ApproveRefundTool extends ToolContext {
  async execute() {
    return { ran: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WhoAmITool, RunReportTool, ApproveRefundTool] })
class DeskApp {}

const warnings: string[] = [];

@LogTransport({ name: 'ClientCredentialsWarningCapture', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

const HOST = 'desk.example.com';
const RESOURCE = `http://${HOST}`;
const TOKEN_ENDPOINT = `http://${HOST}/oauth/token`;
const AGENT_ID = 'reporting-agent';
const AGENT_SECRET = 'reporting-agent-test-value';
const KEY_AGENT_ID = 'signing-agent';

const authoritiesConfig = {
  profiles: {
    machines: { attributes: { match: { 'user.principal': 'machine' } } },
    people: { attributes: { match: { 'user.principal': 'person' } } },
  },
};

const servers: TestFetchServer[] = [];
let privateKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'agent-1', alg: 'ES256', use: 'sig' };
});

afterAll(async () => {
  await disposeServers(servers);
});

async function serverWith(
  options: {
    clientCredentials?: boolean;
    extra?: Record<string, unknown>;
    future?: FrontMcpConfigInput['future'];
    captureWarnings?: boolean;
  } = {},
) {
  const auth = {
    mode: 'local',
    clientCredentials: options.clientCredentials ?? true,
    allowDefaultPublic: true,
    allowedScopes: ['reports:read', 'reports:write', 'tickets:*'],
    dcr: {
      clients: [
        {
          clientId: AGENT_ID,
          clientSecret: AGENT_SECRET,
          tokenEndpointAuthMethod: 'client_secret_basic',
          grantTypes: ['client_credentials'],
          scope: 'reports:read reports:write admin',
        },
        {
          clientId: KEY_AGENT_ID,
          tokenEndpointAuthMethod: 'private_key_jwt',
          jwks: { keys: [publicJwk] },
          grantTypes: ['client_credentials'],
          scope: 'reports:read',
        },
        {
          clientId: 'dashboard',
          clientSecret: 'dashboard-test-value',
          tokenEndpointAuthMethod: 'client_secret_post',
          redirectUris: ['http://127.0.0.1:5555/cb'],
        },
        { clientId: 'desktop-app', redirectUris: ['http://127.0.0.1:5555/cb'] },
      ],
    },
    ...options.extra,
  } as NonNullable<FrontMcpConfigInput['auth']>;
  const server = await createTestFetchServer({
    info: { name: 'client-credentials', version: '1.0.0' },
    apps: [DeskApp],
    auth,
    authorities: authoritiesConfig,
    future: options.future,
    ...(options.captureWarnings && {
      logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    }),
  });
  servers.push(server);
  return server;
}

const basic = (clientId: string, secret: string) => `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`;

async function token(server: TestFetchServer, form: Record<string, string>, headers: Record<string, string> = {}) {
  const response = await postForm(server.handler, '/oauth/token', form, HOST, headers);
  return {
    status: response.status,
    challenge: response.headers.get('www-authenticate'),
    text: await response.text(),
    get body() {
      return JSON.parse(this.text) as Record<string, unknown>;
    },
  };
}

const machineToken = (server: TestFetchServer, form: Record<string, string> = {}) =>
  token(server, { grant_type: 'client_credentials', ...form }, { authorization: basic(AGENT_ID, AGENT_SECRET) });

function clientAssertion(jti = `jti-${Math.random()}`): Promise<string> {
  return new SignJWT({ jti })
    .setProtectedHeader({ alg: 'ES256', kid: 'agent-1' })
    .setIssuer(KEY_AGENT_ID)
    .setSubject(KEY_AGENT_ID)
    .setAudience(TOKEN_ENDPOINT)
    .setIssuedAt()
    .setExpirationTime('2m')
    .sign(privateKey);
}

async function call(server: TestFetchServer, name: string, accessToken: string) {
  const { message } = await rpc20260728(
    server.handler,
    'tools/call',
    { name, arguments: {} },
    { headers: { host: HOST, authorization: `Bearer ${accessToken}` } },
  );
  const result = message.result as { structuredContent?: Record<string, unknown>; isError?: boolean } | undefined;
  return { allowed: !!result && !result.isError && !message.error, result: result?.structuredContent };
}

describe('client_credentials grant', () => {
  it('issues a machine token without a refresh token to a client authenticating with HTTP Basic', async () => {
    const server = await serverWith();

    const issued = await machineToken(server);

    expect(issued.status).toBe(200);
    expect(issued.body).toEqual({
      access_token: expect.any(String),
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'reports:read reports:write',
    });
    expect(decodeJwtPayload(issued.body['access_token'] as string)).toMatchObject({
      sub: `client:${AGENT_ID}`,
      client_id: AGENT_ID,
      gty: 'client_credentials',
      aud: RESOURCE,
      iss: RESOURCE,
    });
    const { result } = await call(server, 'whoami', issued.body['access_token'] as string);
    expect(result).toEqual({
      principal: { kind: 'machine', sub: `client:${AGENT_ID}`, clientId: AGENT_ID, grantType: 'client_credentials' },
      scopes: ['reports:read', 'reports:write'],
      callerKey: `client:${AGENT_ID}`,
    });
  });

  it('keeps the machine token and its principal with future.reservedClaims', async () => {
    const server = await serverWith({ future: { reservedClaims: true } });

    const issued = await machineToken(server);
    const accessToken = issued.body['access_token'] as string;

    expect(decodeJwtPayload(accessToken)).toMatchObject({
      sub: `client:${AGENT_ID}`,
      client_id: AGENT_ID,
      gty: 'client_credentials',
    });
    const { result } = await call(server, 'whoami', accessToken);
    expect(result?.['principal']).toEqual({
      kind: 'machine',
      sub: `client:${AGENT_ID}`,
      clientId: AGENT_ID,
      grantType: 'client_credentials',
    });
  });

  it('accepts the secret in the body (client_secret_post) and grants only the requested scopes', async () => {
    const server = await serverWith();

    const issued = await token(server, {
      grant_type: 'client_credentials',
      client_id: AGENT_ID,
      client_secret: AGENT_SECRET,
      scope: 'reports:read',
    });

    expect(issued.status).toBe(200);
    expect(issued.body['scope']).toBe('reports:read');
  });

  it('refuses a wrong secret with 401 invalid_client and a Basic challenge, without echoing the secret', async () => {
    const server = await serverWith();

    const refused = await token(
      server,
      { grant_type: 'client_credentials' },
      { authorization: basic(AGENT_ID, 'not-the-secret') },
    );

    expect(refused.status).toBe(401);
    expect(refused.body['error']).toBe('invalid_client');
    expect(refused.challenge).toMatch(/^Basic /);
    expect(refused.text).not.toContain('not-the-secret');
  });

  it('refuses an unknown client with invalid_client', async () => {
    const server = await serverWith();

    const refused = await token(server, {
      grant_type: 'client_credentials',
      client_id: 'nobody',
      client_secret: AGENT_SECRET,
    });

    expect([refused.status, refused.body['error']]).toEqual([401, 'invalid_client']);
  });

  it('refuses a public client with unauthorized_client', async () => {
    const server = await serverWith();

    const refused = await token(server, { grant_type: 'client_credentials', client_id: 'desktop-app' });

    expect([refused.status, refused.body['error']]).toEqual([400, 'unauthorized_client']);
  });

  it('refuses a confidential client that did not list the grant with unauthorized_client', async () => {
    const server = await serverWith();

    const refused = await token(server, {
      grant_type: 'client_credentials',
      client_id: 'dashboard',
      client_secret: 'dashboard-test-value',
    });

    expect([refused.status, refused.body['error']]).toEqual([400, 'unauthorized_client']);
  });

  it.each([
    ['outside the client scope', 'tickets:read'],
    ['in the client scope but outside allowedScopes', 'admin'],
  ])('refuses a scope %s with invalid_scope', async (_label, scope) => {
    const server = await serverWith();

    const refused = await machineToken(server, { scope: `reports:read ${scope}` });

    expect([refused.status, refused.body['error']]).toEqual([400, 'invalid_scope']);
  });

  it('refuses HTTP Basic together with a secret in the body with invalid_request', async () => {
    const server = await serverWith();

    const refused = await token(
      server,
      { grant_type: 'client_credentials', client_id: AGENT_ID, client_secret: AGENT_SECRET },
      { authorization: basic(AGENT_ID, AGENT_SECRET) },
    );

    expect([refused.status, refused.body['error']]).toEqual([400, 'invalid_request']);
  });

  it('refuses a resource that is not this server with invalid_target', async () => {
    const server = await serverWith();

    const refused = await machineToken(server, { resource: 'https://other.example.com/mcp' });

    expect([refused.status, refused.body['error']]).toEqual([400, 'invalid_target']);
  });

  it('refuses the grant with unsupported_grant_type and leaves it out of the metadata when it is not enabled', async () => {
    const server = await serverWith({ clientCredentials: false });

    const refused = await machineToken(server);
    const metadata = await server.handler(new Request(`${RESOURCE}/.well-known/oauth-authorization-server`));

    expect([refused.status, refused.body['error']]).toEqual([400, 'unsupported_grant_type']);
    expect(((await metadata.json()) as Record<string, unknown>)['grant_types_supported']).toEqual([
      'authorization_code',
      'refresh_token',
    ]);
  });

  it('lists the grant and private_key_jwt in the authorization server metadata when it is enabled', async () => {
    const server = await serverWith({ extra: { cimd: { enabled: false } } });

    const metadata = (await (
      await server.handler(new Request(`${RESOURCE}/.well-known/oauth-authorization-server`))
    ).json()) as Record<string, unknown>;

    expect(metadata['grant_types_supported']).toEqual(['authorization_code', 'refresh_token', 'client_credentials']);
    expect(metadata['token_endpoint_auth_methods_supported']).toContain('private_key_jwt');
  });
});

describe('client_credentials with private_key_jwt', () => {
  const assertionForm = async (assertion?: string) => ({
    grant_type: 'client_credentials',
    client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER,
    client_assertion: assertion ?? (await clientAssertion()),
  });

  it('issues a machine token for a valid assertion, taking the client from its subject', async () => {
    const server = await serverWith();

    const issued = await token(server, await assertionForm());

    expect(issued.status).toBe(200);
    expect(decodeJwtPayload(issued.body['access_token'] as string)).toMatchObject({
      sub: `client:${KEY_AGENT_ID}`,
      client_id: KEY_AGENT_ID,
      scope: 'reports:read',
    });
  });

  it('refuses an assertion presented a second time with invalid_client', async () => {
    const server = await serverWith();
    const form = await assertionForm();

    const first = await token(server, form);
    const replayed = await token(server, form);

    expect(first.status).toBe(200);
    expect([replayed.status, replayed.body['error']]).toEqual([401, 'invalid_client']);
  });

  it('refuses a request without an assertion, and one that also sends a secret', async () => {
    const server = await serverWith();

    const missing = await token(server, { grant_type: 'client_credentials', client_id: KEY_AGENT_ID });
    const both = await token(server, { ...(await assertionForm()), client_secret: 'anything' });

    expect([missing.status, missing.body['error']]).toEqual([401, 'invalid_client']);
    expect([both.status, both.body['error']]).toEqual([400, 'invalid_request']);
  });
});

describe('client_credentials with private_key_jwt on a server that names no address', () => {
  const OTHER_HOST = 'billing.example.com';
  const STRICT = { strictRequestHost: true };
  const assertionFor = (audience: string) =>
    new SignJWT({ jti: `jti-${Math.random()}` })
      .setProtectedHeader({ alg: 'ES256', kid: 'agent-1' })
      .setIssuer(KEY_AGENT_ID)
      .setSubject(KEY_AGENT_ID)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('2m')
      .sign(privateKey);
  const tokenUnder = async (server: TestFetchServer, host: string, audience: string) => {
    const response = await postForm(
      server.handler,
      '/oauth/token',
      {
        grant_type: 'client_credentials',
        client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER,
        client_assertion: await assertionFor(audience),
      },
      host,
    );
    return { status: response.status, body: JSON.parse(await response.text()) as Record<string, unknown> };
  };

  it('takes an assertion for the token endpoint of the Host the request names, as earlier 1.x releases did', async () => {
    const server = await serverWith();

    const answer = await tokenUnder(server, OTHER_HOST, `http://${OTHER_HOST}/oauth/token`);

    expect(answer.status).toBe(200);
  });

  it('with future.strictRequestHost, refuses an assertion for another server’s token endpoint under its Host', async () => {
    const server = await serverWith({ future: STRICT });

    const answer = await tokenUnder(server, OTHER_HOST, `http://${OTHER_HOST}/oauth/token`);

    expect([answer.status, answer.body['error']]).toEqual([401, 'invalid_client']);
    expect(answer.body['access_token']).toBeUndefined();
  });

  it('with future.strictRequestHost, refuses an assertion for its own Host too, since the client chooses it', async () => {
    const server = await serverWith({ future: STRICT });

    const answer = await tokenUnder(server, HOST, TOKEN_ENDPOINT);

    expect([answer.status, answer.body['error']]).toEqual([401, 'invalid_client']);
  });

  it('with future.strictRequestHost, takes an assertion for its loopback address, for local development', async () => {
    const server = await serverWith({ future: STRICT });

    const answer = await tokenUnder(server, 'localhost:3001', 'http://localhost:3001/oauth/token');

    expect(answer.status).toBe(200);
    expect(typeof answer.body['access_token']).toBe('string');
  });

  it('with future.strictRequestHost, takes an assertion for the address local.issuer names', async () => {
    const server = await serverWith({ future: STRICT, extra: { local: { issuer: `http://${HOST}` } } });

    const answer = await tokenUnder(server, OTHER_HOST, TOKEN_ENDPOINT);

    expect(answer.status).toBe(200);
  });

  it('with future.strictRequestHost, notes a refused assertion only when the request carries one', async () => {
    const server = await serverWith({ future: STRICT, captureWarnings: true });
    warnings.length = 0;
    const refusedNotes = () => warnings.filter((message) => message.includes('client assertion refused'));

    const secretAnswer = await postForm(
      server.handler,
      '/oauth/token',
      { grant_type: 'client_credentials' },
      OTHER_HOST,
      { authorization: basic(AGENT_ID, AGENT_SECRET) },
    );
    expect(secretAnswer.status).toBe(200);
    expect(refusedNotes()).toEqual([]);

    await tokenUnder(server, OTHER_HOST, `http://${OTHER_HOST}/oauth/token`);
    expect(refusedNotes()).toHaveLength(1);
  });

  it('with auth.expectedAudience alone, takes an assertion for the token endpoint of the Host, as before', async () => {
    const server = await serverWith({ extra: { expectedAudience: RESOURCE } });

    const answer = await tokenUnder(server, OTHER_HOST, `http://${OTHER_HOST}/oauth/token`);

    expect(answer.status).toBe(200);
  });

  it('with future.strictRequestHost and auth.expectedAudience, refuses an assertion for the Host’s endpoint', async () => {
    const server = await serverWith({ future: STRICT, extra: { expectedAudience: RESOURCE } });

    const answer = await tokenUnder(server, OTHER_HOST, `http://${OTHER_HOST}/oauth/token`);

    expect([answer.status, answer.body['error']]).toEqual([401, 'invalid_client']);
    expect(answer.body['access_token']).toBeUndefined();
  });

  it('with future.strictRequestHost and auth.expectedAudience, takes an assertion for the address it lists', async () => {
    const server = await serverWith({ future: STRICT, extra: { expectedAudience: [RESOURCE] } });

    expect((await tokenUnder(server, OTHER_HOST, TOKEN_ENDPOINT)).status).toBe(200);
    expect((await tokenUnder(server, HOST, TOKEN_ENDPOINT)).status).toBe(200);
  });

  it('with future.strictRequestHost and a non-URL auth.expectedAudience, refuses every assertion', async () => {
    const server = await serverWith({ future: STRICT, extra: { expectedAudience: 'desk-api' } });

    expect((await tokenUnder(server, HOST, TOKEN_ENDPOINT)).status).toBe(401);
  });

  it('with future.strictRequestHost, takes an assertion for a host the allowed hosts name', async () => {
    const previous = process.env['FRONTMCP_ALLOWED_HOSTS'];
    process.env['FRONTMCP_ALLOWED_HOSTS'] = HOST;
    try {
      const server = await serverWith({ future: STRICT });

      expect((await tokenUnder(server, HOST, TOKEN_ENDPOINT)).status).toBe(200);
    } finally {
      if (previous === undefined) delete process.env['FRONTMCP_ALLOWED_HOSTS'];
      else process.env['FRONTMCP_ALLOWED_HOSTS'] = previous;
    }
  });
});

describe('the machine principal on tools', () => {
  it('lets a machine run a machines-only tool that an anonymous caller is refused', async () => {
    const server = await serverWith();
    const machine = (await machineToken(server)).body['access_token'] as string;
    const anonymous = (await token(server, { grant_type: 'anonymous', client_id: 'desktop-app' })).body[
      'access_token'
    ] as string;

    expect((await call(server, 'run_report', machine)).allowed).toBe(true);
    expect((await call(server, 'whoami', anonymous)).result?.['principal']).toMatchObject({ kind: 'anonymous' });
    expect((await call(server, 'run_report', anonymous)).allowed).toBe(false);
  });

  it('refuses a machine a people-only tool', async () => {
    const server = await serverWith();
    const machine = (await machineToken(server)).body['access_token'] as string;

    expect((await call(server, 'approve_refund', machine)).allowed).toBe(false);
  });

  it('is not held to publicAccess, which limits anonymous callers only', async () => {
    const server = await serverWith({ extra: { publicAccess: { tools: ['whoami'], prompts: [] } } });
    const machine = (await machineToken(server)).body['access_token'] as string;

    expect((await call(server, 'run_report', machine)).allowed).toBe(true);
  });
});

describe('the client: subject namespace', () => {
  /** Sign a person in on the local page, the verifier naming `sub`, and return the callback's response. */
  async function signIn(server: TestFetchServer): Promise<Response> {
    const browser = new CookieJar();
    const page = await httpGet(
      server.handler,
      authorizePath({ client_id: 'desktop-app', redirect_uri: 'http://127.0.0.1:5555/cb', state: 'st' }),
      HOST,
      {},
      browser,
    );
    const callback = await postForm(
      server.handler,
      '/oauth/callback',
      { pending_auth_id: inputValue(await page.text(), 'pending_auth_id') ?? '' },
      HOST,
      { origin: RESOURCE },
      browser,
    );
    return callback;
  }

  const personNamed = (sub: string, claims?: Record<string, unknown>) => ({
    authenticate: async () => ({ ok: true, sub, claims }),
  });

  it('refuses a person sign-in whose subject starts with client: while the grant is on', async () => {
    const server = await serverWith({ extra: personNamed(`client:${AGENT_ID}`) });

    expect((await signIn(server)).status).toBe(400);
  });

  it('signs in a person whose subject starts with client: on a server without the grant, and any other subject', async () => {
    const off = await serverWith({ clientCredentials: false, extra: personNamed(`client:${AGENT_ID}`) });
    const on = await serverWith({ extra: personNamed(AGENT_ID) });

    expect([(await signIn(off)).status, (await signIn(on)).status]).toEqual([302, 302]);
  });

  it('keeps a person a person with future.reservedClaims when the verifier returns gty and client_id', async () => {
    const machineLooking = { gty: 'client_credentials', client_id: 'person-1' };
    const server = await serverWith({
      future: { reservedClaims: true },
      extra: personNamed('person-1', machineLooking),
    });

    const code = redirectParams(await signIn(server)).get('code') ?? '';
    const issued = await exchangeCode(
      server.handler,
      { code, clientId: 'desktop-app', redirectUri: 'http://127.0.0.1:5555/cb' },
      HOST,
    );
    const accessToken = issued.body['access_token'] as string;

    expect(decodeJwtPayload(accessToken)).not.toHaveProperty('gty');
    const { result } = await call(server, 'whoami', accessToken);
    expect(result?.['principal']).toMatchObject({ kind: 'person', sub: 'person-1' });
  });
});
