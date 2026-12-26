/**
 * The assistants people connect with ID-JAGs, shaped like ChatGPT and Claude: clients known by the URL of their
 * document, which sign their client assertions with keys of their own, and providers found through their metadata.
 * Every document is answered by this file, and nothing else is reachable.
 */
import 'reflect-metadata';

import * as dns from 'node:dns';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { CLIENT_ASSERTION_TYPE_JWT_BEARER, JWT_BEARER_GRANT_TYPE } from '@frontmcp/auth';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  authorizePath,
  callToolWithToken,
  decodeJwtPayload,
  disposeServers,
  httpGet,
  postForm,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';

const documents = new Map<string, unknown>();
const requested: string[] = [];

jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  pinnedFetch: () => async (input: string | URL) => {
    const url = String(input);
    requested.push(url);
    return documents.has(url) ? Response.json(documents.get(url)) : new Response('not found', { status: 404 });
  },
}));

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    const { sub, tenantId } = this.auth.user;
    return { sub, tenant: tenantId ?? null };
  }
}

@App({ id: 'crm', name: 'CRM', tools: [WhoAmITool] })
class CrmApp {}

const HOST = 'mcp.crm.example';
const ISSUER = `http://${HOST}`;
const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';

interface Signer {
  alg: 'RS256' | 'ES256';
  key: CryptoKey;
  jwk: JWK;
}

async function signerWith(alg: Signer['alg'], kid: string): Promise<Signer> {
  const pair = await generateKeyPair(alg);
  return { alg, key: pair.privateKey, jwk: { ...(await exportJWK(pair.publicKey)), kid, alg, use: 'sig' } };
}

/** An assistant: its client document, the keys it authenticates with, and the keys its ID-JAGs are signed with. */
interface Assistant {
  clientId: string;
  clientKeys: Signer;
  providerKeys: Signer;
}

const CHAT_PLATFORM = 'https://auth.chat-platform.example';
/** ChatGPT's shape: an issuer per workspace, one key set for all of them. */
const workspace = (id: string) => `${CHAT_PLATFORM}/issuers/${id}`;
/** Claude's shape: an issuer per organization. */
const ORGANIZATION = 'https://assistant.example/organizations/org-1';

let chat: Assistant;
let assistant: Assistant;
const servers: TestFetchServer[] = [];

beforeAll(async () => {
  chat = {
    clientId: 'https://chat-platform.example/oauth/managed/client.json',
    clientKeys: await signerWith('RS256', 'chat-client'),
    providerKeys: await signerWith('RS256', 'chat-provider'),
  };
  assistant = {
    clientId: 'https://assistant.example/oauth/client-metadata',
    clientKeys: await signerWith('ES256', 'assistant-client'),
    providerKeys: await signerWith('ES256', 'assistant-provider'),
  };
});

beforeEach(() => {
  jest.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '203.0.113.7', family: 4 }] as never);
  requested.length = 0;
  documents.clear();
  const publish = (url: string, document: unknown) => documents.set(url, document);

  for (const id of ['ws_acme', 'ws_globex']) {
    publish(`${workspace(id)}/.well-known/openid-configuration`, {
      issuer: workspace(id),
      jwks_uri: `${CHAT_PLATFORM}/.well-known/jwks.json`,
    });
  }
  publish(`${CHAT_PLATFORM}/.well-known/jwks.json`, { keys: [chat.providerKeys.jwk] });
  // A client only for ID-JAGs: it never opens a sign-in page
  publish(chat.clientId, {
    client_id: chat.clientId,
    client_name: 'Chat platform',
    redirect_uris: ['https://chat-platform.example/callback'],
    grant_types: [TOKEN_EXCHANGE, JWT_BEARER_GRANT_TYPE],
    response_types: [],
    token_endpoint_auth_method: 'private_key_jwt',
    token_endpoint_auth_signing_alg: 'RS256',
    jwks_uri: 'https://chat-platform.example/oauth/managed/jwks.json',
  });
  publish('https://chat-platform.example/oauth/managed/jwks.json', { keys: [chat.clientKeys.jwk] });

  publish(`${ORGANIZATION}/.well-known/openid-configuration`, {
    issuer: ORGANIZATION,
    jwks_uri: 'https://assistant.example/provider/jwks',
  });
  publish('https://assistant.example/provider/jwks', { keys: [assistant.providerKeys.jwk] });
  publish(assistant.clientId, {
    client_id: assistant.clientId,
    client_name: 'Assistant',
    redirect_uris: ['https://assistant.example/callback'],
    grant_types: ['authorization_code', 'refresh_token', JWT_BEARER_GRANT_TYPE],
    response_types: ['code'],
    token_endpoint_auth_method: 'private_key_jwt',
    token_endpoint_auth_signing_alg: 'ES256',
    jwks_uri: 'https://assistant.example/client/jwks',
  });
  publish('https://assistant.example/client/jwks', { keys: [assistant.clientKeys.jwk] });
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  await disposeServers(servers);
});

/** ChatGPT and Claude of the customer Acme, and ChatGPT of the customer Globex. */
const ENTRIES = {
  acmeChat: {
    profile: 'id-jag',
    id: 'acme-chat',
    issuer: workspace('ws_acme'),
    discovery: true,
    subjectPrefix: 'acme-chat:',
    tenant: 'acme',
    organization: 'acme',
  },
  acmeAssistant: {
    profile: 'id-jag',
    id: 'acme-assistant',
    issuer: ORGANIZATION,
    discovery: true,
    subjectPrefix: 'acme-assistant:',
    tenant: 'acme',
    organization: 'acme',
  },
  globexChat: {
    profile: 'id-jag',
    id: 'globex-chat',
    issuer: workspace('ws_globex'),
    discovery: true,
    subjectPrefix: 'globex-chat:',
    tenant: 'globex',
    organization: 'globex',
  },
};

async function crmServer(entry: Record<string, unknown> = {}): Promise<TestFetchServer> {
  const issuers = Object.values(ENTRIES).map((configured) => ({ ...configured, ...entry }));
  const auth = {
    mode: 'local',
    local: { issuer: ISSUER },
    allowedScopes: ['crm.read'],
    tenant: 'tenant',
    assertionGrants: { issuers },
  } as NonNullable<FrontMcpConfigInput['auth']>;
  const server = await createTestFetchServer({ info: { name: 'crm', version: '1.0.0' }, apps: [CrmApp], auth });
  servers.push(server);
  return server;
}

const sign = (signer: Signer, typ: string | undefined, claims: Record<string, unknown>) =>
  new SignJWT({ jti: `jti-${Math.random()}`, ...claims })
    .setProtectedHeader({ alg: signer.alg, kid: signer.jwk.kid, ...(typ && { typ }) })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(signer.key);

/** What an assistant sends: an opaque subject, one audience as text, and the server's own address as `resource`. */
const idJag = (from: Assistant, iss: string, claims: Record<string, unknown> = {}, signer = from.providerKeys) =>
  sign(signer, 'oauth-id-jag+jwt', {
    iss,
    sub: 'user_8f2k1',
    aud: ISSUER,
    client_id: from.clientId,
    resource: `${ISSUER}/`,
    scope: 'crm.read',
    ...claims,
  });

const clientAssertion = (from: Assistant) =>
  sign(from.clientKeys, undefined, { iss: from.clientId, sub: from.clientId, aud: ISSUER });

async function redeem(server: TestFetchServer, from: Assistant, assertion: string, form: Record<string, string> = {}) {
  const response = await postForm(
    server.handler,
    '/oauth/token',
    {
      grant_type: JWT_BEARER_GRANT_TYPE,
      assertion,
      client_id: from.clientId,
      client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER,
      client_assertion: await clientAssertion(from),
      ...form,
    },
    HOST,
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const whoami = async (server: TestFetchServer, issued: { body: Record<string, unknown> }) =>
  (await callToolWithToken(server.handler, 'whoami', issued.body['access_token'] as string, HOST)).result;

describe('assistants that redeem ID-JAGs', () => {
  it('serves a client like ChatGPT, whose document has no authorization code grant', async () => {
    const server = await crmServer();
    const claims = { email: 'dana@acme.example', email_verified: true, aud_tenant: 'acme' };

    const issued = await redeem(server, chat, await idJag(chat, workspace('ws_acme'), claims), {
      resource: `${ISSUER}/`,
    });

    expect(issued).toMatchObject({ status: 200, body: { token_type: 'Bearer', scope: 'crm.read' } });
    const token = decodeJwtPayload(issued.body['access_token'] as string);
    expect(token).toMatchObject({ client_id: chat.clientId, tenant: 'acme', email: 'dana@acme.example' });
    expect(token).not.toHaveProperty('email_verified');
    expect(await whoami(server, issued)).toEqual({ sub: 'acme-chat:user_8f2k1', tenant: 'acme' });
  });

  it('serves a client like Claude, whose audience is a list of one and whose email says nothing more', async () => {
    const server = await crmServer();
    const claims = { aud: [ISSUER], email: 'dana@acme.example' };

    const issued = await redeem(server, assistant, await idJag(assistant, ORGANIZATION, claims));

    expect(issued.status).toBe(200);
    expect(decodeJwtPayload(issued.body['access_token'] as string)).toMatchObject({
      email: 'dana@acme.example',
      email_verified: false,
    });
    expect(await whoami(server, issued)).toEqual({ sub: 'acme-assistant:user_8f2k1', tenant: 'acme' });
  });

  it('keeps two workspaces apart whose ID-JAGs one key set signs', async () => {
    const server = await crmServer();

    const acme = await redeem(server, chat, await idJag(chat, workspace('ws_acme'), { jti: 'same' }));
    const globex = await redeem(server, chat, await idJag(chat, workspace('ws_globex'), { jti: 'same' }));

    expect(await whoami(server, acme)).toEqual({ sub: 'acme-chat:user_8f2k1', tenant: 'acme' });
    expect(await whoami(server, globex)).toEqual({ sub: 'globex-chat:user_8f2k1', tenant: 'globex' });
    const crossing = await redeem(server, chat, await idJag(chat, workspace('ws_globex'), { aud_tenant: 'acme' }));
    expect(crossing).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    const unknown = await redeem(server, chat, await idJag(chat, workspace('ws_other')));
    expect(unknown).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });

  it("fetches a client's document only for an ID-JAG that one of the providers signed for it", async () => {
    const server = await crmServer();
    const stranger: Assistant = { ...chat, clientId: 'https://stranger.example/client.json' };

    const forged = await idJag(
      stranger,
      workspace('ws_acme'),
      {},
      { ...assistant.clientKeys, jwk: chat.providerKeys.jwk },
    );
    const ofAnother = await idJag(chat, workspace('ws_acme'));
    const answers = [
      await redeem(server, stranger, forged),
      await redeem(server, stranger, await idJag(stranger, 'https://stranger.example')),
      await redeem(server, stranger, ofAnother),
    ];

    expect(answers.map(({ body }) => body['error'])).toEqual(['invalid_grant', 'invalid_grant', 'invalid_grant']);
    expect(requested.filter((url) => url.startsWith('https://stranger.example'))).toEqual([]);
    expect((await redeem(server, chat, ofAnother)).status).toBe(200);
    expect(requested).toContain(chat.clientId);
  });

  it('answers a client alike for every ID-JAG that no provider signed, whatever is wrong with it', async () => {
    const server = await crmServer();
    const issuer = workspace('ws_acme');
    const withoutEntry = await redeem(server, chat, await idJag(chat, workspace('ws_other')));

    const byAnotherKey = { ...chat.clientKeys, jwk: chat.providerKeys.jwk };
    const byAnotherAlgorithm = { ...assistant.clientKeys, jwk: chat.providerKeys.jwk };
    for (const signer of [byAnotherKey, byAnotherAlgorithm]) {
      expect(await redeem(server, chat, await idJag(chat, issuer, {}, signer))).toEqual(withoutEntry);
    }
    const [header, payload] = (await idJag(chat, issuer)).split('.');
    expect(await redeem(server, chat, `${header}.${payload}.!!!`)).toEqual(withoutEntry);
    expect(withoutEntry).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });

  it('refuses a client that signs its client assertion with another key, or brings none', async () => {
    const server = await crmServer();
    const withOtherKey = { client_assertion: await clientAssertion({ ...chat, clientKeys: chat.providerKeys }) };

    const refused = await redeem(server, chat, await idJag(chat, workspace('ws_acme')), withOtherKey);
    expect(refused).toMatchObject({ status: 401, body: { error: 'invalid_client' } });
    const form = {
      grant_type: JWT_BEARER_GRANT_TYPE,
      assertion: await idJag(chat, workspace('ws_acme')),
      client_id: chat.clientId,
    };
    expect((await postForm(server.handler, '/oauth/token', form, HOST)).status).toBe(401);
  });

  it('refuses a public client by its document, and serves it where the entry accepts public clients', async () => {
    const publicClient = {
      client_id: chat.clientId,
      client_name: 'Chat platform',
      grant_types: [JWT_BEARER_GRANT_TYPE],
      response_types: [],
      token_endpoint_auth_method: 'none',
    };
    documents.set(chat.clientId, publicClient);

    const strict = await redeem(await crmServer(), chat, await idJag(chat, workspace('ws_acme')));
    expect(strict).toMatchObject({ status: 401, body: { error: 'invalid_client' } });
    const open = await crmServer({ allowPublicClients: true });
    expect((await redeem(open, chat, await idJag(chat, workspace('ws_acme')))).status).toBe(200);
  });

  it('keeps a client without the authorization code grant away from the sign-in page and from refresh', async () => {
    const server = await crmServer();
    const redirect_uri = 'https://chat-platform.example/callback';

    const page = await httpGet(server.handler, authorizePath({ client_id: chat.clientId, redirect_uri }), HOST);
    expect(page.status).toBe(400);
    expect(await page.text()).not.toContain('pending_auth_id');

    const refresh = await redeem(server, chat, '', { grant_type: 'refresh_token', refresh_token: 'x', assertion: '' });
    expect(refresh.status).toBeGreaterThanOrEqual(400);
    expect(refresh.body).not.toHaveProperty('access_token');
  });
});
