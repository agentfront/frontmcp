/**
 * Enterprise-Managed Authorization (SEP-990): the client exchanges its ID token for an ID-JAG at the enterprise
 * identity provider, redeems the ID-JAG at FrontMCP's token endpoint, and calls the server as the asserted user.
 */
import { createServer, type Server as HttpServer } from 'node:http';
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

const SERVER_ENTRY = 'apps/e2e/demo-e2e-agent-auth/src/main.ts';
const IDP_ISSUER = 'https://idp.agent-auth.example.test';
const AGENT_ID = 'enterprise-agent';
const AGENT_SECRET = 'agent-auth-e2e-value';

let idpKey: CryptoKey;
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
  await startElsewhere();
  await startIdentityProvider();
  server = await TestServer.start({
    command: `npx tsx ${SERVER_ENTRY}`,
    project: 'demo-e2e-agent-auth',
    startupTimeout: 60000,
    env: { IDP_JWKS: JSON.stringify({ keys: [await exportJWK(pair.publicKey)] }), AGENT_SECRET },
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
