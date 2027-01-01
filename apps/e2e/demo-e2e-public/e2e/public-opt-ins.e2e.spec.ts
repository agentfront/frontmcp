/**
 * E2E: two 2.0 defaults of a public server, over HTTP.
 *
 * - `transport.sessions.missingSessionStatus`: a JSON-RPC request without a session id gets the JSON-RPC error
 *   -32600 (`data.code: SESSION_NOT_INITIALIZED`) with HTTP 400 by default, as the MCP spec says; with `200` it gets
 *   HTTP 200 and the same body, the 1.x status (#1704).
 * - `auth.foreignTokens` (BC2-023): a JWT this server does not verify (another issuer's) is served by default
 *   (`'auto'`) as an anonymous caller, exactly as one without a token: the JWT's roles and scopes count for nothing,
 *   and a tool `publicAccess` keeps from anonymous callers stays refused. When `publicAccess` admits no tool and no
 *   prompt, or with `'reject'`, it gets 401 with `WWW-Authenticate`. A JWT of the server's own (signed with its
 *   `JWT_SECRET`, naming it as the issuer) that is issued for another resource is invalid, not foreign: 401 with
 *   `WWW-Authenticate` under every setting, while one issued for this server is served as its user.
 */
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { expect, test } from '@frontmcp/testing';

const JWT_SECRET = 'public-e2e-shared-secret-0123456789abc';

const TOOLS_LIST = { jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} };
const NOT_INITIALIZED = {
  jsonrpc: '2.0',
  id: 7,
  error: {
    code: -32600,
    message: 'Session not initialized — send `initialize` first',
    data: { code: 'SESSION_NOT_INITIALIZED', transport: 'streamable-http', expected: 'initialize' },
  },
};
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

/** A JWT this server signed itself (its `JWT_SECRET`, issuer and name), issued for the resource `audience`. */
function ownJwt(baseUrl: string, audience: string): Promise<string> {
  return new SignJWT({ scope: 'notes:write', frontmcp_server: 'Demo E2E Public' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(new URL(baseUrl).origin)
    .setAudience(audience)
    .setSubject('user-1')
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(new TextEncoder().encode(JWT_SECRET));
}

const OTHER_RESOURCE = 'https://billing.example.com';

/** An own JWT for another resource gets 401 with an invalid_token challenge, whatever `foreignTokens` says. */
async function expectOwnTokenForAnotherResourceRefused(baseUrl: string): Promise<void> {
  const token = await ownJwt(baseUrl, OTHER_RESOURCE);
  const response = await post(baseUrl, INITIALIZE, { authorization: `Bearer ${token}` });

  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
}

const SERVER = 'apps/e2e/demo-e2e-public/src/main.ts';
const PROJECT = 'demo-e2e-public';

test.describe('a request without a session id (default)', () => {
  test.use({ server: SERVER, project: PROJECT, env: { JWT_SECRET } });

  test('is answered 400 with -32600 and data.code SESSION_NOT_INITIALIZED, without a warning', async ({ server }) => {
    const response = await post(server.info.baseUrl, TOOLS_LIST);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject(NOT_INITIALIZED);
    expect(server.getLogs().filter((line) => line.includes('missingSessionStatus'))).toHaveLength(0);
  });

  test('still lets initialize in', async ({ server }) => {
    const response = await post(server.info.baseUrl, INITIALIZE);

    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBeTruthy();
  });
});

test.describe('a request without a session id with missingSessionStatus: 200', () => {
  test.use({ server: SERVER, project: PROJECT, env: { JWT_SECRET, PUBLIC_MISSING_SESSION_STATUS: '200' } });

  test('is answered 200 with the same body, the 1.x status', async ({ server }) => {
    const response = await post(server.info.baseUrl, TOOLS_LIST);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject(NOT_INITIALIZED);
  });
});

test.describe('a JWT the public server does not verify (default)', () => {
  test.use({ server: SERVER, project: PROJECT, env: { JWT_SECRET, PUBLIC_ACCESS_TOOLS: 'whoami,list-notes' } });

  test('is served as an anonymous caller, with nothing the JWT claims', async ({ server }) => {
    const client = await server.createClient({ token: await foreignJwt() });
    try {
      const tools = await client.tools.list();
      const whoami = await client.tools.call('whoami', {});

      expect(tools.map((tool) => tool.name).sort()).toEqual(['list-notes', 'whoami']);
      expect(whoami).toBeSuccessful();
      expect(whoami.json()).toEqual({ anonymous: true, scopes: ['anonymous'], roles: [] });
    } finally {
      await client.disconnect();
    }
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

  test('refuses a JWT of its own issued for another resource with 401 and WWW-Authenticate', async ({ server }) => {
    await expectOwnTokenForAnotherResourceRefused(server.info.baseUrl);
  });

  test('serves a JWT of its own issued for this server as its user', async ({ server }) => {
    const client = await server.createClient({ token: await ownJwt(server.info.baseUrl, server.info.baseUrl) });
    try {
      const whoami = await client.tools.call('whoami', {});

      expect(whoami).toBeSuccessful();
      expect(whoami.json()).toMatchObject({ anonymous: false });
    } finally {
      await client.disconnect();
    }
  });
});

test.describe("a JWT with foreignTokens: 'anonymous'", () => {
  test.use({ server: SERVER, project: PROJECT, env: { JWT_SECRET, PUBLIC_FOREIGN_TOKENS: 'anonymous' } });

  test("serves another issuer's as an anonymous caller", async ({ server }) => {
    const client = await server.createClient({ token: await foreignJwt() });
    try {
      const whoami = await client.tools.call('whoami', {});

      expect(whoami).toBeSuccessful();
      expect(whoami.json()).toEqual({ anonymous: true, scopes: ['anonymous'], roles: [] });
    } finally {
      await client.disconnect();
    }
  });

  test('refuses one of its own issued for another resource with 401 and WWW-Authenticate', async ({ server }) => {
    await expectOwnTokenForAnotherResourceRefused(server.info.baseUrl);
  });
});

test.describe('a JWT the public server does not verify, when publicAccess admits no tool and no prompt', () => {
  test.use({ server: SERVER, project: PROJECT, env: { JWT_SECRET, PUBLIC_ACCESS_TOOLS: 'none' } });

  test('is refused with 401 and WWW-Authenticate', async ({ server }) => {
    const response = await post(server.info.baseUrl, INITIALIZE, { authorization: `Bearer ${await foreignJwt()}` });

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('Bearer');
  });
});

test.describe("a JWT the public server does not verify with foreignTokens: 'reject'", () => {
  test.use({ server: SERVER, project: PROJECT, env: { JWT_SECRET, PUBLIC_FOREIGN_TOKENS: 'reject' } });

  test('is refused with 401 and WWW-Authenticate, as in 1.x', async ({ server }) => {
    const response = await post(server.info.baseUrl, INITIALIZE, { authorization: `Bearer ${await foreignJwt()}` });

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('Bearer');
  });

  test('refuses a JWT of its own issued for another resource with 401 and WWW-Authenticate', async ({ server }) => {
    await expectOwnTokenForAnotherResourceRefused(server.info.baseUrl);
  });
});
