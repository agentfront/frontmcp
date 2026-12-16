/**
 * A gateway whose remote app has `remoteAuth: { mode: 'wag' }`: it presents a Workload Authorization Grant from its
 * assertion callback at the remote's authorization server, and calls the remote with the token it gets back.
 *
 * Each remote is a FrontMCP server in local mode whose `wag` entry trusts the gateway's Workload Identity Provider key,
 * generated here; one of them requires DPoP. The remote claims each grant's `jti` once, so a token request never
 * succeeds with a grant sent before.
 */
import { randomBytes } from 'node:crypto';

import { exportJWK, generateKeyPair } from 'jose';

import { expect, test, TestServer } from '@frontmcp/testing';

const WORKLOAD_SUBJECT = 'wag:gateway-wip:agent-gateway';

let bearerRemote: TestServer | null = null;
let dpopRemote: TestServer | null = null;
const bearerGatewayEnv: Record<string, string> = {};
const dpopGatewayEnv: Record<string, string> = { WAG_GATEWAY_DPOP: '1' };
const productionGatewayEnv: Record<string, string> = {
  NODE_ENV: 'production',
  MCP_SESSION_SECRET: randomBytes(32).toString('hex'),
};

interface TokenInfo {
  sub: string;
  scheme: string;
  tokenId: string | null;
}

function startRemote(env: Record<string, string>): Promise<TestServer> {
  return TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-remote/src/wag-remote/main.ts',
    project: 'demo-e2e-remote',
    port: 0,
    startupTimeout: 60000,
    env,
  });
}

beforeAll(async () => {
  const provider = await generateKeyPair('ES256', { extractable: true });
  const publicJwk = { ...(await exportJWK(provider.publicKey)), kid: 'wip-1', alg: 'ES256' };
  const providerJwks = JSON.stringify({ keys: [publicJwk] });
  const providerKey = JSON.stringify(await exportJWK(provider.privateKey));
  bearerRemote = await startRemote({ WAG_PROVIDER_JWKS: providerJwks });
  dpopRemote = await startRemote({ WAG_PROVIDER_JWKS: providerJwks, WAG_DPOP_REQUIRED: '1' });
  Object.assign(bearerGatewayEnv, { WAG_REMOTE_PORT: String(bearerRemote.info.port), WAG_PROVIDER_KEY: providerKey });
  Object.assign(dpopGatewayEnv, { WAG_REMOTE_PORT: String(dpopRemote.info.port), WAG_PROVIDER_KEY: providerKey });
  Object.assign(productionGatewayEnv, {
    WAG_REMOTE_PORT: String(bearerRemote.info.port),
    WAG_PROVIDER_KEY: providerKey,
  });
}, 180000);

afterAll(async () => {
  await Promise.all([bearerRemote?.stop(), dpopRemote?.stop()]);
  bearerRemote = null;
  dpopRemote = null;
}, 30000);

test.describe('remoteAuth wag: a gateway calls a remote that accepts workload grants', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote/src/main-wag.ts',
    project: 'demo-e2e-remote',
    port: 0,
    publicMode: true,
    startupTimeout: 60000,
    env: bearerGatewayEnv,
  });

  test('lists and calls the remote tools with a Bearer token from one grant', async ({ mcp }) => {
    const tools = (await mcp.tools.list()).map((tool) => tool.name);
    expect(tools).toEqual(expect.arrayContaining(['wag.echo', 'wag.token-info']));

    const result = await mcp.tools.call('wag.echo', { message: 'over a workload grant' });
    expect(result).toBeSuccessful();
    expect(result).toHaveTextContent('over a workload grant');

    const first = (await mcp.tools.call('wag.token-info', {})).json<TokenInfo>();
    const second = (await mcp.tools.call('wag.token-info', {})).json<TokenInfo>();
    expect(first).toMatchObject({ sub: WORKLOAD_SUBJECT, scheme: 'Bearer' });
    expect(second.tokenId).toBe(first.tokenId);

    const grants = (await mcp.tools.call('grants-signed', {})).json<{ audiences: string[] }>();
    expect(grants.audiences).toEqual([`http://localhost:${bearerRemote?.info.port}`]);
  });
});

test.describe('remoteAuth wag: a gateway with a DPoP key calls a remote that requires DPoP', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote/src/main-wag.ts',
    project: 'demo-e2e-remote',
    port: 0,
    publicMode: true,
    startupTimeout: 60000,
    env: dpopGatewayEnv,
  });

  test('calls succeed with the DPoP scheme and never with Bearer', async ({ mcp }) => {
    const result = await mcp.tools.call('wag.echo', { message: 'over a bound token' });
    expect(result).toBeSuccessful();
    expect(result).toHaveTextContent('over a bound token');

    const first = (await mcp.tools.call('wag.token-info', {})).json<TokenInfo>();
    const second = (await mcp.tools.call('wag.token-info', {})).json<TokenInfo>();
    expect(first).toMatchObject({ sub: WORKLOAD_SUBJECT, scheme: 'DPoP' });
    expect(second.tokenId).toBe(first.tokenId);

    const grants = (await mcp.tools.call('grants-signed', {})).json<{ audiences: string[] }>();
    expect(grants.audiences).toEqual([`http://localhost:${dpopRemote?.info.port}`]);
  });
});

describe('remoteAuth wag: a production gateway whose remote is plain http', () => {
  it('refuses the remote before it asks for a grant, so the gateway does not start', async () => {
    const printed = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(
        TestServer.start({
          command: 'npx tsx apps/e2e/demo-e2e-remote/src/main-wag.ts',
          project: 'demo-e2e-remote',
          port: 0,
          startupTimeout: 60000,
          env: productionGatewayEnv,
        }),
      ).rejects.toThrow(/exited unexpectedly/);
      const logs = printed.mock.calls.flat().join('\n');
      expect(logs).toContain('the remote URL must be an https URL in production, so no grant is asked for it');
    } finally {
      printed.mockRestore();
    }
  }, 90000);
});
