/**
 * Enterprise-Managed Authorization (SEP-990): the client exchanges its ID token for an ID-JAG at the enterprise
 * identity provider, redeems the ID-JAG at FrontMCP's token endpoint, and calls the server as the asserted user.
 */
import { createServer, request as httpRequest, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';

import {
  ID_JAG_GRANT_PROFILE,
  ID_JAG_TOKEN_TYPE,
  JWT_BEARER_GRANT_TYPE,
  redeemIdJag,
  requestIdJag,
  TokenEndpointError,
} from '@frontmcp/auth';
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';
import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-agent-auth/src/main.ts';
const IDP_ISSUER = 'https://idp.agent-auth.example.test';
const AGENT_ID = 'enterprise-agent';
const AGENT_SECRET = 'agent-auth-e2e-value';

let idpKey: CryptoKey;
let idpJwks: string;
let server: TestServer;
let baseUrl: string;
let idp: HttpServer;
let idpTokenEndpoint: string;
let elsewhere: HttpServer;
let elsewhereTokenEndpoint: string;
const elsewhereBodies: string[] = [];

/** Another origin a redirect could point at: it records any token request it receives. */
function startElsewhere(): Promise<void> {
  elsewhere = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      elsewhereBodies.push(body);
      response.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"invalid_request"}');
    });
  });
  return new Promise((resolve) => elsewhere.listen(0, 'localhost', resolve)).then(() => {
    elsewhereTokenEndpoint = `http://localhost:${(elsewhere.address() as AddressInfo).port}/token`;
  });
}

/** A minimal enterprise identity provider: its token endpoint exchanges an ID token for an ID-JAG. */
function startIdentityProvider(): Promise<void> {
  idp = createServer((request, response) => {
    if (request.url === '/moved/token') {
      response.writeHead(307, { location: elsewhereTokenEndpoint }).end();
      return;
    }
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', async () => {
      const form = new URLSearchParams(body);
      if (form.get('requested_token_type') !== ID_JAG_TOKEN_TYPE || form.get('subject_token') !== 'dana-id-token') {
        response.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"invalid_grant"}');
        return;
      }
      const assertion = await signIdJag({ aud: form.get('audience'), scope: form.get('scope') ?? undefined });
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ issued_token_type: ID_JAG_TOKEN_TYPE, access_token: assertion, token_type: 'N_A' }));
    });
  });
  return new Promise((resolve) => idp.listen(0, '127.0.0.1', resolve)).then(() => {
    idpTokenEndpoint = `http://127.0.0.1:${(idp.address() as AddressInfo).port}/oauth2/token`;
  });
}

function signIdJag(claims: Record<string, unknown>): Promise<string> {
  return new SignJWT({ iss: IDP_ISSUER, sub: 'U-dana', client_id: AGENT_ID, jti: `jti-${Date.now()}`, ...claims })
    .setProtectedHeader({ alg: 'ES256', typ: 'oauth-id-jag+jwt' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(idpKey);
}

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  idpKey = pair.privateKey;
  idpJwks = JSON.stringify({ keys: [await exportJWK(pair.publicKey)] });
  await startElsewhere();
  await startIdentityProvider();
  server = await TestServer.start({
    command: `npx tsx ${SERVER_ENTRY}`,
    project: 'demo-e2e-agent-auth',
    startupTimeout: 60000,
    env: { IDP_JWKS: idpJwks, AGENT_SECRET },
    debug: process.env['DEBUG'] === '1',
  });
  baseUrl = server.info.baseUrl;
}, 90000);

afterAll(async () => {
  if (server) await server.stop();
  await new Promise((resolve) => idp?.close(resolve));
  await new Promise((resolve) => elsewhere?.close(resolve));
});

describe('ID-JAG (SEP-990)', () => {
  it('advertises the jwt-bearer grant and the ID-JAG profile', async () => {
    const metadata = (await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json()) as Record<
      string,
      unknown
    >;
    expect(metadata['grant_types_supported']).toContain(JWT_BEARER_GRANT_TYPE);
    expect(metadata['authorization_grant_profiles_supported']).toEqual([ID_JAG_GRANT_PROFILE]);
  });

  it('turns an ID token into an access token for the user, without a sign-in', async () => {
    const metadata = (await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json()) as {
      issuer: string;
      token_endpoint: string;
    };
    const jag = await requestIdJag({
      tokenEndpoint: idpTokenEndpoint,
      clientId: 'chat-client',
      idToken: 'dana-id-token',
      audience: metadata.issuer,
      scope: 'chat.read',
    });
    const token = await redeemIdJag({
      tokenEndpoint: metadata.token_endpoint,
      clientId: AGENT_ID,
      clientSecret: AGENT_SECRET,
      assertion: jag.access_token,
    });
    expect(token).toMatchObject({ token_type: 'Bearer', scope: 'chat.read' });
    expect(token).not.toHaveProperty('refresh_token');

    const client = await McpTestClient.create({
      baseUrl,
      transport: 'streamable-http',
      auth: { token: token.access_token },
    }).buildAndConnect();
    try {
      const result = await client.tools.call('whoami', {});
      expect(result).toBeSuccessful();
      expect(result.json<{ sub: string; scopes: string[] }>()).toMatchObject({ sub: 'U-dana', scopes: ['chat.read'] });
    } finally {
      await client.disconnect();
    }
  });

  it('does not follow a redirect that would carry the ID token to another origin', async () => {
    const failure = requestIdJag({
      tokenEndpoint: idpTokenEndpoint.replace('/oauth2/token', '/moved/token'),
      clientId: 'chat-client',
      idToken: 'dana-id-token',
      audience: baseUrl,
    });

    await expect(failure).rejects.toThrow();
    expect(elsewhereBodies).toEqual([]);
  });

  it('refuses an http token endpoint off this machine before sending the ID token', async () => {
    await expect(
      requestIdJag({
        tokenEndpoint: 'http://idp.agent-auth.example.test/oauth2/token',
        clientId: 'chat-client',
        idToken: 'dana-id-token',
        audience: baseUrl,
      }),
    ).rejects.toThrow(/is not an https URL/);
  });

  it('gives the caller a tenant the identity provider may name, and refuses another with invalid_grant', async () => {
    const metadata = (await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json()) as {
      issuer: string;
      token_endpoint: string;
    };
    const tokenEndpoint = metadata.token_endpoint;
    const token = await redeemIdJag({
      tokenEndpoint,
      clientId: AGENT_ID,
      clientSecret: AGENT_SECRET,
      assertion: await signIdJag({ aud: metadata.issuer, scope: 'chat.read', tenant: 'acme' }),
    });

    const client = await McpTestClient.create({
      baseUrl,
      transport: 'streamable-http',
      auth: { token: token.access_token },
    }).buildAndConnect();
    try {
      const result = await client.tools.call('whoami', {});
      expect(result).toBeSuccessful();
      expect(result.json<{ sub: string; tenant: string | null }>()).toMatchObject({ sub: 'U-dana', tenant: 'acme' });
    } finally {
      await client.disconnect();
    }

    const failure = redeemIdJag({
      tokenEndpoint,
      clientId: AGENT_ID,
      clientSecret: AGENT_SECRET,
      assertion: await signIdJag({ aud: metadata.issuer, scope: 'chat.read', tenant: 'globex' }),
    });
    await expect(failure).rejects.toMatchObject({ error: 'invalid_grant' });
  });

  it('refuses an ID-JAG issued for another authorization server with invalid_grant', async () => {
    const failure = redeemIdJag({
      tokenEndpoint: `${baseUrl}/oauth/token`,
      clientId: AGENT_ID,
      clientSecret: AGENT_SECRET,
      assertion: await signIdJag({ aud: 'https://other-as.example' }),
    });
    await expect(failure).rejects.toBeInstanceOf(TokenEndpointError);
    await expect(failure).rejects.toMatchObject({ error: 'invalid_grant' });
  });

  it('redeems the same ID-JAG twice while it is valid', async () => {
    const assertion = await signIdJag({ aud: `${baseUrl}`, scope: 'chat.read' });
    const redeem = () =>
      redeemIdJag({
        tokenEndpoint: `${baseUrl}/oauth/token`,
        clientId: AGENT_ID,
        clientSecret: AGENT_SECRET,
        assertion,
      });

    await expect(redeem()).resolves.toMatchObject({ token_type: 'Bearer' });
    await expect(redeem()).resolves.toMatchObject({ token_type: 'Bearer' });
  });

  it('ignores a resource that is not a string in a JSON token request, as an ID-JAG takes none', async () => {
    const response = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Basic ${Buffer.from(`${AGENT_ID}:${AGENT_SECRET}`).toString('base64')}`,
      },
      body: JSON.stringify({
        grant_type: JWT_BEARER_GRANT_TYPE,
        assertion: await signIdJag({ aud: `${baseUrl}`, scope: 'chat.read' }),
        resource: null,
      }),
    });

    expect(response.status).toBe(200);
  });

  it('refuses a person sign-in whose subject starts with wag:, and signs in another', async () => {
    expect(await signInStatus(baseUrl, 'wag:acme:a1')).toBe(400);
    expect(await signInStatus(baseUrl, 'dana')).toBe(302);
  });

  it('refuses a client that does not authenticate with invalid_client', async () => {
    const failure = redeemIdJag({
      tokenEndpoint: `${baseUrl}/oauth/token`,
      clientId: AGENT_ID,
      clientSecret: 'wrong',
      assertion: await signIdJag({ aud: `${baseUrl}` }),
    });
    await expect(failure).rejects.toMatchObject({ status: 401, error: 'invalid_client' });
  });
});

/** Sign a person in on the login page as `username`, as a browser does, and return the callback's status. */
async function signInStatus(origin: string, username: string): Promise<number> {
  const authorize = new URL(`${origin}/oauth/authorize`);
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: 'desk-app',
    redirect_uri: 'http://127.0.0.1:5555/cb',
    code_challenge: sha256Base64url(generateCodeVerifier()),
    code_challenge_method: 'S256',
  }).toString();
  const page = await fetch(authorize, { redirect: 'manual' });
  expect(page.status).toBe(200);
  const pendingAuthId = (await page.text()).match(/name="pending_auth_id"\s+value="([^"]+)"/)?.[1] ?? '';
  const cookie = page.headers
    .getSetCookie()
    .map((setCookie) => setCookie.split(';')[0])
    .join('; ');
  const callback = new URL(`${origin}/oauth/callback`);
  callback.search = new URLSearchParams({ pending_auth_id: pendingAuthId, username }).toString();
  return (await fetch(callback, { redirect: 'manual', headers: { cookie } })).status;
}

/** Sign a person in on the login page as `username`, as a browser does, and return the access token for the code. */
async function signInToken(origin: string, username: string): Promise<string> {
  const verifier = generateCodeVerifier();
  const authorize = new URL(`${origin}/oauth/authorize`);
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: 'desk-app',
    redirect_uri: 'http://127.0.0.1:5555/cb',
    code_challenge: sha256Base64url(verifier),
    code_challenge_method: 'S256',
  }).toString();
  const page = await fetch(authorize, { redirect: 'manual' });
  const pendingAuthId = (await page.text()).match(/name="pending_auth_id"\s+value="([^"]+)"/)?.[1] ?? '';
  const cookie = page.headers
    .getSetCookie()
    .map((setCookie) => setCookie.split(';')[0])
    .join('; ');
  const callback = new URL(`${origin}/oauth/callback`);
  callback.search = new URLSearchParams({ pending_auth_id: pendingAuthId, username }).toString();
  const redirect = await fetch(callback, { redirect: 'manual', headers: { cookie } });
  const code = new URL(redirect.headers.get('location') ?? origin).searchParams.get('code') ?? '';
  const tokens = await fetch(`${origin}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: 'desk-app',
      redirect_uri: 'http://127.0.0.1:5555/cb',
      code_verifier: verifier,
    }).toString(),
  });
  expect(tokens.status).toBe(200);
  return ((await tokens.json()) as { access_token: string }).access_token;
}

/** The status of an MCP initialize sent to `origin` with `token`, naming `host` in the Host header. */
async function initializeStatus(origin: string, host: string, token: string): Promise<number> {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } },
  });
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
  };
  return (await postWithHost(`${origin}/`, host, headers, body)).status;
}

/** GET `url` with the Host header set to `host`, which fetch does not let a caller set, and its JSON body. */
function getWithHost(url: string, host: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(url, { method: 'GET', headers: { host } }, (response) => {
      let text = '';
      response.on('data', (chunk) => (text += chunk));
      response.on('end', () => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        resolve({ status: response.statusCode ?? 0, body: parsed });
      });
    });
    outgoing.on('error', reject);
    outgoing.end();
  });
}

/** POST to `url` with the Host header set to `host`, and its JSON body. */
function postWithHost(
  url: string,
  host: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(url, { method: 'POST', headers: { ...headers, host } }, (response) => {
      let text = '';
      response.on('data', (chunk) => (text += chunk));
      response.on('end', () => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        resolve({ status: response.statusCode ?? 0, body: parsed });
      });
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

describe('ID-JAG on a server whose issuer local.issuer pins', () => {
  let pinnedByIssuer: TestServer;

  beforeAll(async () => {
    pinnedByIssuer = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-agent-auth',
      startupTimeout: 60000,
      env: { IDP_JWKS: idpJwks, AGENT_SECRET, HOST_CHECK: 'off' },
      debug: process.env['DEBUG'] === '1',
    });
  }, 90000);

  afterAll(async () => {
    if (pinnedByIssuer) await pinnedByIssuer.stop();
  });

  it('gives the token the pinned audience when the request names another Host', async () => {
    const localIssuer = pinnedByIssuer.info.baseUrl;
    const assertion = await signIdJag({ aud: localIssuer, scope: 'chat.read' });
    const basicAuth = `Basic ${Buffer.from(`${AGENT_ID}:${AGENT_SECRET}`).toString('base64')}`;

    const redeemed = await postWithHost(
      `${localIssuer}/oauth/token`,
      'other.example',
      { 'content-type': 'application/x-www-form-urlencoded', authorization: basicAuth },
      new URLSearchParams({ grant_type: JWT_BEARER_GRANT_TYPE, assertion }).toString(),
    );
    expect(redeemed.status).toBe(200);
    const payload = JSON.parse(
      Buffer.from(String(redeemed.body['access_token']).split('.')[1], 'base64url').toString(),
    ) as Record<string, unknown>;
    expect(payload).toMatchObject({ iss: localIssuer, aud: localIssuer });
  });

  it("serves a grant's token on another Host, and a signed-in token on its own Host only", async () => {
    const localIssuer = pinnedByIssuer.info.baseUrl;
    const assertion = await signIdJag({ aud: localIssuer, scope: 'chat.read' });
    const basicAuth = `Basic ${Buffer.from(`${AGENT_ID}:${AGENT_SECRET}`).toString('base64')}`;
    const redeemed = await postWithHost(
      `${localIssuer}/oauth/token`,
      'other.example',
      { 'content-type': 'application/x-www-form-urlencoded', authorization: basicAuth },
      new URLSearchParams({ grant_type: JWT_BEARER_GRANT_TYPE, assertion }).toString(),
    );
    const grantToken = String(redeemed.body['access_token']);
    const signedIn = await signInToken(localIssuer, 'dana');
    const ownHost = new URL(localIssuer).host;

    expect(await initializeStatus(localIssuer, 'other.example', grantToken)).toBe(200);
    expect(await initializeStatus(localIssuer, ownHost, signedIn)).toBe(200);
    expect(await initializeStatus(localIssuer, 'other.example', signedIn)).toBe(401);
  });

  it('keeps the pinned audience when the request names its Host with an explicit default port', async () => {
    const localIssuer = pinnedByIssuer.info.baseUrl;
    const assertion = await signIdJag({ aud: localIssuer, scope: 'chat.read' });
    const basicAuth = `Basic ${Buffer.from(`${AGENT_ID}:${AGENT_SECRET}`).toString('base64')}`;

    const redeemed = await postWithHost(
      `${localIssuer}/oauth/token`,
      'other.example:80',
      { 'content-type': 'application/x-www-form-urlencoded', authorization: basicAuth },
      new URLSearchParams({ grant_type: JWT_BEARER_GRANT_TYPE, assertion }).toString(),
    );
    expect(redeemed.status).toBe(200);
    const payload = JSON.parse(
      Buffer.from(String(redeemed.body['access_token']).split('.')[1], 'base64url').toString(),
    ) as Record<string, unknown>;
    expect(payload['aud']).toBe(localIssuer);
  });
});

describe('ID-JAG on a server with only allowed hosts', () => {
  let hostsOnly: TestServer;

  beforeAll(async () => {
    hostsOnly = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-agent-auth',
      startupTimeout: 60000,
      env: {
        IDP_JWKS: idpJwks,
        AGENT_SECRET,
        HOST_CHECK: 'off',
        ISSUER_PIN: 'off',
        FRONTMCP_ALLOWED_HOSTS: 'listed.example,[0:0:0:0:0:0:0:1]',
      },
      debug: process.env['DEBUG'] === '1',
    });
  }, 90000);

  afterAll(async () => {
    if (hostsOnly) await hostsOnly.stop();
  });

  it('advertises the ID-JAG profile on a listed Host only', async () => {
    const discovery = `${hostsOnly.info.baseUrl}/.well-known/oauth-authorization-server`;

    const listed = await getWithHost(discovery, 'listed.example');
    const unlisted = await getWithHost(discovery, 'other.example');

    expect(listed.status).toBe(200);
    expect(listed.body['grant_types_supported']).toContain(JWT_BEARER_GRANT_TYPE);
    expect(listed.body['authorization_grant_profiles_supported']).toEqual([ID_JAG_GRANT_PROFILE]);
    expect(unlisted.status).toBe(200);
    expect(unlisted.body['grant_types_supported']).not.toContain(JWT_BEARER_GRANT_TYPE);
    expect(unlisted.body).not.toHaveProperty('authorization_grant_profiles_supported');
  });

  it('advertises the ID-JAG profile on a Host an IPv6 address is listed as, spelled out in full', async () => {
    const discovery = `${hostsOnly.info.baseUrl}/.well-known/oauth-authorization-server`;

    const listed = await getWithHost(discovery, '[0:0:0:0:0:0:0:1]');

    expect(listed.status).toBe(200);
    expect(listed.body['authorization_grant_profiles_supported']).toEqual([ID_JAG_GRANT_PROFILE]);
  });
});

describe('ID-JAG on a server whose issuer FRONTMCP_PUBLIC_URL pins', () => {
  const PUBLIC_URL = 'https://mcp.example.com';
  let pinned: TestServer;

  beforeAll(async () => {
    pinned = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-agent-auth',
      startupTimeout: 60000,
      env: {
        IDP_JWKS: idpJwks,
        AGENT_SECRET,
        FRONTMCP_PUBLIC_URL: PUBLIC_URL,
        HOST_CHECK: 'off',
      },
      debug: process.env['DEBUG'] === '1',
    });
  }, 90000);

  afterAll(async () => {
    if (pinned) await pinned.stop();
  });

  it('refuses an ID-JAG for another server sent with its Host, and a token sent to /mcp with that Host', async () => {
    const assertion = await signIdJag({ aud: 'https://other.example', scope: 'chat.read' });
    const basicAuth = `Basic ${Buffer.from(`${AGENT_ID}:${AGENT_SECRET}`).toString('base64')}`;

    const redeemed = await postWithHost(
      `${pinned.info.baseUrl}/oauth/token`,
      'other.example',
      { 'content-type': 'application/x-www-form-urlencoded', authorization: basicAuth },
      new URLSearchParams({ grant_type: JWT_BEARER_GRANT_TYPE, assertion }).toString(),
    );
    expect(redeemed.status).toBe(400);
    expect(redeemed.body['error']).toBe('invalid_grant');

    const called = await postWithHost(
      `${pinned.info.baseUrl}/`,
      'other.example',
      {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${assertion}`,
      },
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'id-jag-e2e', version: '1' } },
      }),
    );
    expect(called.status).toBe(401);
  });

  it('redeems an ID-JAG naming the pinned issuer, for a token whose aud is the pinned resource', async () => {
    const assertion = await signIdJag({ aud: PUBLIC_URL, scope: 'chat.read' });
    const basicAuth = `Basic ${Buffer.from(`${AGENT_ID}:${AGENT_SECRET}`).toString('base64')}`;

    const redeemed = await postWithHost(
      `${pinned.info.baseUrl}/oauth/token`,
      'other.example',
      { 'content-type': 'application/x-www-form-urlencoded', authorization: basicAuth },
      new URLSearchParams({ grant_type: JWT_BEARER_GRANT_TYPE, assertion }).toString(),
    );
    expect(redeemed.status).toBe(200);
    const payload = JSON.parse(
      Buffer.from(String(redeemed.body['access_token']).split('.')[1], 'base64url').toString(),
    ) as Record<string, unknown>;
    expect(payload).toMatchObject({ iss: PUBLIC_URL, aud: PUBLIC_URL });
  });
});
