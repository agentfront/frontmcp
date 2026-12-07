/**
 * DPoP-bound tokens (SEP-1932, RFC 9449): an agent proves its key at the token endpoint, gets a token bound to it,
 * and calls the MCP server with a fresh proof on every request; the same token without a proof is refused.
 */
import { dpopFetch, DpopKey } from '@frontmcp/auth';
import { Client, StreamableHTTPClientTransport } from '@frontmcp/protocol/client';
import { expect, TestServer } from '@frontmcp/testing';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-agent-auth/src/main.ts';
const AGENT_ID = 'enterprise-agent';
const AGENT_SECRET = 'agent-auth-e2e-value';
const BASIC = `Basic ${Buffer.from(`${AGENT_ID}:${AGENT_SECRET}`).toString('base64')}`;

let server: TestServer;
let baseUrl: string;

beforeAll(async () => {
  server = await TestServer.start({
    command: `npx tsx ${SERVER_ENTRY}`,
    project: 'demo-e2e-agent-auth',
    startupTimeout: 60000,
    env: { AGENT_SECRET, DPOP_REQUIRED: '1' },
    debug: process.env['DEBUG'] === '1',
  });
  baseUrl = server.info.baseUrl;
}, 90000);

afterAll(async () => {
  if (server) await server.stop();
});

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'dpop-e2e', version: '1' } },
});

function postMcp(headers: Record<string, string>): Promise<Response> {
  return fetch(`${baseUrl}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: INITIALIZE,
  });
}

async function machineToken(key?: DpopKey): Promise<Record<string, unknown>> {
  const tokenEndpoint = `${baseUrl}/oauth/token`;
  const response = await fetch(tokenEndpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: BASIC,
      ...(key && { dpop: await key.proof('POST', tokenEndpoint) }),
    },
    body: 'grant_type=client_credentials',
  });
  return (await response.json()) as Record<string, unknown>;
}

async function connect(fetchImpl: typeof fetch): Promise<Client> {
  const client = new Client({ name: 'dpop-e2e', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/`), { fetch: fetchImpl }));
  return client;
}

describe('DPoP-bound tokens (SEP-1932)', () => {
  it('advertises the algorithms and that bearer tokens are refused', async () => {
    const metadata = (await (await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)).json()) as Record<
      string,
      unknown
    >;
    expect(metadata['dpop_bound_access_tokens_required']).toBe(true);
    expect(metadata['dpop_signing_alg_values_supported']).toContain('ES256');
    const unauthenticated = await postMcp({});
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get('www-authenticate')).toContain('DPoP algs=');
  });

  it('serves an agent that proves its key on every request', async () => {
    const key = await DpopKey.generate();
    const token = await machineToken(key);
    expect(token['token_type']).toBe('DPoP');

    const client = await connect(dpopFetch(key, token['access_token'] as string));
    try {
      const result = await client.callTool({ name: 'whoami', arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ sub: `client:${AGENT_ID}` });
    } finally {
      await client.close();
    }
  });

  it('refuses the bound token sent as a bearer token, and a proof by another key', async () => {
    const key = await DpopKey.generate();
    const accessToken = (await machineToken(key))['access_token'] as string;

    const asBearer = await postMcp({ authorization: `Bearer ${accessToken}` });
    expect(asBearer.status).toBe(401);

    const stranger = await DpopKey.generate();
    await expect(connect(dpopFetch(stranger, accessToken))).rejects.toThrow();
  });

  it('refuses a captured proof replayed with its token', async () => {
    const key = await DpopKey.generate();
    const accessToken = (await machineToken(key))['access_token'] as string;
    const headers = {
      authorization: `DPoP ${accessToken}`,
      dpop: await key.proof('POST', `${baseUrl}/`, { accessToken }),
    };

    expect((await postMcp(headers)).status).toBe(200);
    const replayed = await postMcp(headers);
    expect(replayed.status).toBe(401);
    expect(replayed.headers.get('www-authenticate')).toContain('invalid_dpop_proof');
  });

  it('refuses a bearer token on a server that requires DPoP', async () => {
    const bearer = await machineToken();
    expect(bearer['token_type']).toBe('Bearer');
    const response = await postMcp({ authorization: `Bearer ${bearer['access_token'] as string}` });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('requires a DPoP-bound access token');
  });
});
