/**
 * Workload Authorization Grants (draft-carleton-workload-authz-grant-02): a workload identity platform signs a grant
 * for an agent with no user, and the agent redeems it at FrontMCP's token endpoint for a token naming the workload.
 */
import { createServer, request as httpRequest, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { DpopKey, ID_JAG_GRANT_PROFILE, JWT_BEARER_GRANT_TYPE } from '@frontmcp/auth';
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-agent-auth/src/main.ts';
const IDP_ISSUER = 'https://idp.agent-auth.example.test';
const PARTNER_ISSUER = 'https://partner-idp.agent-auth.example.test';
const WAG_GRANT_PROFILE = 'urn:ietf:params:oauth:grant-profile:wag';
const AGENT_ID = 'enterprise-agent';
const AGENT_SECRET = 'agent-auth-e2e-value';
const ISSUER_NAMES = ['iss_x', 'iss_y', 'shared', 'accounts', 'denied', 'moved'] as const;

type IssuerName = (typeof ISSUER_NAMES)[number] | 'unknown';

interface IssuerKey {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JWK;
}

const issuerKeys = new Map<string, IssuerKey>();
const keySetServedAt = new Map<string, number>();
let platform: HttpServer;
let platformUrl: string;
let idpKey: CryptoKey;
let idpJwks: string;
let server: TestServer;
let baseUrl: string;
let audience: string;

async function newIssuerKey(name: string, generation: number): Promise<IssuerKey> {
  const pair = await generateKeyPair('ES256');
  const kid = `${name}-${generation}`;
  return { kid, privateKey: pair.privateKey, publicJwk: { ...(await exportJWK(pair.publicKey)), kid, alg: 'ES256' } };
}

const issuerUrl = (name: IssuerName) => `${platformUrl}/issuers/${name}`;

/** A workload identity platform: one path issuer per name, OIDC discovery on iss_x, a key rotation and a redirect. */
function startPlatform(): Promise<void> {
  platform = createServer((request, response) => {
    const url = request.url ?? '';
    const json = (status: number, body: unknown) =>
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (url === '/issuers/iss_x/.well-known/openid-configuration') {
      json(200, { issuer: issuerUrl('iss_x'), jwks_uri: `${issuerUrl('iss_x')}/jwks` });
      return;
    }
    if (url === '/issuers/moved/jwks') {
      response.writeHead(302, { location: `${issuerUrl('iss_y')}/jwks` }).end();
      return;
    }
    if (url === '/issuers/iss_x/rotate' && request.method === 'POST') {
      void newIssuerKey('iss_x', 2).then((key) => {
        issuerKeys.set('iss_x', key);
        json(200, { kid: key.kid });
      });
      return;
    }
    const keySet = /^\/issuers\/([a-z_]+)\/jwks$/.exec(url);
    const key = keySet ? issuerKeys.get(keySet[1]) : undefined;
    if (keySet && key) {
      keySetServedAt.set(keySet[1], Date.now());
      json(200, { keys: [key.publicJwk] });
      return;
    }
    json(404, { error: 'not_found' });
  });
  return new Promise<void>((resolve) => platform.listen(0, '127.0.0.1', () => resolve())).then(() => {
    platformUrl = `http://127.0.0.1:${(platform.address() as AddressInfo).port}`;
  });
}

interface GrantOptions {
  typ?: string;
  key?: IssuerKey;
}

/** A grant shaped like a hosted agent platform's: `aud` as an array, `nbf`, workspace, agent and platform claims. */
async function wag(name: IssuerName, claims: Record<string, unknown> = {}, options: GrantOptions = {}) {
  const now = Math.floor(Date.now() / 1000);
  const key = options.key ?? issuerKeys.get(name) ?? issuerKeys.get('iss_x');
  if (!key) throw new Error(`no key for ${name}`);
  return new SignJWT({
    iss: issuerUrl(name),
    sub: 'agent-7',
    aud: [audience],
    jti: `jti-${Math.random()}`,
    iat: now,
    nbf: now,
    exp: now + 120,
    workspace: 'ws-1',
    agent_id: 'agent-7',
    platform: 'example-platform',
    nickname: 'Report bot',
    ...claims,
  })
    .setProtectedHeader({ alg: 'ES256', kid: key.kid, typ: options.typ ?? 'oauth-wag+jwt' })
    .sign(key.privateKey);
}

function idJag(claims: Record<string, unknown> = {}, typ = 'oauth-id-jag+jwt'): Promise<string> {
  return new SignJWT({
    iss: IDP_ISSUER,
    sub: 'dana',
    client_id: AGENT_ID,
    aud: audience,
    scope: 'chat.read',
    jti: `jti-${Math.random()}`,
    ...claims,
  })
    .setProtectedHeader({ alg: 'ES256', typ })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(idpKey);
}

interface TokenAnswer {
  status: number;
  headers: Headers;
  body: Record<string, unknown>;
}

async function redeemAt(
  target: string,
  assertion: string,
  form: Array<[string, string]> = [],
  headers: Record<string, string> = {},
  withResource = true,
): Promise<TokenAnswer> {
  const body = new URLSearchParams([
    ['grant_type', JWT_BEARER_GRANT_TYPE],
    ['assertion', assertion],
    ...(withResource ? ([['resource', audience]] as Array<[string, string]>) : []),
    ...form,
  ]);
  const response = await fetch(`${target}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: body.toString(),
  });
  return {
    status: response.status,
    headers: response.headers,
    body: (await response.json()) as Record<string, unknown>,
  };
}

const redeem = (assertion: string, form: Array<[string, string]> = [], headers: Record<string, string> = {}) =>
  redeemAt(baseUrl, assertion, form, headers);

const claimsOf = (token: unknown) =>
  JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString()) as Record<string, unknown>;

const basic = (secret: string) => `Basic ${Buffer.from(`${AGENT_ID}:${secret}`).toString('base64')}`;

async function callTool(token: unknown, name: string, args: Record<string, unknown> = {}) {
  const client = await McpTestClient.create({
    baseUrl,
    transport: 'streamable-http',
    auth: { token: String(token) },
  }).buildAndConnect();
  try {
    return await client.tools.call(name, args);
  } finally {
    await client.disconnect();
  }
}

async function tokenFor(name: IssuerName, claims: Record<string, unknown> = {}): Promise<string> {
  const answer = await redeem(await wag(name, claims));
  expect(answer.status).toBe(200);
  return String(answer.body['access_token']);
}

/** POST to `url` with the `Host` header given, which fetch does not let a caller set. */
function postWithHost(
  url: string,
  host: string,
  body: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      url,
      { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', host } },
      (response) => {
        let text = '';
        response.on('data', (chunk) => (text += chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(text || '{}') }));
      },
    );
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

beforeAll(async () => {
  for (const name of ISSUER_NAMES) issuerKeys.set(name, await newIssuerKey(name, 1));
  const pair = await generateKeyPair('ES256');
  idpKey = pair.privateKey;
  idpJwks = JSON.stringify({ keys: [await exportJWK(pair.publicKey)] });
  await startPlatform();
  server = await TestServer.start({
    command: `npx tsx ${SERVER_ENTRY}`,
    project: 'demo-e2e-agent-auth',
    startupTimeout: 60000,
    env: { IDP_JWKS: idpJwks, AGENT_SECRET, WAG_PLATFORM: platformUrl, HOST_CHECK: 'off' },
    debug: process.env['DEBUG'] === '1',
  });
  baseUrl = server.info.baseUrl;
  const metadata = (await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json()) as {
    issuer: string;
  };
  audience = metadata.issuer;
}, 90000);

afterAll(async () => {
  if (server) await server.stop();
  await new Promise((resolve) => platform?.close(resolve));
});

describe('WAG redemption', () => {
  it('advertises the jwt-bearer grant with the id-jag and wag profiles', async () => {
    const metadata = (await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json()) as Record<
      string,
      unknown
    >;
    expect(metadata['grant_types_supported']).toContain(JWT_BEARER_GRANT_TYPE);
    expect(metadata['authorization_grant_profiles_supported']).toEqual([ID_JAG_GRANT_PROFILE, WAG_GRANT_PROFILE]);
  });

  it('redeems a grant from a path issuer found by discovery, for a token naming the workload', async () => {
    const answer = await redeem(await wag('iss_x', { scope: 'chat.read' }), [['scope', 'chat.read chat.history']]);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ token_type: 'Bearer', expires_in: 300, scope: 'chat.read' });
    expect(answer.body).not.toHaveProperty('refresh_token');
    const claims = claimsOf(answer.body['access_token']);
    expect(claims).toMatchObject({
      iss: audience,
      aud: audience,
      sub: 'wag:platform-x:agent-7',
      gty: WAG_GRANT_PROFILE,
      wag: { iss: issuerUrl('iss_x'), sub: 'agent-7', entry: 'platform-x' },
    });
    for (const name of ['nickname', 'workspace', 'agent_id', 'platform', 'nbf']) {
      expect(claims).not.toHaveProperty(name);
    }
  });

  it('gives a tool the workload principal, a machine with the WAG gty and no client', async () => {
    const token = await tokenFor('iss_x');
    const whoami = await callTool(token, 'whoami');
    expect(whoami).toBeSuccessful();
    expect(whoami.json<Record<string, unknown>>()).toMatchObject({ sub: 'wag:platform-x:agent-7' });
    const principal = await callTool(token, 'principal');
    expect(principal.json<{ principal: Record<string, unknown> }>().principal).toEqual({
      kind: 'machine',
      sub: 'wag:platform-x:agent-7',
      grantType: WAG_GRANT_PROFILE,
      workload: { issuer: issuerUrl('iss_x'), subject: 'agent-7', entry: 'platform-x' },
    });
  });

  it('refuses the agent a tool for the admin role, whatever roles its grant names', async () => {
    const token = await tokenFor('iss_x', { roles: ['admin'] });
    // A tool the caller's roles do not allow is not listed for it
    expect(await callTool(token, 'admin-report')).toBeError('TOOL_NOT_FOUND');
  });

  it('accepts typ in any case and with application/, and refuses another typ', async () => {
    expect((await redeem(await wag('iss_x', {}, { typ: 'OAUTH-WAG+JWT' }))).status).toBe(200);
    expect((await redeem(await wag('iss_x', {}, { typ: 'application/oauth-wag+jwt' }))).status).toBe(200);
    const plain = await redeem(await wag('iss_x', {}, { typ: 'JWT' }));
    expect(plain.status).toBe(400);
    expect(plain.body['error']).toBe('invalid_grant');
  });

  it.each([
    ['an untrusted issuer', () => wag('unknown')],
    ['another audience', () => wag('iss_x', { aud: ['https://other.example'] })],
    ['an expired grant', () => wag('iss_x', { iat: now() - 200, nbf: now() - 200, exp: now() - 100 })],
    ['an iat in the future', () => wag('iss_x', { iat: now() + 300, nbf: now(), exp: now() + 400 })],
    ['a policy returning false', () => wag('denied')],
  ])('refuses %s with invalid_grant', async (_case, grant) => {
    const answer = await redeem(await grant());
    expect(answer.status).toBe(400);
    expect(answer.body['error']).toBe('invalid_grant');
    expect(answer.body).not.toHaveProperty('access_token');
  });

  it('refuses a grant redeemed again inside the clock tolerance after its exp', async () => {
    const grant = await wag('iss_x', { exp: now() + 2 });
    expect((await redeem(grant)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const replay = await redeem(grant);
    expect(replay.status).toBe(400);
    expect(String(replay.body['error_description'])).toContain('already redeemed');
  });

  it('refuses a missing and a repeated resource with invalid_target', async () => {
    const missing = await redeemAt(baseUrl, await wag('iss_x'), [], {}, false);
    const repeated = await redeem(await wag('iss_x'), [['resource', audience]]);
    expect(missing.body['error']).toBe('invalid_target');
    expect(repeated.body['error']).toBe('invalid_target');
  });

  it('refuses a grant whose scope claim is not a string, and issues nothing', async () => {
    const answer = await redeem(await wag('iss_x', { scope: ['chat.read'] }));
    expect(answer.status).toBe(400);
    expect(answer.body['error']).toBe('invalid_grant');
    expect(answer.body).not.toHaveProperty('access_token');
  });

  it('issues a token with no scope under an entry that lists none', async () => {
    const answer = await redeem(await wag('shared', { tenant: 'a' }), [['scope', 'chat.read']]);
    expect(answer.status).toBe(200);
    expect(answer.body['scope']).toBe('');
  });

  it('takes client credentials when they authenticate, and never binds the token to the client', async () => {
    const accepted = await redeem(await wag('iss_x'), [], { authorization: basic(AGENT_SECRET) });
    expect(accepted.status).toBe(200);
    expect(claimsOf(accepted.body['access_token'])).not.toHaveProperty('client_id');
    const refused = await redeem(await wag('iss_x'), [], { authorization: basic('wrong-value') });
    expect(refused.status).toBe(401);
    expect(refused.body['error']).toBe('invalid_client');
  });

  it('refuses a grant bound to a DPoP key when the request has no proof', async () => {
    const key = await DpopKey.generate();
    const answer = await redeem(await wag('iss_x', { cnf: { jkt: key.thumbprint } }));
    expect(answer.status).toBe(400);
    expect(answer.body['error']).toBe('invalid_grant');
  });

  it('takes the entry of a shared issuer from its tenant claim, and the tenant from the entry', async () => {
    const teamA = claimsOf(await tokenFor('shared', { tenant: 'a' }));
    const teamB = claimsOf(await tokenFor('shared', { tenant: 'b' }));
    expect(teamA).toMatchObject({ sub: 'wag:team-a:agent-7', tenant: 'a' });
    expect(teamB).toMatchObject({ sub: 'wag:team-b:agent-7', tenant: 'b' });
  });

  it('maps aud_tenant to the tenant of each account', async () => {
    expect(claimsOf(await tokenFor('accounts', { aud_tenant: 'acct-1' }))['tenant']).toBe('acme');
    expect(claimsOf(await tokenFor('accounts', { aud_tenant: 'acct-2' }))['tenant']).toBe('globex');
    const unknown = await redeem(await wag('accounts', { aud_tenant: 'acct-3' }));
    expect(unknown.body['error']).toBe('invalid_grant');
  });

  it('keeps the stores of agents of tenants a and b, and of a person with the same sub, apart', async () => {
    const teamA = await tokenFor('shared', { tenant: 'a', sub: 'dana' });
    const teamB = await tokenFor('shared', { tenant: 'b', sub: 'dana' });
    expect(await callTool(teamA, 'note', { op: 'set', key: 'plan' })).toBeSuccessful();
    expect((await callTool(teamA, 'note', { op: 'get', key: 'plan' })).json<{ present: boolean }>().present).toBe(true);
    expect((await callTool(teamB, 'note', { op: 'get', key: 'plan' })).json<{ present: boolean }>().present).toBe(
      false,
    );

    const person = await redeem(await idJag({ sub: 'dana', tenant: 'acme' }), [], {
      authorization: basic(AGENT_SECRET),
    });
    expect(person.status).toBe(200);
    expect(claimsOf(person.body['access_token'])['sub']).toBe('dana');
    expect(
      (await callTool(person.body['access_token'], 'note', { op: 'get', key: 'plan' })).json<{ present: boolean }>()
        .present,
    ).toBe(false);
  });

  it('gives an agent and a person with the same sub separate rate-limit buckets', async () => {
    const agent = await tokenFor('iss_x', { sub: 'dana' });
    const person = await redeem(await idJag({ sub: 'dana' }), [], { authorization: basic(AGENT_SECRET) });
    expect(claimsOf(agent)['sub']).toBe('wag:platform-x:dana');
    for (let call = 0; call < 2; call++) expect(await callTool(agent, 'counter')).toBeSuccessful();
    expect(await callTool(agent, 'counter')).toBeError();
    expect(await callTool(person.body['access_token'], 'counter')).toBeSuccessful();
  });

  it('admits one agent under maxAgents: 1 and refuses a second', async () => {
    expect((await redeem(await wag('iss_y', { sub: 'first' }))).status).toBe(200);
    const second = await redeem(await wag('iss_y', { sub: 'second' }));
    expect(second.status).toBe(400);
    expect(String(second.body['error_description'])).toContain('an administrator of this server must raise the limit');
  });

  it('answers 503 with Retry-After and no token when the key URL redirects', async () => {
    const answer = await redeem(await wag('moved'));
    expect(answer.status).toBe(503);
    expect(answer.body['error']).toBe('temporarily_unavailable');
    expect(answer.headers.get('retry-after')).toBe('30');
    expect(answer.body).not.toHaveProperty('access_token');
  });

  it('takes the pinned issuer, not a Host naming another server', async () => {
    const tokenUrl = `${baseUrl}/oauth/token`;
    const form = (assertion: string, resource: string) =>
      new URLSearchParams({ grant_type: JWT_BEARER_GRANT_TYPE, assertion, resource }).toString();
    const forOther = await postWithHost(tokenUrl, 'other.example', form(await wag('iss_x'), 'http://other.example'));
    expect(forOther.body['error']).toBe('invalid_target');
    const pinned = await postWithHost(tokenUrl, 'other.example', form(await wag('iss_x'), audience));
    expect(pinned.status).toBe(200);
    expect(claimsOf(pinned.body['access_token'])).toMatchObject({ iss: audience, aud: audience });
  });

  describe('next to ID-JAG', () => {
    it('still redeems an ID-JAG with client authentication', async () => {
      const answer = await redeem(await idJag(), [], { authorization: basic(AGENT_SECRET) });
      expect(answer.status).toBe(200);
      expect(claimsOf(answer.body['access_token'])['sub']).toBe('dana');
    });

    it('refuses an ID-JAG without client authentication from an issuer listed under both profiles', async () => {
      const answer = await redeem(await idJag());
      expect(answer.status).toBe(400);
      expect(answer.body['error']).toBe('invalid_request');
      expect(answer.body).not.toHaveProperty('access_token');
    });

    it('refuses a WAG from an issuer listed only under id-jag with invalid_grant', async () => {
      const grant = await new SignJWT({ iss: PARTNER_ISSUER, sub: 'agent-7', aud: audience, jti: 'partner-1' })
        .setProtectedHeader({ alg: 'ES256', typ: 'oauth-wag+jwt' })
        .setIssuedAt()
        .setExpirationTime('2m')
        .sign(idpKey);
      const answer = await redeem(grant);
      expect(answer.status).toBe(400);
      expect(answer.body['error']).toBe('invalid_grant');
    });
  });

  it('fetches the rotated key of a path issuer once the unknown-kid cooldown has passed', async () => {
    const rotated = (await (await fetch(`${issuerUrl('iss_x')}/rotate`, { method: 'POST' })).json()) as { kid: string };
    expect(rotated.kid).toBe('iss_x-2');
    const cooldownEnds = (keySetServedAt.get('iss_x') ?? 0) + 31_000;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, cooldownEnds - Date.now())));
    const answer = await redeem(await wag('iss_x'));
    expect(answer.status).toBe(200);
  }, 60000);

  it('answers the default per-IP limit with 429, an OAuth body and Retry-After, and still redeems an ID-JAG', async () => {
    const untrusted = await new SignJWT({
      iss: 'https://unknown-wip.agent-auth.example.test',
      sub: 'agent-7',
      aud: audience,
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'oauth-wag+jwt' })
      .setJti('untrusted-1')
      .setIssuedAt()
      .setExpirationTime('2m')
      .sign(idpKey);
    let limited: TokenAnswer | undefined;
    for (let batch = 0; batch < 30 && !limited; batch++) {
      const answers = await Promise.all(Array.from({ length: 50 }, () => redeem(untrusted)));
      limited = answers.find((answer) => answer.status === 429);
    }
    expect(limited?.body).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'Too many token requests; retry later',
    });
    expect(Number(limited?.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await redeem('not-a-grant')).status).toBe(400);
    const idJagAnswer = await redeem(await idJag(), [], { authorization: basic(AGENT_SECRET) });
    expect(idJagAnswer.status).toBe(200);
  }, 60000);
});

describe('WAG on a server with no id-jag entry', () => {
  let wagOnly: TestServer;

  beforeAll(async () => {
    wagOnly = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-agent-auth',
      startupTimeout: 60000,
      env: { AGENT_SECRET, WAG_PLATFORM: platformUrl },
      debug: process.env['DEBUG'] === '1',
    });
  }, 90000);

  afterAll(async () => {
    if (wagOnly) await wagOnly.stop();
  });

  it('refuses an ID-JAG with invalid_grant before it checks the client', async () => {
    const answer = await redeemAt(wagOnly.info.baseUrl, await idJag(), [], { authorization: basic('not-the-secret') });
    expect(answer.status).toBe(400);
    expect(answer.body['error']).toBe('invalid_grant');
    expect(answer.body['error_description']).toBe('This server does not redeem ID-JAGs');
  });
});

describe('WAG on a server with auth.dpop.required', () => {
  let strict: TestServer;

  beforeAll(async () => {
    strict = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-agent-auth',
      startupTimeout: 60000,
      env: { AGENT_SECRET, WAG_PLATFORM: platformUrl, DPOP_REQUIRED: '1' },
      debug: process.env['DEBUG'] === '1',
    });
  }, 90000);

  afterAll(async () => {
    if (strict) await strict.stop();
  });

  it('answers a grant without a DPoP proof with 400 invalid_dpop_proof', async () => {
    const metadata = (await (await fetch(`${strict.info.baseUrl}/.well-known/oauth-authorization-server`)).json()) as {
      issuer: string;
    };
    const grant = await wag('iss_x', { aud: [metadata.issuer] });
    const body = new URLSearchParams({
      grant_type: JWT_BEARER_GRANT_TYPE,
      assertion: grant,
      resource: metadata.issuer,
    });
    const response = await fetch(`${strict.info.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as Record<string, unknown>)['error']).toBe('invalid_dpop_proof');
  });
});

function now(): number {
  return Math.floor(Date.now() / 1000);
}
