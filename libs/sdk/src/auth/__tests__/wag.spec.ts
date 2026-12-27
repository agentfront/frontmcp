/**
 * Workload Authorization Grants (draft-carleton-workload-authz-grant-02): with a `profile: 'wag'` entry in
 * `auth.assertionGrants`, the token endpoint redeems a grant a Workload Identity Provider signed for an agent with no
 * user, for a token naming `wag:<entry id>:<sub>`.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { DpopKey, JWT_BEARER_GRANT_TYPE, WAG_GENERIC_ERROR_DESCRIPTION } from '@frontmcp/auth';
import { MemoryStorageAdapter } from '@frontmcp/utils';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { decodeJwtPayload, disposeServers, httpGet, postForm } from '../../__test-utils__/helpers/oauth-flow.helpers';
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
    return {
      sub: this.auth.user.sub,
      principal: this.auth.principal,
      scopes: [...this.auth.scopes],
      tenant: this.auth.user.tenantId ?? null,
    };
  }
}

@App({ id: 'chat', name: 'Chat', tools: [WhoAmITool] })
class ChatApp {}

const HOST = 'chat.example.com';
const ISSUER = `http://${HOST}`;
const TOKEN_ENDPOINT = `${ISSUER}/oauth/token`;
const WIP = 'https://wip.acme.example';
const WAG_PROFILE_URN = 'urn:ietf:params:oauth:grant-profile:wag';
const AGENT_CLIENT = { id: 'registered-agent', secret: 'registered-agent-test-value' };

const logLines: string[] = [];

@LogTransport({ name: 'WagLogCapture', description: 'Keeps every log line for assertions' })
class LogCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    logLines.push([record.prefix, record.message, ...record.args.map((arg) => JSON.stringify(arg))].join(' '));
  }
}

const servers: TestFetchServer[] = [];
let wipKey: CryptoKey;
let wipJwk: JWK;
let strangerKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  wipKey = pair.privateKey;
  wipJwk = { ...(await exportJWK(pair.publicKey)), kid: 'wip-1', alg: 'ES256' };
  strangerKey = (await generateKeyPair('ES256')).privateKey;
});

afterAll(async () => {
  await disposeServers(servers);
});

beforeEach(() => {
  logLines.length = 0;
});

function wagEntry(extra: Record<string, unknown> = {}) {
  return { profile: 'wag', id: 'acme-agents', issuer: WIP, jwks: { keys: [wipJwk] }, ...extra };
}

async function serverWith(auth: Record<string, unknown> = {}, extra: Partial<FrontMcpConfigInput> = {}) {
  const config = {
    mode: 'local',
    local: { issuer: ISSUER },
    assertionGrants: { issuers: [wagEntry({ scopes: ['chat.read', 'chat.history'] })] },
    dcr: {
      clients: [
        {
          clientId: AGENT_CLIENT.id,
          clientSecret: AGENT_CLIENT.secret,
          tokenEndpointAuthMethod: 'client_secret_basic',
          grantTypes: ['authorization_code'],
          redirectUris: ['http://127.0.0.1:5555/cb'],
        },
      ],
    },
    ...auth,
  } as NonNullable<FrontMcpConfigInput['auth']>;
  const server = await createTestFetchServer({
    info: { name: 'wag', version: '1.0.0' },
    apps: [ChatApp],
    auth: config,
    logging: { level: LogLevel.Debug, enableConsole: false, transports: [LogCapture] },
    ...extra,
  });
  servers.push(server);
  return server;
}

function wag(
  claims: Record<string, unknown> = {},
  options: { typ?: string; key?: CryptoKey; kid?: string; lifetime?: number } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: WIP,
    sub: 'agent-7',
    aud: ISSUER,
    jti: `jti-${Math.random()}`,
    iat: now,
    exp: now + (options.lifetime ?? 120),
    ...claims,
  })
    .setProtectedHeader({ alg: 'ES256', kid: options.kid ?? 'wip-1', typ: options.typ ?? 'oauth-wag+jwt' })
    .sign(options.key ?? wipKey);
}

async function redeem(
  server: TestFetchServer,
  assertion: string,
  form: Record<string, string | string[]> = {},
  headers: Record<string, string> = {},
  host = HOST,
) {
  const response = await postForm(
    server.handler,
    '/oauth/token',
    { grant_type: JWT_BEARER_GRANT_TYPE, assertion, resource: ISSUER, ...form },
    host,
    headers,
  );
  return {
    status: response.status,
    headers: response.headers,
    text: await response.clone().text(),
    body: (await response.json()) as Record<string, unknown>,
  };
}

async function postRaw(server: TestFetchServer, body: string, contentType: string) {
  const response = await server.handler(
    new Request(TOKEN_ENDPOINT, { method: 'POST', headers: { host: HOST, 'content-type': contentType }, body }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function metadataOf(server: TestFetchServer) {
  const response = await httpGet(server.handler, '/.well-known/oauth-authorization-server', HOST);
  return (await response.json()) as Record<string, unknown>;
}

const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;

describe('WAG redemption at the token endpoint', () => {
  it('issues a token naming the workload, with no refresh token and the scope always present', async () => {
    const server = await serverWith();
    const { status, body } = await redeem(server, await wag({ scope: 'chat.read' }));

    expect(status).toBe(200);
    expect(body).toEqual({
      access_token: expect.any(String),
      token_type: 'Bearer',
      expires_in: 300,
      scope: 'chat.read',
    });
    const claims = decodeJwtPayload(body['access_token'] as string);
    expect(Object.keys(claims).sort()).toEqual(
      ['aud', 'exp', 'frontmcp_server', 'gty', 'iat', 'iss', 'jti', 'scope', 'sub', 'wag'].sort(),
    );
    expect(claims).toMatchObject({
      iss: ISSUER,
      sub: 'wag:acme-agents:agent-7',
      aud: ISSUER,
      gty: WAG_PROFILE_URN,
      wag: { iss: WIP, sub: 'agent-7', entry: 'acme-agents' },
    });
    expect((claims['exp'] as number) - (claims['iat'] as number)).toBe(300);
  });

  it('gives a tool the workload principal, a machine with no client', async () => {
    const server = await serverWith();
    const { body } = await redeem(server, await wag());
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'whoami', arguments: {} },
      { headers: { host: HOST, authorization: `Bearer ${body['access_token']}` } },
    );
    const result = (message.result as { structuredContent: Record<string, unknown> }).structuredContent;
    expect(result['sub']).toBe('wag:acme-agents:agent-7');
    expect(result['principal']).toEqual({
      kind: 'machine',
      sub: 'wag:acme-agents:agent-7',
      grantType: WAG_PROFILE_URN,
      workload: { issuer: WIP, subject: 'agent-7', entry: 'acme-agents' },
    });
  });

  it('honours the entry accessTokenTtlSeconds', async () => {
    const server = await serverWith({
      assertionGrants: { issuers: [wagEntry({ accessTokenTtlSeconds: 900 })] },
    });
    const { body } = await redeem(server, await wag());
    expect(body['expires_in']).toBe(900);
  });

  describe('client credentials', () => {
    it('needs none', async () => {
      const server = await serverWith();
      expect((await redeem(server, await wag())).status).toBe(200);
    });

    it('answers a wrong Basic secret with 401 invalid_client', async () => {
      const server = await serverWith();
      const refused = await redeem(server, await wag(), {}, { authorization: basic(AGENT_CLIENT.id, 'wrong') });
      expect(refused.status).toBe(401);
      expect(refused.body['error']).toBe('invalid_client');
      expect(refused.headers.get('www-authenticate')).toBe('Basic realm="oauth"');
    });

    it('accepts a registered client secret and does not bind the token to the client', async () => {
      const server = await serverWith();
      const { status, body } = await redeem(
        server,
        await wag(),
        {},
        { authorization: basic(AGENT_CLIENT.id, AGENT_CLIENT.secret) },
      );
      expect(status).toBe(200);
      const claims = decodeJwtPayload(body['access_token'] as string);
      expect(claims).not.toHaveProperty('client_id');
      expect(claims).not.toHaveProperty('azp');
    });

    it('ignores a bare client_id and never logs it', async () => {
      const server = await serverWith();
      const { status, body } = await redeem(server, await wag(), { client_id: 'admin' });
      expect(status).toBe(200);
      expect(decodeJwtPayload(body['access_token'] as string)).not.toHaveProperty('client_id');
      expect(logLines.length).toBeGreaterThan(0);
      expect(logLines.filter((line) => line.includes('admin'))).toEqual([]);
    });
  });

  describe('resource', () => {
    it.each([
      ['a fragment', { resource: `${ISSUER}/#frag` }],
      ['two values', { resource: [ISSUER, ISSUER] }],
      ['no value', { resource: '' }],
      ['another server', { resource: 'https://elsewhere.example.com' }],
      ['a query', { resource: `${ISSUER}/?tenant=a` }],
    ])('refuses %s with invalid_target', async (_case, form) => {
      const server = await serverWith();
      const refused = await redeem(server, await wag(), form as Record<string, string | string[]>);
      expect(refused.status).toBe(400);
      expect(refused.body['error']).toBe('invalid_target');
    });

    it('refuses a missing resource with invalid_target', async () => {
      const server = await serverWith();
      const response = await postForm(
        server.handler,
        '/oauth/token',
        { grant_type: JWT_BEARER_GRANT_TYPE, assertion: await wag() },
        HOST,
      );
      expect(response.status).toBe(400);
      expect(((await response.json()) as Record<string, unknown>)['error']).toBe('invalid_target');
    });

    it('refuses two resources identically in JSON and raw bodies', async () => {
      const server = await serverWith();
      const assertion = await wag();
      const json = await postRaw(
        server,
        JSON.stringify({ grant_type: JWT_BEARER_GRANT_TYPE, assertion, resource: [ISSUER, ISSUER] }),
        'application/json',
      );
      const raw = await postRaw(
        server,
        new URLSearchParams([
          ['grant_type', JWT_BEARER_GRANT_TYPE],
          ['assertion', assertion],
          ['resource', ISSUER],
          ['resource', ISSUER],
        ]).toString(),
        'text/plain',
      );
      expect(json).toEqual({ status: 400, body: expect.objectContaining({ error: 'invalid_target' }) });
      expect(raw).toEqual(json);
    });

    it('writes the canonical spelling of the resource into aud', async () => {
      const server = await serverWith({ local: { issuer: 'https://mcp.example.com' } });
      const assertion = await wag({ aud: 'https://mcp.example.com' });
      const { status, body } = await redeem(
        server,
        assertion,
        { resource: 'https://MCP.example.com:443/' },
        {},
        'mcp.example.com',
      );
      expect(status).toBe(200);
      expect(decodeJwtPayload(body['access_token'] as string)['aud']).toBe('https://mcp.example.com');
    });

    it('refuses a resource the entry does not list', async () => {
      const server = await serverWith({
        assertionGrants: { issuers: [wagEntry({ resources: ['https://other.example.com'] })] },
      });
      const refused = await redeem(server, await wag());
      expect(refused.body['error']).toBe('invalid_target');
    });

    it('takes the issuer pinned by local.issuer, never a Host naming another server', async () => {
      const server = await serverWith();
      const elsewhere = 'http://evil.example.com';
      const forElsewhere = await redeem(
        server,
        await wag({ aud: elsewhere }),
        { resource: elsewhere },
        {},
        'evil.example.com',
      );
      expect(forElsewhere.body['error']).toBe('invalid_target');
      const wrongAudience = await redeem(server, await wag({ aud: elsewhere }), {}, {}, 'evil.example.com');
      expect(wrongAudience.body['error']).toBe('invalid_grant');

      const { status, body } = await redeem(server, await wag(), {}, {}, 'evil.example.com');
      expect(status).toBe(200);
      const claims = decodeJwtPayload(body['access_token'] as string);
      expect(claims).toMatchObject({ iss: ISSUER, aud: ISSUER });
    });
  });

  describe('scopes', () => {
    it('issues a token with no scope when the entry lists none and allowedScopes is unset', async () => {
      const server = await serverWith({ assertionGrants: { issuers: [wagEntry()] } });
      const { status, body } = await redeem(server, await wag({ scope: 'chat.read' }), { scope: 'chat.read' });
      expect(status).toBe(200);
      expect(body['scope']).toBe('');
    });

    it('gives the empty set, not invalid_scope, when the grant and request do not overlap', async () => {
      const server = await serverWith();
      const { status, body } = await redeem(server, await wag({ scope: 'chat.read' }), { scope: 'chat.history' });
      expect(status).toBe(200);
      expect(body['scope']).toBe('');
    });

    it('never grants offline_access and stays within allowedScopes', async () => {
      const server = await serverWith({
        allowedScopes: ['chat.read'],
        assertionGrants: { issuers: [wagEntry({ scopes: ['chat.read', 'chat.history'] })] },
      });
      const { body } = await redeem(server, await wag(), { scope: 'chat.read chat.history offline_access' });
      expect(body['scope']).toBe('chat.read');
    });
  });

  describe('claims', () => {
    it('copies no grant claim into the token', async () => {
      const server = await serverWith({ tenant: 'tenant' });
      const assertion = await wag({
        roles: ['admin'],
        authorized_apps: ['chat'],
        client_id: 'agent-client',
        gty: 'client_credentials',
        idtyp: 'app',
        tenant: 'other',
        email: 'agent@acme.example',
        nickname: 'Robo',
        ...JSON.parse('{"__proto__": {"roles": ["admin"]}}'),
      });
      const { status, body } = await redeem(server, assertion);
      expect(status).toBe(200);
      const claims = decodeJwtPayload(body['access_token'] as string);
      for (const name of ['roles', 'authorized_apps', 'client_id', 'idtyp', 'tenant', 'email', 'nickname']) {
        expect(claims).not.toHaveProperty(name);
      }
      expect(claims['gty']).toBe(WAG_PROFILE_URN);
      expect(claims['wag']).toEqual({ iss: WIP, sub: 'agent-7', entry: 'acme-agents' });
      expect(Object.keys(claims['wag'] as object).sort()).toEqual(['entry', 'iss', 'sub']);
    });

    it("writes the entry's tenant to the claim auth.tenant names", async () => {
      const server = await serverWith({
        tenant: 'org_id',
        assertionGrants: { issuers: [wagEntry({ tenant: 'acme' })] },
      });
      const { body } = await redeem(server, await wag({ org_id: 'other' }));
      expect(decodeJwtPayload(body['access_token'] as string)['org_id']).toBe('acme');
    });

    it('adds authorized_apps from the entry apps only when incremental authorization is on', async () => {
      const on = await serverWith({
        incrementalAuth: { enabled: true },
        assertionGrants: { issuers: [wagEntry({ apps: ['chat'] })] },
      });
      const off = await serverWith({ assertionGrants: { issuers: [wagEntry({ apps: ['chat'] })] } });
      expect(
        decodeJwtPayload((await redeem(on, await wag())).body['access_token'] as string)['authorized_apps'],
      ).toEqual(['chat']);
      expect(decodeJwtPayload((await redeem(off, await wag())).body['access_token'] as string)).not.toHaveProperty(
        'authorized_apps',
      );
    });
  });

  describe('DPoP', () => {
    it('refuses a key-bound grant without a proof, or with a proof of another key', async () => {
      const server = await serverWith({ dpop: {} });
      const key = await DpopKey.generate();
      const other = await DpopKey.generate();
      const bound = { cnf: { jkt: key.thumbprint } };

      const withoutProof = await redeem(server, await wag(bound));
      const otherProof = await redeem(
        server,
        await wag(bound),
        {},
        { dpop: await other.proof('POST', TOKEN_ENDPOINT) },
      );
      expect(withoutProof.body['error']).toBe('invalid_grant');
      expect(otherProof.body['error']).toBe('invalid_grant');
    });

    it('binds the token to the key the grant names', async () => {
      const server = await serverWith({ dpop: {} });
      const key = await DpopKey.generate();
      const { status, body } = await redeem(
        server,
        await wag({ cnf: { jkt: key.thumbprint } }),
        {},
        { dpop: await key.proof('POST', TOKEN_ENDPOINT) },
      );
      expect(status).toBe(200);
      expect(body['token_type']).toBe('DPoP');
      expect(decodeJwtPayload(body['access_token'] as string)['cnf']).toEqual({ jkt: key.thumbprint });
    });

    it('answers 400 invalid_dpop_proof without a proof when auth.dpop.required is on', async () => {
      const server = await serverWith({ dpop: { required: true } });
      const refused = await redeem(server, await wag());
      expect(refused.status).toBe(400);
      expect(refused.body).toEqual({
        error: 'invalid_dpop_proof',
        error_description: 'This server requires a DPoP proof; the platform must send one',
      });
      expect(logLines.some((line) => line.includes('auth.dpop.required is on'))).toBe(true);
    });
  });

  describe('replay', () => {
    it('refuses a grant redeemed twice', async () => {
      const server = await serverWith();
      const assertion = await wag();
      expect((await redeem(server, assertion)).status).toBe(200);
      const replayed = await redeem(server, assertion);
      expect(replayed.status).toBe(400);
      expect(replayed.body['error']).toBe('invalid_grant');
      expect(replayed.body['error_description']).toContain('already redeemed');
    });

    it('does not use the jti of a grant the policy refused', async () => {
      let allow = false;
      const server = await serverWith({
        assertionGrants: { issuers: [wagEntry({ policy: () => (allow ? undefined : false) })] },
      });
      const assertion = await wag();
      expect((await redeem(server, assertion)).body['error']).toBe('invalid_grant');
      allow = true;
      expect((await redeem(server, assertion)).status).toBe(200);
    });
  });

  describe('errors', () => {
    it('answers an untrusted issuer and names the administrator, with errorUri', async () => {
      const server = await serverWith({
        assertionGrants: { issuers: [wagEntry()], errorUri: 'https://docs.example.com/wag-errors' },
      });
      const refused = await redeem(server, await wag({ iss: 'https://unknown.example' }));
      expect(refused.body).toEqual({
        error: 'invalid_grant',
        error_description:
          "This server does not trust the assertion's issuer; an administrator of this server must trust this provider",
        error_uri: 'https://docs.example.com/wag-errors',
      });
    });

    it('keeps errorUri off a refusal the platform must act on', async () => {
      const server = await serverWith({
        assertionGrants: { issuers: [wagEntry()], errorUri: 'https://docs.example.com/wag-errors' },
      });
      const refused = await redeem(server, await wag({}, { key: strangerKey }));
      expect(refused.body['error']).toBe('invalid_grant');
      expect(refused.body).not.toHaveProperty('error_uri');
    });

    it('answers an untrusted issuer and a bad signature with byte-identical bodies in generic mode', async () => {
      const server = await serverWith({ assertionGrants: { issuers: [wagEntry()], genericErrors: true } });
      const untrusted = await redeem(server, await wag({ iss: 'https://unknown.example' }));
      const badSignature = await redeem(server, await wag({}, { key: strangerKey }));
      expect(untrusted.text).toBe(badSignature.text);
      expect(untrusted.body).toEqual({ error: 'invalid_grant', error_description: WAG_GENERIC_ERROR_DESCRIPTION });
      expect(logLines.some((line) => line.includes('untrusted_issuer'))).toBe(true);
    });

    it('answers a WAG on an ID-JAG-only server with invalid_grant', async () => {
      const server = await serverWith({
        assertionGrants: { issuers: [{ profile: 'id-jag', issuer: WIP, jwks: { keys: [wipJwk] } }] },
      });
      const refused = await redeem(server, await wag());
      expect(refused.body['error']).toBe('invalid_grant');
      expect(refused.body['error_description']).toContain('an administrator of this server must trust this provider');
    });

    it('answers a policy returning false with invalid_grant, and a failing policy with 503', async () => {
      const denying = await serverWith({ assertionGrants: { issuers: [wagEntry({ policy: () => false })] } });
      const failing = await serverWith({
        assertionGrants: {
          issuers: [
            wagEntry({
              policy: () => {
                throw new Error('policy store down');
              },
            }),
          ],
        },
      });
      expect((await redeem(denying, await wag())).body['error']).toBe('invalid_grant');
      const unavailable = await redeem(failing, await wag());
      expect(unavailable.status).toBe(503);
      expect(unavailable.body['error']).toBe('temporarily_unavailable');
      expect(unavailable.headers.get('retry-after')).toBe('5');
    });

    it('answers 503 with Retry-After and issues nothing when the keys cannot be fetched', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unreachable'));
      try {
        const server = await serverWith({
          assertionGrants: {
            issuers: [{ profile: 'wag', id: 'acme-agents', issuer: WIP, jwksUri: 'https://keys.acme.example/jwks' }],
          },
        });
        const refused = await redeem(server, await wag());
        expect(refused.status).toBe(503);
        expect(refused.body['error']).toBe('temporarily_unavailable');
        expect(refused.headers.get('retry-after')).toBe('30');
        expect(refused.body).not.toHaveProperty('access_token');
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  describe('metadata', () => {
    const idJagEntry = () => ({ profile: 'id-jag', issuer: 'https://idp.example', jwks: { keys: [wipJwk] } });
    it.each([
      ['id-jag', () => [idJagEntry()], ['id-jag']],
      ['wag', () => [wagEntry()], ['wag']],
      ['id-jag and wag', () => [idJagEntry(), wagEntry()], ['id-jag', 'wag']],
    ])('lists the profiles of a server with %s entries', async (_case, issuers, profiles) => {
      const server = await serverWith({ assertionGrants: { issuers: issuers() } });
      const metadata = await metadataOf(server);
      expect(metadata['grant_types_supported']).toContain(JWT_BEARER_GRANT_TYPE);
      expect(metadata['authorization_grant_profiles_supported']).toEqual(
        profiles.map((profile) => `urn:ietf:params:oauth:grant-profile:${profile}`),
      );
    });

    it('lists no jwt-bearer grant and no profile without entries', async () => {
      const server = await serverWith({ assertionGrants: undefined });
      const metadata = await metadataOf(server);
      expect(metadata['grant_types_supported']).not.toContain(JWT_BEARER_GRANT_TYPE);
      expect(metadata).not.toHaveProperty('authorization_grant_profiles_supported');
    });
  });

  describe('raw form bodies', () => {
    it('answers a body of many distinct parameters in linear time', async () => {
      const server = await serverWith();
      const parameters = Array.from({ length: 100_000 }, (_, index) => `p${index}=v`).join('&');
      const started = Date.now();

      const answer = await postRaw(
        server,
        `grant_type=${encodeURIComponent(JWT_BEARER_GRANT_TYPE)}&${parameters}`,
        'text/plain',
      );

      expect(answer.status).toBe(400);
      expect(Date.now() - started).toBeLessThan(5000);
    }, 30000);

    it('keeps every value of a repeated parameter, and ignores a __proto__ parameter', async () => {
      const server = await serverWith();
      const assertion = await wag();
      const body = new URLSearchParams([
        ['__proto__', 'x'],
        ['grant_type', JWT_BEARER_GRANT_TYPE],
        ['assertion', assertion],
        ['resource', ISSUER],
        ['resource', ISSUER],
      ]).toString();

      const answer = await postRaw(server, body, 'text/plain');

      expect(answer.status).toBe(400);
      expect(answer.body['error']).toBe('invalid_target');
    });
  });

  describe('limits', () => {
    it('answers the per-IP limit with 429, an OAuth body and Retry-After', async () => {
      const server = await serverWith({
        assertionGrants: { issuers: [wagEntry()], rateLimit: { perIp: { maxRequests: 2, windowMs: 60_000 } } },
      });
      await redeem(server, await wag());
      await redeem(server, await wag());
      const limited = await redeem(server, await wag());
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({
        error: 'temporarily_unavailable',
        error_description: 'Too many token requests; retry later',
      });
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    });

    it('limits each IP to 600 workload grants a minute by default on a server with a wag entry', async () => {
      const server = await serverWith();
      const untrusted = await wag({ iss: 'https://unknown-wip.example' });
      // One instant, so the limiter never blends in a previous minute's count
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      try {
        for (let index = 0; index < 600; index++) {
          expect((await redeem(server, untrusted)).status).toBe(400);
        }
        expect((await redeem(server, untrusted)).status).toBe(429);
      } finally {
        clock.mockRestore();
      }
    });

    it('counts no ID-JAG and no unreadable assertion against the per-IP limit', async () => {
      const server = await serverWith({
        assertionGrants: {
          issuers: [{ profile: 'id-jag', issuer: 'https://idp.example', jwks: { keys: [wipJwk] } }, wagEntry()],
          rateLimit: { perIp: { maxRequests: 2, windowMs: 60_000 } },
        },
      });
      const idJag = await wag({ iss: 'https://idp.example' }, { typ: 'oauth-id-jag+jwt' });
      for (let index = 0; index < 3; index++) {
        expect((await redeem(server, idJag)).status).not.toBe(429);
        expect((await redeem(server, 'not.a.grant')).status).toBe(400);
      }
      expect((await redeem(server, await wag())).status).toBe(200);
      expect((await redeem(server, await wag())).status).toBe(200);
      expect((await redeem(server, await wag())).status).toBe(429);
    });

    it('sets no default per-IP limit on a server with only ID-JAG entries', async () => {
      const server = await serverWith({
        assertionGrants: { issuers: [{ profile: 'id-jag', issuer: 'https://idp.example', jwks: { keys: [wipJwk] } }] },
      });
      for (let index = 0; index < 601; index++) {
        expect((await redeem(server, 'not.a.grant')).status).toBe(400);
      }
    });

    it('counts only grants whose signature verified against an entry budget', async () => {
      const server = await serverWith({
        assertionGrants: { issuers: [wagEntry({ rateLimit: { maxRequests: 2 } })], rateLimit: { perIp: false } },
      });
      const unverified = await wag({}, { key: strangerKey });
      for (let index = 0; index < 1000; index++) {
        expect((await redeem(server, unverified)).body['error']).toBe('invalid_grant');
      }
      expect((await redeem(server, await wag())).status).toBe(200);
      expect((await redeem(server, await wag())).status).toBe(200);
      expect((await redeem(server, await wag())).status).toBe(429);
    });

    it('keeps separate budgets per entry', async () => {
      const server = await serverWith({
        assertionGrants: {
          issuers: [
            wagEntry({ id: 'team-a', match: { claim: 'team', value: 'a' }, rateLimit: { maxRequests: 1 } }),
            wagEntry({ id: 'team-b', match: { claim: 'team', value: 'b' }, rateLimit: { maxRequests: 1 } }),
          ],
        },
      });
      expect((await redeem(server, await wag({ team: 'a' }))).status).toBe(200);
      expect((await redeem(server, await wag({ team: 'b' }))).status).toBe(200);
      expect((await redeem(server, await wag({ team: 'a' }))).status).toBe(429);
    });

    it('admits at most maxAgents agents when ten first requests arrive at once', async () => {
      const server = await serverWith({ assertionGrants: { issuers: [wagEntry({ maxAgents: 2 })] } });
      const grants = await Promise.all(Array.from({ length: 10 }, (_, index) => wag({ sub: `agent-${index}` })));
      const results = await Promise.all(grants.map((grant) => redeem(server, grant)));
      expect(results.filter((result) => result.status === 200)).toHaveLength(2);
      const refused = results.find((result) => result.status !== 200);
      expect(refused?.body['error_description']).toContain('an administrator of this server must raise the limit');
    });

    it('keeps accepting an agent it already admitted', async () => {
      const server = await serverWith({ assertionGrants: { issuers: [wagEntry({ maxAgents: 1 })] } });
      expect((await redeem(server, await wag({ sub: 'first' }))).status).toBe(200);
      expect((await redeem(server, await wag({ sub: 'second' }))).body['error']).toBe('invalid_grant');
      expect((await redeem(server, await wag({ sub: 'first' }))).status).toBe(200);
    });
  });

  describe('logs', () => {
    it('writes no JWT-shaped string to any log line', async () => {
      const server = await serverWith();
      const assertion = await wag();
      await redeem(server, assertion);
      await redeem(server, assertion);
      await redeem(server, await wag({}, { key: strangerKey }));
      expect(logLines.length).toBeGreaterThan(0);
      expect(logLines.filter((line) => /eyJ[\w-]+\.[\w-]+/.test(line))).toEqual([]);
    });

    it('escapes an unverified issuer in the audit line', async () => {
      const server = await serverWith({ assertionGrants: { issuers: [wagEntry()] } });
      await redeem(server, await wag({ sub: 'agent\nforged line' }, { key: strangerKey }));
      const audit = logLines.find((line) => line.includes('WAG redemption') && line.includes('invalid_signature'));
      expect(audit).toContain('agent\\\\nforged line');
      expect(audit).not.toContain('agent\nforged');
    });

    it('logs the experimental notice once per server', async () => {
      await serverWith();
      expect(logLines.filter((line) => line.includes('WAG support is experimental'))).toHaveLength(1);
    });

    it('writes one audit line per redemption that reached an entry', async () => {
      const server = await serverWith();
      await redeem(server, await wag());
      const audits = logLines.filter((line) => line.includes('WAG redemption'));
      expect(audits).toHaveLength(1);
      expect(audits[0]).toContain('"outcome":"accepted"');
      expect(audits[0]).toContain('"entry":"acme-agents"');
      expect(audits[0]).toContain('"jti_sha256"');
    });
  });

  describe('separate callers', () => {
    it('gives a WAG agent and a person with the same raw sub different subjects', async () => {
      const server = await serverWith();
      const { body } = await redeem(server, await wag({ sub: 'dana' }));
      expect(decodeJwtPayload(body['access_token'] as string)['sub']).toBe('wag:acme-agents:dana');
    });
  });
});

describe('WAG startup checks', () => {
  const start = (auth: Record<string, unknown>, extra: Partial<FrontMcpConfigInput> = {}) => serverWith(auth, extra);

  it('refuses a tenanted entry without auth.tenant', async () => {
    await expect(start({ assertionGrants: { issuers: [wagEntry({ tenant: 'acme' })] } })).rejects.toThrow(
      /auth\.tenant must name the claim/,
    );
  });

  it('refuses a function auth.tenant without assertionGrants.tenantClaim', async () => {
    await expect(
      start({ tenant: () => 'x', assertionGrants: { issuers: [wagEntry({ tenant: 'acme' })] } }),
    ).rejects.toThrow(/tenantClaim/);
  });

  it('refuses a tenant resolver that does not read the tenant back', async () => {
    await expect(
      start({
        tenant: () => 'someone-else',
        assertionGrants: { issuers: [wagEntry({ tenant: 'acme' })], tenantClaim: 'org' },
      }),
    ).rejects.toThrow(/does not read the tenant/);
  });

  it('refuses a tenant claim that roles are read from, for an entry and for the registry', async () => {
    const authorities = { claimsMapping: { roles: 'org_id' } };
    const registry = { admins: { roles: { any: ['registry-admin'] } } };
    for (const assertionGrants of [{ issuers: [wagEntry({ tenant: 'acme' })] }, { issuers: [], registry }]) {
      await expect(start({ tenant: 'org_id', assertionGrants }, { authorities })).rejects.toThrow(
        'authorities.claimsMapping.roles reads',
      );
    }
  });

  it('accepts a function auth.tenant that reads tenantClaim', async () => {
    const server = await start({
      tenant: (claims: Record<string, unknown>) => claims['org'] as string,
      assertionGrants: { issuers: [wagEntry({ tenant: 'acme' })], tenantClaim: 'org' },
    });
    const { body } = await redeem(server, await wag());
    expect(decodeJwtPayload(body['access_token'] as string)['org']).toBe('acme');
  });

  it('refuses a restart with a static id bound to another issuer', async () => {
    const adapter = new MemoryStorageAdapter();
    await start({ tokenStorage: { adapter } });
    await expect(
      start({
        tokenStorage: { adapter },
        assertionGrants: { issuers: [wagEntry({ issuer: 'https://other-wip.example' })] },
      }),
    ).rejects.toThrow(/already bound/);
    // The same binding starts again
    await expect(start({ tokenStorage: { adapter } })).resolves.toBeDefined();
  });
});
