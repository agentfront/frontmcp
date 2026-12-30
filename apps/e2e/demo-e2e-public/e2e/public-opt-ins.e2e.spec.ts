/**
 * E2E: two opt-ins of a public server, over HTTP.
 *
 * - `transport.sessions.missingSessionStatus`: a JSON-RPC request without a session id gets the JSON-RPC error
 *   -32600 with HTTP 200 by default, and one warning names the option; with `400` it gets HTTP 400 and the same body.
 * - `auth.foreignTokens`: a JWT this server does not verify (another issuer's) gets 401 by default, and one warning
 *   names the option. With `'anonymous'` the request is served as an anonymous caller, exactly as one without a
 *   token: the JWT's roles and scopes count for nothing, and a tool `publicAccess` keeps from anonymous callers stays
 *   refused.
 */
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { expect, test } from '@frontmcp/testing';

const JWT_SECRET = 'public-e2e-shared-secret-0123456789abc';
const MISSING_SESSION_NOTE = 'Set transport.sessions.missingSessionStatus to 400';
const FOREIGN_TOKEN_NOTE = "Set auth.foreignTokens to 'anonymous'";

const TOOLS_LIST = { jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} };
const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } },
};

function post(baseUrl: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${baseUrl}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  });
}

/** A JWT signed by an issuer this server has never heard of, claiming admin roles and a broad scope. */
async function foreignJwt(): Promise<string> {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const kid = (await exportJWK(publicKey)).n?.slice(0, 8) ?? 'foreign';
  return new SignJWT({ roles: ['admin'], scope: 'notes:write admin' })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer('https://other-issuer.example.com')
    .setSubject('user-from-elsewhere')
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
}

test.describe('a request without a session id (default)', () => {
  test.use({ server: 'apps/e2e/demo-e2e-public/src/main.ts', project: 'demo-e2e-public', env: { JWT_SECRET } });

  test('is answered 200 with -32600, and one warning names missingSessionStatus', async ({ server }) => {
    const first = await post(server.info.baseUrl, TOOLS_LIST);
    const second = await post(server.info.baseUrl, TOOLS_LIST);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.json()).toMatchObject({ jsonrpc: '2.0', id: 7, error: { code: -32600 } });
    expect(server.getLogs().filter((line) => line.includes(MISSING_SESSION_NOTE))).toHaveLength(1);
  });
});

test.describe('a request without a session id with missingSessionStatus: 400', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-public/src/main.ts',
    project: 'demo-e2e-public',
    env: { JWT_SECRET, PUBLIC_MISSING_SESSION_STATUS: '400' },
  });

  test('is answered 400 with the same -32600 body, and no warning', async ({ server }) => {
    const response = await post(server.info.baseUrl, TOOLS_LIST);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ jsonrpc: '2.0', id: 7, error: { code: -32600 } });
    expect(server.getLogs().filter((line) => line.includes(MISSING_SESSION_NOTE))).toHaveLength(0);
  });

  test('still lets initialize in', async ({ server }) => {
    const response = await post(server.info.baseUrl, INITIALIZE);

    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBeTruthy();
  });
});

test.describe('a JWT the public server does not verify (default)', () => {
  test.use({ server: 'apps/e2e/demo-e2e-public/src/main.ts', project: 'demo-e2e-public', env: { JWT_SECRET } });

  test('is refused with 401, and one warning names foreignTokens', async ({ server }) => {
    const token = await foreignJwt();
    const first = await post(server.info.baseUrl, INITIALIZE, { authorization: `Bearer ${token}` });
    const second = await post(server.info.baseUrl, INITIALIZE, { authorization: `Bearer ${token}` });

    expect(first.status).toBe(401);
    expect(second.status).toBe(401);
    expect(server.getLogs().filter((line) => line.includes(FOREIGN_TOKEN_NOTE))).toHaveLength(1);
  });
});

test.describe("a JWT the public server does not verify with foreignTokens: 'anonymous'", () => {
  test.use({
    server: 'apps/e2e/demo-e2e-public/src/main.ts',
    project: 'demo-e2e-public',
    env: { JWT_SECRET, PUBLIC_FOREIGN_TOKENS: 'anonymous', PUBLIC_ACCESS_TOOLS: 'whoami,list-notes' },
  });

  test('is served as an anonymous caller, with nothing the JWT claims', async ({ server }) => {
    const client = await server.createClient({ token: await foreignJwt() });
    try {
      const tools = await client.tools.list();
      const whoami = await client.tools.call('whoami', {});

      expect(tools.map((tool) => tool.name).sort()).toEqual(['list-notes', 'whoami']);
      expect(whoami).toBeSuccessful();
      expect(whoami.json()).toEqual({ anonymous: true, scopes: ['anonymous'], roles: [] });
      expect(server.getLogs().filter((line) => line.includes(FOREIGN_TOKEN_NOTE))).toHaveLength(0);
    } finally {
      await client.disconnect();
    }
  });

  test('does not cover an expired token of the server itself: 401, so the client gets a new one', async ({
    server,
  }) => {
    const expired = await new SignJWT({ sub: 'anon:1' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(server.info.baseUrl)
      .setAudience(server.info.baseUrl)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
      .sign(new TextEncoder().encode(JWT_SECRET));

    const response = await post(server.info.baseUrl, INITIALIZE, { authorization: `Bearer ${expired}` });

    expect(response.status).toBe(401);
  });

  test('stays refused a tool publicAccess keeps from anonymous callers', async ({ server }) => {
    const client = await server.createClient({ token: await foreignJwt() });
    try {
      const refused = await client.tools.call('create-note', { title: 'x', content: 'y' });

      expect(refused).toBeError();
      expect(JSON.stringify(refused.raw)).toContain('not available to anonymous callers');
    } finally {
      await client.disconnect();
    }
  });
});
