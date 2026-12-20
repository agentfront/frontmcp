/**
 * With `auth.tenant`, a verified token whose tenant, as `auth.tenant` reads it, resolves to nothing is refused with 401.
 * `auth.tenantRequired: false` serves such a caller without a tenant; the 1.15 `tenantRequired: true` keeps working.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';

const PROVIDER = 'https://idp.example.com';
const AUDIENCE = 'https://mcp.example.com';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return 'pong';
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

const servers: TestFetchServer[] = [];
let publicJwk: JWK;
let privateKey: CryptoKey;

beforeAll(async () => {
  const keys = await generateKeyPair('RS256');
  privateKey = keys.privateKey as CryptoKey;
  publicJwk = { ...(await exportJWK(keys.publicKey)), kid: 'idp-kid', alg: 'RS256', use: 'sig' } as JWK;
});

afterAll(async () => {
  await disposeServers(servers);
});

const mint = (claims: Record<string, unknown>) =>
  new SignJWT({ sub: 'ada', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'idp-kid' })
    .setIssuer(PROVIDER)
    .setAudience(AUDIENCE)
    .setExpirationTime('1h')
    .sign(privateKey);

async function initializeStatus(auth: Record<string, unknown>, token: string): Promise<number> {
  const server = await createTestFetchServer({
    info: { name: 'tenant-required', version: '1.0.0' },
    logging: { level: LogLevel.Off },
    apps: [DeskApp],
    auth: {
      mode: 'transparent',
      provider: PROVIDER,
      expectedAudience: AUDIENCE,
      providerConfig: { id: 'idp', jwks: { keys: [publicJwk] } },
      ...auth,
    },
  } as unknown as FrontMcpConfigInput);
  servers.push(server);
  const response = await server.handler(
    new Request('http://localhost/', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'spec', version: '1' } },
      }),
    }),
  );
  await response.body?.cancel();
  return response.status;
}

describe('auth.tenant refuses a token without a tenant', () => {
  it.each<[string, Record<string, unknown>]>([
    ['no tenant claim', {}],
    ['an empty tenant claim', { org_id: '' }],
    ['a tenant claim that is an array', { org_id: ['acme'] }],
    ['a tenant claim that is an object', { org_id: { id: 'acme' } }],
    ['a tenant claim that is a boolean', { org_id: true }],
  ])('refuses a token with %s, by default and with the 1.15 tenantRequired: true', async (_label, claims) => {
    expect(await initializeStatus({ tenant: 'org_id' }, await mint(claims))).toBe(401);
    expect(await initializeStatus({ tenant: 'org_id', tenantRequired: true }, await mint(claims))).toBe(401);
  });

  it('serves a token with a tenant', async () => {
    expect(await initializeStatus({ tenant: 'org_id' }, await mint({ org_id: 'acme' }))).toBe(200);
    expect(await initializeStatus({ tenant: 'org_id', tenantRequired: true }, await mint({ org_id: 'acme' }))).toBe(
      200,
    );
  });

  it('refuses when a tenant function returns nothing', async () => {
    expect(await initializeStatus({ tenant: () => undefined }, await mint({}))).toBe(401);
  });

  it('serves a token without a tenant with tenantRequired: false', async () => {
    expect(await initializeStatus({ tenant: 'org_id', tenantRequired: false }, await mint({}))).toBe(200);
  });

  it('serves every token on a server without auth.tenant', async () => {
    expect(await initializeStatus({}, await mint({}))).toBe(200);
  });
});
