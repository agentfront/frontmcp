/**
 * E2E: a CIMD client whose document declares `token_endpoint_auth_method: 'private_key_jwt'` signs in, then
 * authenticates every token request with a client assertion signed by a key from its `jwks_uri` (RFC 7523).
 */
import * as http from 'node:http';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';

import { expect, MockCimdServer, test } from '@frontmcp/testing';
import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const REDIRECT_URI = 'http://localhost:3000/callback';

let cimdServer: MockCimdServer;
let privateKey: CryptoKey;

test.describe('CIMD private_key_jwt E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-cimd/src/main.ts',
    project: 'demo-e2e-cimd',
  });

  test.beforeAll(startKeyedCimdServer);

  test.afterAll(async () => {
    await cimdServer?.stop();
  });

  function clientAssertion(clientId: string, tokenEndpoint: string): Promise<string> {
    return new SignJWT({ jti: crypto.randomUUID() })
      .setProtectedHeader({ alg: 'ES256', kid: 'e2e-1' })
      .setIssuer(clientId)
      .setSubject(clientId)
      .setAudience(tokenEndpoint)
      .setIssuedAt()
      .setExpirationTime('2m')
      .sign(privateKey);
  }

  async function authorizationCode(baseUrl: string, clientId: string, codeVerifier: string): Promise<string> {
    const authorizeUrl = new URL(`${baseUrl}/oauth/authorize`);
    authorizeUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_challenge: sha256Base64url(codeVerifier),
      code_challenge_method: 'S256',
      state: 'e2e',
    }).toString();
    const loginPage = await fetch(authorizeUrl, { redirect: 'manual' });
    expect(loginPage.status).toBe(200);
    const pendingAuthId = (await loginPage.text()).match(/name="pending_auth_id"\s+value="([^"]+)"/)?.[1] ?? '';
    const cookie = loginPage.headers
      .getSetCookie()
      .map((setCookie) => setCookie.split(';')[0])
      .join('; ');

    const callbackUrl = new URL(`${baseUrl}/oauth/callback`);
    callbackUrl.search = new URLSearchParams({ pending_auth_id: pendingAuthId, email: 'e2e@example.com' }).toString();
    const callback = await fetch(callbackUrl, { redirect: 'manual', headers: { cookie } });
    expect([302, 303]).toContain(callback.status);
    return new URL(callback.headers.get('location') ?? baseUrl).searchParams.get('code') ?? '';
  }

  async function tokenRequest(baseUrl: string, form: Record<string, string>) {
    const response = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  test('exchanges the code and refreshes with assertions signed by a key from jwks_uri', async ({ server }) => {
    const baseUrl = server.info.baseUrl;
    const tokenEndpoint = `${baseUrl}/oauth/token`;
    const clientId = registerKeyClient('signed-desk');
    const codeVerifier = generateCodeVerifier();
    const code = await authorizationCode(baseUrl, clientId, codeVerifier);

    const issued = await tokenRequest(baseUrl, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: codeVerifier,
      client_id: clientId,
      client_assertion_type: ASSERTION_TYPE,
      client_assertion: await clientAssertion(clientId, tokenEndpoint),
    });
    expect(issued.status).toBe(200);

    const refreshed = await tokenRequest(baseUrl, {
      grant_type: 'refresh_token',
      refresh_token: String(issued.body['refresh_token']),
      client_id: clientId,
      client_assertion_type: ASSERTION_TYPE,
      client_assertion: await clientAssertion(clientId, tokenEndpoint),
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body['access_token']).toEqual(expect.any(String));
  });

  test('refuses a code exchange without a client assertion', async ({ server }) => {
    const baseUrl = server.info.baseUrl;
    const clientId = registerKeyClient('unsigned-desk');
    const codeVerifier = generateCodeVerifier();
    const code = await authorizationCode(baseUrl, clientId, codeVerifier);

    const refused = await tokenRequest(baseUrl, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: codeVerifier,
      client_id: clientId,
    });

    expect(refused.status).toBe(400);
    expect(refused.body['error']).toBe('invalid_client');
  });

  test('advertises private_key_jwt in the authorization server metadata', async ({ server }) => {
    const response = await fetch(`${server.info.baseUrl}/.well-known/oauth-authorization-server`);
    const metadata = (await response.json()) as Record<string, unknown>;

    expect(metadata['token_endpoint_auth_methods_supported']).toContain('private_key_jwt');
    expect(metadata['token_endpoint_auth_signing_alg_values_supported']).toContain('ES256');
  });
});

const OTHER_HOST = 'billing.example.com';

/** Serve a jwks_uri for the client keys, and sign with its key. */
async function startKeyedCimdServer(): Promise<void> {
  cimdServer = new MockCimdServer({ debug: false });
  await cimdServer.start();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'e2e-1', alg: 'ES256', use: 'sig' };
  cimdServer.registerInvalidDocument('/keys/jwks.json', { keys: [publicJwk] });
}

function registerKeyClient(name: string): string {
  return cimdServer.registerClient({
    name,
    redirectUris: [REDIRECT_URI],
    tokenEndpointAuthMethod: 'private_key_jwt',
    jwksUri: `${cimdServer.info.baseUrl}/keys/jwks.json`,
  });
}

function assertionFor(clientId: string, tokenEndpoint: string): Promise<string> {
  return new SignJWT({ jti: crypto.randomUUID() })
    .setProtectedHeader({ alg: 'ES256', kid: 'e2e-1' })
    .setIssuer(clientId)
    .setSubject(clientId)
    .setAudience(tokenEndpoint)
    .setIssuedAt()
    .setExpirationTime('2m')
    .sign(privateKey);
}

interface HostRequest {
  method: 'GET' | 'POST';
  path: string;
  headers?: Record<string, string>;
  body?: string;
}

/** Send a request to `port`, naming `host` in the Host header. */
function requestUnder(
  port: number,
  host: string,
  { method, path, headers, body = '' }: HostRequest,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: { host, ...headers, 'content-length': Buffer.byteLength(body) },
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (text += chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, text }));
        response.on('error', reject);
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

/** POST a form to `/oauth/token` on `port`, naming `host` in the Host header. */
async function tokenRequestUnder(
  port: number,
  host: string,
  form: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { status, text } = await requestUnder(port, host, {
    method: 'POST',
    path: '/oauth/token',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
  return { status, body: JSON.parse(text || '{}') as Record<string, unknown> };
}

/** Sign in at `baseUrl`, naming `host` in the Host header, and return the authorization code. */
async function codeFor(
  baseUrl: string,
  clientId: string,
  codeVerifier: string,
  host = new URL(baseUrl).host,
): Promise<string> {
  const port = Number(new URL(baseUrl).port);
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: sha256Base64url(codeVerifier),
    code_challenge_method: 'S256',
    state: 'e2e',
  });
  const loginPage = await requestUnder(port, host, { method: 'GET', path: `/oauth/authorize?${query}` });
  expect(loginPage.status).toBe(200);
  const pendingAuthId = loginPage.text.match(/name="pending_auth_id"\s+value="([^"]+)"/)?.[1] ?? '';
  const cookie = (loginPage.headers['set-cookie'] ?? []).map((setCookie) => setCookie.split(';')[0]).join('; ');
  const callbackQuery = new URLSearchParams({ pending_auth_id: pendingAuthId, email: 'e2e@example.com' });
  const path = `/oauth/callback?${callbackQuery}`;
  const callback = await requestUnder(port, host, { method: 'GET', path, headers: { cookie } });
  expect([302, 303]).toContain(callback.status);
  return new URL(callback.headers.location ?? baseUrl).searchParams.get('code') ?? '';
}

/**
 * A server that names no address (no FRONTMCP_PUBLIC_URL, local.issuer, expectedAudience or allowed hosts) and answers
 * any Host takes its address from each request, so the token endpoint an assertion must name would follow the Host the
 * client sends: such a server takes no client assertion, apart from one for a loopback address (BC2-210).
 */
test.describe('CIMD private_key_jwt on a server whose address follows the request', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-cimd/src/main.ts',
    project: 'demo-e2e-cimd',
    env: { DNS_REBINDING_PROTECTION: 'off' },
  });

  test.beforeAll(startKeyedCimdServer);

  test.afterAll(async () => {
    await cimdServer?.stop();
  });

  test('refuses an assertion for another server’s token endpoint under that server’s Host', async ({ server }) => {
    const clientId = registerKeyClient('unpinned-desk');
    const codeVerifier = generateCodeVerifier();
    const code = await codeFor(server.info.baseUrl, clientId, codeVerifier);

    const refused = await tokenRequestUnder(server.info.port, OTHER_HOST, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: codeVerifier,
      client_id: clientId,
      client_assertion_type: ASSERTION_TYPE,
      client_assertion: await assertionFor(clientId, `http://${OTHER_HOST}/oauth/token`),
    });

    // A code exchange answers a failed client authentication with 400, as for every CIMD client
    expect([refused.status, refused.body['error']]).toEqual([400, 'invalid_client']);
    expect(refused.body['access_token']).toBeUndefined();
  });

  test('takes an assertion for its loopback address', async ({ server }) => {
    const clientId = registerKeyClient('loopback-desk');
    const codeVerifier = generateCodeVerifier();
    const code = await codeFor(server.info.baseUrl, clientId, codeVerifier);
    const loopbackHost = `localhost:${server.info.port}`;

    const issued = await tokenRequestUnder(server.info.port, loopbackHost, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: codeVerifier,
      client_id: clientId,
      client_assertion_type: ASSERTION_TYPE,
      client_assertion: await assertionFor(clientId, `http://${loopbackHost}/oauth/token`),
    });

    expect(issued.status).toBe(200);
    expect(issued.body['access_token']).toEqual(expect.any(String));
  });
});

/**
 * A server whose only address is auth.expectedAudience, answering any Host: an assertion must name the token endpoint on
 * that address, never the one on the Host the client sends (BC2-210).
 */
test.describe('CIMD private_key_jwt on a server whose only address is expectedAudience', () => {
  const AUDIENCE_HOST = 'desk.example.com';

  test.use({
    server: 'apps/e2e/demo-e2e-cimd/src/main.ts',
    project: 'demo-e2e-cimd',
    env: { DNS_REBINDING_PROTECTION: 'off', EXPECTED_AUDIENCE: `http://${AUDIENCE_HOST}` },
  });

  test.beforeAll(startKeyedCimdServer);

  test.afterAll(async () => {
    await cimdServer?.stop();
  });

  /** Sign in, then exchange the code under `host` with an assertion for `tokenEndpoint`. */
  async function exchangeUnder(baseUrl: string, port: number, host: string, tokenEndpoint: string) {
    const clientId = registerKeyClient(`audience-desk-${crypto.randomUUID()}`);
    const codeVerifier = generateCodeVerifier();
    const code = await codeFor(baseUrl, clientId, codeVerifier);
    return tokenRequestUnder(port, host, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: codeVerifier,
      client_id: clientId,
      client_assertion_type: ASSERTION_TYPE,
      client_assertion: await assertionFor(clientId, tokenEndpoint),
    });
  }

  test('refuses an assertion for the token endpoint on a Host expectedAudience does not name', async ({ server }) => {
    const refused = await exchangeUnder(
      server.info.baseUrl,
      server.info.port,
      OTHER_HOST,
      `http://${OTHER_HOST}/oauth/token`,
    );

    expect([refused.status, refused.body['error']]).toEqual([400, 'invalid_client']);
    expect(refused.body['access_token']).toBeUndefined();
  });

  test('takes an assertion for the token endpoint on the expectedAudience address', async ({ server }) => {
    const issued = await exchangeUnder(
      server.info.baseUrl,
      server.info.port,
      AUDIENCE_HOST,
      `http://${AUDIENCE_HOST}/oauth/token`,
    );

    expect(issued.status).toBe(200);
    expect(issued.body['access_token']).toEqual(expect.any(String));
  });
});

/** On Vercel, a server with no configured address knows its production address from the platform. */
test.describe('CIMD private_key_jwt on a production deployment on Vercel', () => {
  const PRODUCTION_HOST = 'desk.example.com';

  test.use({
    server: 'apps/e2e/demo-e2e-cimd/src/main.ts',
    project: 'demo-e2e-cimd',
    env: {
      DNS_REBINDING_PROTECTION: 'off',
      VERCEL: '1',
      VERCEL_ENV: 'production',
      VERCEL_PROJECT_PRODUCTION_URL: PRODUCTION_HOST,
    },
  });

  test.beforeAll(startKeyedCimdServer);

  test.afterAll(async () => {
    await cimdServer?.stop();
  });

  async function exchangeUnder(baseUrl: string, port: number, host: string, audience: string) {
    const clientId = registerKeyClient(`vercel-desk-${crypto.randomUUID()}`);
    const codeVerifier = generateCodeVerifier();
    const code = await codeFor(baseUrl, clientId, codeVerifier, host);
    return tokenRequestUnder(port, host, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: codeVerifier,
      client_id: clientId,
      client_assertion_type: ASSERTION_TYPE,
      client_assertion: await assertionFor(clientId, audience),
    });
  }

  async function documentUnder(port: number, path: string): Promise<Record<string, unknown>> {
    const { status, text } = await requestUnder(port, PRODUCTION_HOST, { method: 'GET', path });
    expect(status).toBe(200);
    return JSON.parse(text) as Record<string, unknown>;
  }

  function openSession(port: number, headers: Record<string, string> = {}) {
    const clientInfo = { name: 'e2e-client', version: '1.0.0' };
    const params = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo };
    return requestUnder(port, PRODUCTION_HOST, {
      method: 'POST',
      path: '/',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params }),
    });
  }

  test('names itself with https, and accepts what it names', async ({ server }) => {
    const { baseUrl, port } = server.info;
    const refused = await openSession(port);
    const { resource, authorization_servers } = await documentUnder(port, '/.well-known/oauth-protected-resource');
    const { issuer, token_endpoint } = await documentUnder(port, '/.well-known/oauth-authorization-server');

    expect(refused.status).toBe(401);
    expect(refused.headers['www-authenticate']).toContain(`resource_metadata="https://${PRODUCTION_HOST}/`);
    expect([resource, authorization_servers, issuer]).toEqual([
      `https://${PRODUCTION_HOST}`,
      [`https://${PRODUCTION_HOST}`],
      `https://${PRODUCTION_HOST}`,
    ]);

    for (const audience of [String(issuer), String(token_endpoint)]) {
      const issued = await exchangeUnder(baseUrl, port, PRODUCTION_HOST, audience);
      expect(issued.status).toBe(200);
      const opened = await openSession(port, { authorization: `Bearer ${issued.body['access_token']}` });
      expect(opened.status).toBe(200);
    }
  });

  test('refuses an assertion for another host the request names', async ({ server }) => {
    const { baseUrl, port } = server.info;
    const refused = await exchangeUnder(baseUrl, port, OTHER_HOST, `https://${OTHER_HOST}/oauth/token`);

    expect([refused.status, refused.body['error']]).toEqual([400, 'invalid_client']);
  });
});
