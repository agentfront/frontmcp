/**
 * Assistants of two customers over HTTP, shaped like ChatGPT and Claude: each is a client known by the URL of its
 * document and authenticates with a key named there, its issuer publishes its keys through metadata, and all workspaces
 * of the chat platform share one key set. The server is configured with the issuers, and with the chat platform as a
 * client whose assertions name the token endpoint.
 */
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { CLIENT_ASSERTION_TYPE_JWT_BEARER, JWT_BEARER_GRANT_TYPE } from '@frontmcp/auth';
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';
import { randomUUID } from '@frontmcp/utils';

interface Signer {
  alg: string;
  key: CryptoKey;
  jwk: JWK;
}

interface Assistant {
  /** Where its documents are, below the base URL. */
  path: string;
  /** Signs its ID-JAGs, and its client assertions. */
  provider: Signer;
  client: Signer;
}

let published: HttpServer;
let base: string;
let server: TestServer;
let audience: string;
let tokenEndpoint: string;
let chat: Assistant;
let assistant: Assistant;
const requested: string[] = [];

async function signer(alg: string, kid: string): Promise<Signer> {
  const pair = await generateKeyPair(alg);
  return { alg, key: pair.privateKey, jwk: { ...(await exportJWK(pair.publicKey)), kid, alg, use: 'sig' } };
}

const clientIdOf = ({ path }: Assistant) => `${base}/${path}/client.json`;
const issuerOf = ({ path }: Assistant, name: string) => `${base}/${path}/issuers/${name}`;

/** What `url` answers: metadata of an issuer, key sets, and client documents. */
function documentAt(url: string): unknown {
  for (const from of [chat, assistant]) {
    const issuer = new RegExp(`^/${from.path}/issuers/([a-z_]+)/\\.well-known/openid-configuration$`).exec(url);
    if (issuer) return { issuer: issuerOf(from, issuer[1]), jwks_uri: `${base}/${from.path}/provider-keys.json` };
    if (url === `/${from.path}/provider-keys.json`) return { keys: [from.provider.jwk] };
    if (url === `/${from.path}/client-keys.json`) return { keys: [from.client.jwk] };
    if (url === `/${from.path}/client.json`) {
      return {
        client_id: clientIdOf(from),
        client_name: from.path,
        redirect_uris: ['http://127.0.0.1:5555/callback'],
        // The chat platform's client redeems ID-JAGs only
        ...(from === chat
          ? { grant_types: [JWT_BEARER_GRANT_TYPE], response_types: [] }
          : { grant_types: ['authorization_code', JWT_BEARER_GRANT_TYPE], response_types: ['code'] }),
        token_endpoint_auth_method: 'private_key_jwt',
        jwks_uri: `${base}/${from.path}/client-keys.json`,
      };
    }
  }
  return undefined;
}

const sign = (by: Signer, typ: string, claims: Record<string, unknown>) =>
  new SignJWT({ jti: randomUUID(), ...claims })
    .setProtectedHeader({ alg: by.alg, kid: by.jwk.kid, typ })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(by.key);

const idJag = (from: Assistant, issuer: string, claims: Record<string, unknown> = {}) =>
  sign(from.provider, 'oauth-id-jag+jwt', {
    iss: issuerOf(from, issuer),
    sub: 'user_8f2k1',
    aud: audience,
    client_id: clientIdOf(from),
    resource: audience,
    scope: 'chat.read',
    ...claims,
  });

/** The chat platform signs its client assertions for the token endpoint, the other assistant for the issuer. */
const ownAudienceOf = (from: Assistant) => (from === chat ? tokenEndpoint : audience);

async function redeem(
  from: Assistant,
  assertion: string,
  form: Record<string, string> = {},
  aud = ownAudienceOf(from),
) {
  const clientId = clientIdOf(from);
  const response = await fetch(tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: JWT_BEARER_GRANT_TYPE,
      assertion,
      client_id: clientId,
      client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER,
      client_assertion: await sign(from.client, 'JWT', { iss: clientId, sub: clientId, aud }),
      resource: audience,
      ...form,
    }).toString(),
  });
  return { status: response.status, body: (await response.json()) as Record<string, string> };
}

async function whoami(token: string) {
  const client = await McpTestClient.create({
    baseUrl: server.info.baseUrl,
    transport: 'streamable-http',
    auth: { token },
  }).buildAndConnect();
  try {
    const result = await client.tools.call('whoami', {});
    expect(result).toBeSuccessful();
    return result.json<{ sub: string; tenant: string | null; scopes: string[] }>();
  } finally {
    await client.disconnect();
  }
}

beforeAll(async () => {
  chat = { path: 'chat', provider: await signer('RS256', 'chat-1'), client: await signer('RS256', 'chat-client') };
  assistant = {
    path: 'assistant',
    provider: await signer('ES256', 'assistant-1'),
    client: await signer('ES256', 'assistant-client'),
  };
  published = createServer((request, response) => {
    const url = request.url ?? '';
    requested.push(url);
    const document = documentAt(url);
    response
      .writeHead(document === undefined ? 404 : 200, { 'content-type': 'application/json' })
      .end(JSON.stringify(document ?? { error: 'not_found' }));
  });
  await new Promise<void>((resolve) => published.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(published.address() as AddressInfo).port}`;
  server = await TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-agent-auth/src/main.ts',
    project: 'demo-e2e-agent-auth',
    startupTimeout: 60000,
    env: { ASSISTANTS: base },
    debug: process.env['DEBUG'] === '1',
  });
  const metadata = (await (
    await fetch(`${server.info.baseUrl}/.well-known/oauth-authorization-server`)
  ).json()) as Record<string, unknown>;
  audience = String(metadata['issuer']);
  tokenEndpoint = String(metadata['token_endpoint']);
  expect(metadata).toMatchObject({ client_id_metadata_document_supported: true });
  expect(metadata['token_endpoint_auth_methods_supported']).toContain('private_key_jwt');
  expect(metadata['grant_types_supported']).toContain(JWT_BEARER_GRANT_TYPE);
}, 90000);

afterAll(async () => {
  if (server) await server.stop();
  await new Promise((resolve) => published?.close(resolve));
});

describe('assistants that redeem ID-JAGs', () => {
  it('serves people of one customer through two assistants, in the same tenant', async () => {
    const verified = { email: 'dana@acme.example', email_verified: true, aud_tenant: 'acme' };
    const fromChat = await redeem(chat, await idJag(chat, 'ws_acme', verified));
    const fromAssistant = await redeem(assistant, await idJag(assistant, 'org_acme', { aud: [audience] }));

    expect(fromChat).toMatchObject({ status: 200, body: { token_type: 'Bearer', scope: 'chat.read' } });
    expect(fromAssistant.status).toBe(200);
    expect(await whoami(fromChat.body['access_token'])).toMatchObject({
      sub: 'acme-chat:user_8f2k1',
      tenant: 'acme',
      scopes: ['chat.read'],
    });
    expect(await whoami(fromAssistant.body['access_token'])).toMatchObject({
      sub: 'acme-assistant:user_8f2k1',
      tenant: 'acme',
    });
  });

  it('keeps a workspace of another customer in its own tenant, though the same keys sign for it', async () => {
    const issued = await redeem(chat, await idJag(chat, 'ws_globex'));

    expect(await whoami(issued.body['access_token'])).toMatchObject({
      sub: 'globex-chat:user_8f2k1',
      tenant: 'globex',
    });
    const claiming = await redeem(chat, await idJag(chat, 'ws_globex', { aud_tenant: 'acme' }));
    expect(claiming).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    const unknown = await redeem(chat, await idJag(chat, 'ws_other'));
    expect(unknown).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });

  it('takes each ID-JAG once, and only from the client that it names', async () => {
    const assertion = await idJag(chat, 'ws_acme');

    expect((await redeem(assistant, assertion)).body['error']).toBe('invalid_grant');
    expect((await redeem(chat, assertion)).status).toBe(200);
    expect((await redeem(chat, assertion)).body['error']).toBe('invalid_grant');
  });

  it('lets only the client the server lists name the token endpoint in its client assertion', async () => {
    const unlisted = await redeem(assistant, await idJag(assistant, 'org_acme'), {}, tokenEndpoint);

    expect(unlisted).toMatchObject({ status: 401, body: { error: 'invalid_client' } });
    expect((await redeem(chat, await idJag(chat, 'ws_acme'), {}, audience)).status).toBe(200);
  });

  it('asks for no document of a client that no provider vouched for', async () => {
    const before = requested.length;
    const stranger = await fetch(tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: JWT_BEARER_GRANT_TYPE,
        assertion: await idJag(chat, 'ws_acme'),
        client_id: `${base}/stranger/client.json`,
        client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER,
        client_assertion: 'not.checked.yet',
      }).toString(),
    });

    expect(stranger.status).toBe(400);
    expect(requested.slice(before)).toEqual([]);
  });
});
