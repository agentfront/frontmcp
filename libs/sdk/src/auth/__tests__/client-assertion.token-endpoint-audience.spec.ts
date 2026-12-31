/**
 * Clients that name the token endpoint instead of the issuer in their client assertions, as ChatGPT does: they are
 * served because `auth.clientAssertions.tokenEndpointAudienceClients` lists them by default, for every grant.
 */
import 'reflect-metadata';

import * as dns from 'node:dns';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { CLIENT_ASSERTION_TYPE_JWT_BEARER, JWT_BEARER_GRANT_TYPE } from '@frontmcp/auth';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  authorizePath,
  CookieJar,
  disposeServers,
  httpGet,
  inputValue,
  PKCE_VERIFIER,
  postForm,
  redirectParams,
} from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, TOKEN_ENDPOINT_AUDIENCE_CLIENTS, type FrontMcpConfigInput } from '../../common';
import type { LocalPrimaryAuth } from '../instances/instance.local-primary-auth';

const documents = new Map<string, unknown>();

jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  pinnedFetch: () => async (input: string | URL) => {
    const document = documents.get(String(input));
    return document ? Response.json(document) : new Response('not found', { status: 404 });
  },
}));

@App({ id: 'desk', name: 'Desk' })
class DeskApp {}

const HOST = 'desk.example.com';
const ISSUER = `http://${HOST}`;
const TOKEN_ENDPOINT = `${ISSUER}/oauth/token`;
const REDIRECT_URI = 'https://chatgpt.com/connector/oauth/cb_81';
const CHATGPT = 'https://chatgpt.com/oauth/client.json';
const CLAUDE = 'https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client';
const OTHER_CLIENT = 'https://client.example.com/oauth/client.json';
const REGISTERED = 'https://chatgpt.com/oauth/registered/client.json';
const PROVIDER = 'https://idp.example.com';

const servers: TestFetchServer[] = [];
let key: CryptoKey;
let jwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  key = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
});

beforeEach(() => {
  jest.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '203.0.113.7', family: 4 }] as never);
  for (const clientId of [CHATGPT, CLAUDE, OTHER_CLIENT]) {
    documents.set(clientId, {
      client_id: clientId,
      client_name: 'Assistant',
      redirect_uris: [REDIRECT_URI],
      grant_types: ['authorization_code', 'refresh_token', JWT_BEARER_GRANT_TYPE],
      response_types: ['code'],
      token_endpoint_auth_method: 'private_key_jwt',
      jwks_uri: 'https://keys.example.com/jwks.json',
    });
  }
  documents.set('https://keys.example.com/jwks.json', { keys: [jwk] });
});

afterEach(() => jest.restoreAllMocks());
afterAll(() => disposeServers(servers));

async function serve(tokenEndpointAudienceClients?: string[]) {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    auth: {
      mode: 'local',
      local: { issuer: ISSUER },
      clientCredentials: true,
      allowedScopes: ['crm.read'],
      assertionGrants: { issuers: [{ profile: 'id-jag', id: 'idp', issuer: PROVIDER, jwks: { keys: [jwk] } }] },
      dcr: {
        clients: [
          {
            clientId: REGISTERED,
            tokenEndpointAuthMethod: 'private_key_jwt',
            jwks: { keys: [jwk] },
            grantTypes: ['client_credentials'],
          },
        ],
      },
      cimd: { enabled: true },
      ...(tokenEndpointAudienceClients && { clientAssertions: { tokenEndpointAudienceClients } }),
    },
  } as unknown as FrontMcpConfigInput);
  servers.push(server);
  return server;
}

const sign = (typ: string, claims: Record<string, unknown>) =>
  new SignJWT({ jti: crypto.randomUUID(), ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1', typ })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);

async function token(server: TestFetchServer, clientId: string, form: Record<string, string>, aud: string | string[]) {
  const response = await postForm(
    server.handler,
    '/oauth/token',
    {
      client_id: clientId,
      client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER,
      client_assertion: await sign('JWT', { iss: clientId, sub: clientId, aud }),
      ...form,
    },
    HOST,
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function codeExchange(server: TestFetchServer, clientId: string): Promise<Record<string, string>> {
  const browser = new CookieJar();
  const path = authorizePath({ client_id: clientId, redirect_uri: REDIRECT_URI, state: 'st' });
  const page = await httpGet(server.handler, path, HOST, {}, browser);
  const form = { pending_auth_id: inputValue(await page.text(), 'pending_auth_id') ?? '', email: 'dana@example.com' };
  const callback = await postForm(server.handler, '/oauth/callback', form, HOST, { origin: ISSUER }, browser);
  const code = redirectParams(callback).get('code') ?? '';
  return { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, code_verifier: PKCE_VERIFIER };
}

async function idJagGrant(clientId: string): Promise<Record<string, string>> {
  const claims = { iss: PROVIDER, sub: 'dana', aud: ISSUER, client_id: clientId, scope: 'crm.read' };
  return { grant_type: JWT_BEARER_GRANT_TYPE, assertion: await sign('oauth-id-jag+jwt', claims) };
}

describe('An assertion for the token endpoint', () => {
  it.each([CHATGPT, CLAUDE])('authenticates %s for a code, a refresh and an ID-JAG', async (clientId) => {
    const server = await serve();

    const issued = await token(server, clientId, await codeExchange(server, clientId), TOKEN_ENDPOINT);
    const refresh = { grant_type: 'refresh_token', refresh_token: String(issued.body['refresh_token']) };
    const refreshed = await token(server, clientId, refresh, TOKEN_ENDPOINT);
    const redeemed = await token(server, clientId, await idJagGrant(clientId), [TOKEN_ENDPOINT]);

    expect([issued.status, refreshed.status, redeemed.status]).toEqual([200, 200, 200]);
  });

  it('is not needed: the same client may name the issuer', async () => {
    const server = await serve();

    expect((await token(server, CHATGPT, await idJagGrant(CHATGPT), ISSUER)).status).toBe(200);
  });

  it('is refused for a client that the list does not have, until the host adds it', async () => {
    const server = await serve();
    const withClient = await serve([...TOKEN_ENDPOINT_AUDIENCE_CLIENTS, OTHER_CLIENT]);

    const refused = await token(server, OTHER_CLIENT, await idJagGrant(OTHER_CLIENT), TOKEN_ENDPOINT);
    const admitted = await token(withClient, OTHER_CLIENT, await idJagGrant(OTHER_CLIENT), TOKEN_ENDPOINT);

    expect([refused.status, refused.body['error'], admitted.status]).toEqual([401, 'invalid_client', 200]);
  });

  it('is refused for every client with an empty list', async () => {
    const server = await serve([]);

    const refused = await token(server, CHATGPT, await idJagGrant(CHATGPT), TOKEN_ENDPOINT);

    expect([refused.status, refused.body['error']]).toEqual([401, 'invalid_client']);
  });

  it('is refused for a client of dcr.clients unless the list has its own id', async () => {
    const grant = { grant_type: 'client_credentials' };

    const byDefault = await token(await serve(), REGISTERED, grant, TOKEN_ENDPOINT);
    const listed = await token(await serve([REGISTERED]), REGISTERED, grant, TOKEN_ENDPOINT);

    expect([byDefault.status, listed.status]).toEqual([401, 200]);
  });

  it('is logged once for each client that uses it, and by name of the option when it is refused', async () => {
    const server = await serve();
    const { logger } = server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth;
    const info = jest.spyOn(logger, 'info');
    const warn = jest.spyOn(logger, 'warn');

    for (let i = 0; i < 2; i++) await token(server, CHATGPT, await idJagGrant(CHATGPT), TOKEN_ENDPOINT);
    await token(server, CLAUDE, await idJagGrant(CLAUDE), ISSUER);
    await token(server, OTHER_CLIENT, await idJagGrant(OTHER_CLIENT), TOKEN_ENDPOINT);

    const notes = info.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('RFC 10070'));
    expect(notes).toEqual([expect.stringMatching(/^Client https:\/\/chatgpt\.com\/oauth\/client\.json signs /)]);
    expect(warn.mock.calls.map(([line]) => String(line))).toContainEqual(
      expect.stringMatching(/token_endpoint_audience.*auth\.clientAssertions\.tokenEndpointAudienceClients/),
    );
  });
});
