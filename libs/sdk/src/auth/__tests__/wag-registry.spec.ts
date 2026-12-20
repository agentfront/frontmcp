/**
 * The WAG registry at the token endpoint and at session verification: stored entries are looked up next to the static
 * ones, and a disabled or removed entry stops new grants and the tokens already issued for it.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { JWT_BEARER_GRANT_TYPE, type WagRegistry, type WagRegistryActor } from '@frontmcp/auth';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers, httpGet, postForm } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { sub: this.auth.user.sub };
  }
}

@App({ id: 'chat', name: 'Chat', tools: [WhoAmITool] })
class ChatApp {}

const HOST = 'chat.example.com';
const ISSUER = `http://${HOST}`;
const WIP = 'https://wip.acme.example';

const ADMIN: WagRegistryActor = { sub: 'root', kind: 'person', registryAdmin: true, confirm: async () => true };

const servers: TestFetchServer[] = [];
let wipKey: CryptoKey;
let wipJwk: JWK;
let previousSecret: string | undefined;

beforeAll(async () => {
  previousSecret = process.env['JWT_SECRET'];
  process.env['JWT_SECRET'] = 'k'.repeat(64);
  const pair = await generateKeyPair('ES256');
  wipKey = pair.privateKey;
  wipJwk = { ...(await exportJWK(pair.publicKey)), kid: 'wip-1', alg: 'ES256' };
});

afterAll(async () => {
  await disposeServers(servers);
  if (previousSecret === undefined) delete process.env['JWT_SECRET'];
  else process.env['JWT_SECRET'] = previousSecret;
});

async function serverWithRegistry(
  extra: Record<string, unknown> = {},
): Promise<{ server: TestFetchServer; registry: WagRegistry }> {
  const auth = {
    mode: 'local',
    local: { issuer: ISSUER },
    tenant: 'org',
    // The workload entries here name no tenant
    tenantRequired: false,
    assertionGrants: { issuers: [], registry: { admins: { roles: { any: ['registry-admin'] } } } },
    ...extra,
  } as NonNullable<FrontMcpConfigInput['auth']>;
  const server = await createTestFetchServer({
    info: { name: 'wag-registry', version: '1.0.0' },
    apps: [ChatApp],
    auth,
  });
  servers.push(server);
  const scope = server.instance.getScopes()[0] as unknown as {
    auth: { ready: Promise<void>; wagRegistryImpl?: WagRegistry };
  };
  await scope.auth.ready;
  const registry = scope.auth.wagRegistryImpl;
  if (!registry) throw new Error('the registry did not start');
  return { server, registry };
}

function wag(claims: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: WIP,
    sub: 'agent-7',
    aud: ISSUER,
    jti: `jti-${Math.random()}`,
    iat: now,
    exp: now + 120,
    ...claims,
  })
    .setProtectedHeader({ alg: 'ES256', kid: 'wip-1', typ: 'oauth-wag+jwt' })
    .sign(wipKey);
}

async function redeem(server: TestFetchServer, assertion: string) {
  const response = await postForm(
    server.handler,
    '/oauth/token',
    { grant_type: JWT_BEARER_GRANT_TYPE, assertion, resource: ISSUER },
    HOST,
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function callWhoAmI(server: TestFetchServer, token: string): Promise<number> {
  const { status } = await rpc20260728(
    server.handler,
    'tools/call',
    { name: 'whoami', arguments: {} },
    { headers: { host: HOST, authorization: `Bearer ${token}` } },
  );
  return status;
}

describe('WAG registry at the token endpoint', () => {
  it('advertises the wag profile with the registry and no static wag entry', async () => {
    const { server } = await serverWithRegistry();
    const response = await httpGet(server.handler, '/.well-known/oauth-authorization-server', HOST);
    const metadata = (await response.json()) as Record<string, unknown>;

    expect(metadata['authorization_grant_profiles_supported']).toEqual(['urn:ietf:params:oauth:grant-profile:wag']);
  });

  it('redeems a grant of a stored entry, and refuses grants and issued tokens once it is disabled or removed', async () => {
    const { server, registry } = await serverWithRegistry();
    expect((await redeem(server, await wag())).body['error_description']).toContain('trust this provider');

    await registry.add(ADMIN, { id: 'acme-agents', issuer: WIP, jwks: { keys: [wipJwk] } });
    const issued = await redeem(server, await wag());
    expect(issued.status).toBe(200);
    const token = String(issued.body['access_token']);
    expect(await callWhoAmI(server, token)).toBe(200);

    await registry.disable(ADMIN, 'acme-agents');
    const refused = await redeem(server, await wag());
    expect(refused.status).toBe(400);
    expect(refused.body['error']).toBe('invalid_grant');
    expect(refused.body['error_description']).toContain('administrator');
    expect(await callWhoAmI(server, token)).toBe(401);

    await registry.approve(ADMIN, 'acme-agents');
    expect(await callWhoAmI(server, token)).toBe(200);
    await registry.remove(ADMIN, 'acme-agents');
    expect(await callWhoAmI(server, token)).toBe(401);
  });

  it("checks the entry the token names even when a principal resolver drops the caller's workload", async () => {
    const { server, registry } = await serverWithRegistry({ principal: () => ({ workload: undefined }) });
    await registry.add(ADMIN, { id: 'acme-agents', issuer: WIP, jwks: { keys: [wipJwk] } });
    const token = String((await redeem(server, await wag())).body['access_token']);
    expect(await callWhoAmI(server, token)).toBe(200);

    await registry.disable(ADMIN, 'acme-agents');

    expect(await callWhoAmI(server, token)).toBe(401);
  });

  it('answers /oauth/userinfo with 401 for a token of a disabled or removed entry, as session verification does', async () => {
    const { server, registry } = await serverWithRegistry();
    await registry.add(ADMIN, { id: 'acme-agents', issuer: WIP, jwks: { keys: [wipJwk] } });
    const token = String((await redeem(server, await wag())).body['access_token']);
    const userInfo = async () => {
      const response = await httpGet(server.handler, '/oauth/userinfo', HOST, { authorization: `Bearer ${token}` });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    expect((await userInfo()).body['sub']).toBe('wag:acme-agents:agent-7');

    await registry.disable(ADMIN, 'acme-agents');
    expect(await userInfo()).toEqual({
      status: 401,
      body: {
        error: 'invalid_token',
        error_description: 'The workload identity provider entry of this token was disabled or removed',
      },
    });

    await registry.approve(ADMIN, 'acme-agents');
    expect((await userInfo()).status).toBe(200);
    await registry.remove(ADMIN, 'acme-agents');
    expect((await userInfo()).status).toBe(401);
  });

  it('answers a pending entry with entry_pending', async () => {
    const { server, registry } = await serverWithRegistry();
    await registry.add(
      { sub: 'alice', kind: 'person', tenant: 't1', registryAdmin: false, confirm: async () => true },
      { id: 'pending', issuer: WIP, discovery: true },
    );

    const answer = await redeem(server, await wag());
    expect(answer.status).toBe(400);
    expect(answer.body['error_description']).toContain('awaits approval');
  });
});
