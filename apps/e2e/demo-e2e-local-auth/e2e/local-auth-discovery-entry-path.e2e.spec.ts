/**
 * E2E: a client finds the sign-in of a server with its MCP endpoint at `/mcp` and an issuer without that path, the way
 * RFC 9728 and RFC 8414 lead it: from the refused request to the resource, and from there to the authorization server.
 */
import { expect, TestServer } from '@frontmcp/testing';

const ISSUER = 'https://desk.example.com';

describe('discovery of the sign-in with an entry path E2E', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-local-auth/src/main.credentials.ts',
      project: 'demo-e2e-local-auth',
      startupTimeout: 60000,
      env: { ENTRY_PATH: '/mcp', FRONTMCP_PUBLIC_URL: ISSUER, LOCAL_ISSUER: ISSUER },
    });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('leads from the refused request to the endpoints and the keys', async () => {
    // What a proxy at the public address does
    const open = (address: string, init?: RequestInit) => fetch(address.replace(ISSUER, server.info.baseUrl), init);

    const refused = await open(`${ISSUER}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } },
      }),
    });
    expect(refused.status).toBe(401);
    const resourceUrl = /resource_metadata="([^"]+)"/.exec(refused.headers.get('www-authenticate') ?? '')?.[1] ?? '';
    const resource = (await (await open(resourceUrl)).json()) as { authorization_servers: string[] };
    expect(resource.authorization_servers).toEqual([ISSUER]);

    const found = await open(`${ISSUER}/.well-known/oauth-authorization-server`);
    expect(found.status).toBe(200);
    const metadata = (await found.json()) as Record<string, string>;
    expect(metadata['issuer']).toBe(ISSUER);
    expect((await open(metadata['authorization_endpoint'])).status).not.toBe(404);
    expect((await open(metadata['jwks_uri'])).status).toBe(200);
  });
});
