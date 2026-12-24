/**
 * DPoP-bound tokens (RFC 9449, SEP-1932): with `auth.dpop`, the token endpoint binds a token to the key of a request
 * that sends a proof, and the MCP endpoint and /oauth/userinfo accept a bound token only with the `DPoP` scheme and a
 * proof by that key.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { DpopKey, JWT_BEARER_GRANT_TYPE } from '@frontmcp/auth';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { decodeJwtPayload, disposeServers, httpGet, postForm } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { sub: this.auth.user.sub };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WhoAmITool] })
class DeskApp {}

const HOST = 'desk.example.com';
const ORIGIN = `http://${HOST}`;
const TOKEN_ENDPOINT = `${ORIGIN}/oauth/token`;
const AGENT = { id: 'reporting-agent', secret: 'reporting-agent-test-value' };
const IDP = 'https://acme.idp.example';

const servers: TestFetchServer[] = [];
let idpKey: CryptoKey;
let idpJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  idpKey = pair.privateKey;
  idpJwk = { ...(await exportJWK(pair.publicKey)), kid: 'idp', alg: 'ES256' };
});

afterAll(async () => {
  await disposeServers(servers);
});

async function serverWith(dpop: Record<string, unknown> | null = {}) {
  const auth = {
    mode: 'local',
    clientCredentials: true,
    allowedScopes: ['reports:read'],
    ...(dpop && { dpop }),
    local: { issuer: ORIGIN },
    assertionGrants: { issuers: [{ profile: 'id-jag', issuer: IDP, jwks: { keys: [idpJwk] } }] },
    dcr: {
      clients: [
        {
          clientId: AGENT.id,
          clientSecret: AGENT.secret,
          tokenEndpointAuthMethod: 'client_secret_basic',
          grantTypes: ['client_credentials', JWT_BEARER_GRANT_TYPE],
          scope: 'reports:read',
        },
      ],
    },
  } as NonNullable<FrontMcpConfigInput['auth']>;
  const server = await createTestFetchServer({ info: { name: 'dpop', version: '1.0.0' }, apps: [DeskApp], auth });
  servers.push(server);
  return server;
}

const basic = `Basic ${Buffer.from(`${AGENT.id}:${AGENT.secret}`).toString('base64')}`;

async function machineToken(server: TestFetchServer, key?: DpopKey, form: Record<string, string> = {}) {
  const headers: Record<string, string> = { authorization: basic };
  if (key) headers['dpop'] = await key.proof('POST', TOKEN_ENDPOINT);
  const response = await postForm(
    server.handler,
    '/oauth/token',
    { grant_type: 'client_credentials', ...form },
    HOST,
    headers,
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function call(server: TestFetchServer, headers: Record<string, string>) {
  return rpc20260728(
    server.handler,
    'tools/call',
    { name: 'whoami', arguments: {} },
    { headers: { host: HOST, ...headers } },
  );
}

async function presented(token: string, key: DpopKey, url = `${ORIGIN}/`) {
  return { authorization: `DPoP ${token}`, dpop: await key.proof('POST', url, { accessToken: token }) };
}

describe('DPoP-bound tokens', () => {
  it('binds a token to the key of the proof the token request sends, and accepts it with a proof by that key', async () => {
    const server = await serverWith();
    const key = await DpopKey.generate();

    const issued = await machineToken(server, key);

    expect(issued.body['token_type']).toBe('DPoP');
    const token = issued.body['access_token'] as string;
    expect(decodeJwtPayload(token)['cnf']).toEqual({ jkt: key.thumbprint });
    const answer = await call(server, await presented(token, key));
    expect(answer.status).toBe(200);
    expect((answer.message.result as { structuredContent?: unknown }).structuredContent).toEqual({
      sub: `client:${AGENT.id}`,
    });
  });

  it('issues a bearer token to a request without a proof', async () => {
    const issued = await machineToken(await serverWith());
    expect(issued.body['token_type']).toBe('Bearer');
    expect(decodeJwtPayload(issued.body['access_token'] as string)).not.toHaveProperty('cnf');
  });

  it('refuses a token request whose proof is not for the token endpoint', async () => {
    const server = await serverWith();
    const key = await DpopKey.generate();
    const response = await postForm(server.handler, '/oauth/token', { grant_type: 'client_credentials' }, HOST, {
      authorization: basic,
      dpop: await key.proof('POST', `${ORIGIN}/elsewhere`),
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as Record<string, unknown>)['error']).toBe('invalid_dpop_proof');
  });

  describe('at the MCP endpoint', () => {
    let server: TestFetchServer;
    let key: DpopKey;
    let token: string;

    beforeAll(async () => {
      server = await serverWith();
      key = await DpopKey.generate();
      token = (await machineToken(server, key)).body['access_token'] as string;
    });

    it('refuses a bound token sent as a bearer token, with invalid_token', async () => {
      const answer = await call(server, { authorization: `Bearer ${token}` });
      expect(answer.status).toBe(401);
      expect(answer.headers.get('www-authenticate')).toContain('error="invalid_token"');
      expect(answer.headers.get('www-authenticate')).toContain('DPoP algs="ES256');
    });

    it.each([
      ['no proof', async () => ({ authorization: `DPoP ${token}` })],
      ['a proof for another URL', async () => presented(token, key, `${ORIGIN}/other`)],
      ['a proof by another key', async () => presented(token, await DpopKey.generate())],
      [
        'a proof for another token',
        async () => ({
          authorization: `DPoP ${token}`,
          dpop: await key.proof('POST', `${ORIGIN}/`, { accessToken: 'x' }),
        }),
      ],
      [
        'two proofs',
        async () => {
          const proof = await key.proof('POST', `${ORIGIN}/`, { accessToken: token });
          return { authorization: `DPoP ${token}`, dpop: `${proof}, ${proof}` };
        },
      ],
    ])('refuses %s with invalid_dpop_proof and a DPoP challenge', async (_case, headersOf) => {
      const answer = await call(server, await headersOf());
      expect(answer.status).toBe(401);
      expect(answer.headers.get('www-authenticate')).toMatch(/^DPoP error="invalid_dpop_proof".*algs="ES256/);
    });

    it('refuses a proof presented twice', async () => {
      const headers = await presented(token, key);
      expect((await call(server, headers)).status).toBe(200);
      expect((await call(server, headers)).status).toBe(401);
    });

    it('refuses a bearer token sent with the DPoP scheme', async () => {
      const bearer = (await machineToken(server)).body['access_token'] as string;
      const answer = await call(server, await presented(bearer, key));
      expect(answer.status).toBe(401);
      expect(answer.headers.get('www-authenticate')).toContain('not bound to a DPoP key');
    });
  });

  it('answers /oauth/userinfo for a bound token with a proof for that request, and names the scheme otherwise', async () => {
    const server = await serverWith();
    const key = await DpopKey.generate();
    const token = (await machineToken(server, key)).body['access_token'] as string;
    const url = `${ORIGIN}/oauth/userinfo`;
    const userinfo = (dpop?: string) =>
      httpGet(server.handler, '/oauth/userinfo', HOST, { authorization: `DPoP ${token}`, ...(dpop && { dpop }) });

    const answer = await userinfo(await key.proof('GET', url, { accessToken: token }));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ sub: `client:${AGENT.id}` });

    const unproved = await userinfo();
    expect(unproved.status).toBe(401);
    expect(await unproved.json()).toMatchObject({ error: 'invalid_dpop_proof' });
    expect(unproved.headers.get('www-authenticate')).toMatch(/^DPoP error="invalid_dpop_proof".*algs="ES256/);
    const anonymous = await httpGet(server.handler, '/oauth/userinfo', HOST);
    expect(anonymous.headers.get('www-authenticate')).toMatch(/^Bearer error="invalid_token", DPoP algs="ES256/);
  });

  it('refuses every bearer token with dpop.required, and says so in the protected resource metadata', async () => {
    const server = await serverWith({ required: true, algorithms: ['ES256'] });
    const bearer = (await machineToken(server)).body['access_token'] as string;

    const answer = await call(server, { authorization: `Bearer ${bearer}` });

    expect(answer.status).toBe(401);
    const metadata = (await (
      await httpGet(server.handler, '/.well-known/oauth-protected-resource', HOST)
    ).json()) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      dpop_signing_alg_values_supported: ['ES256'],
      dpop_bound_access_tokens_required: true,
    });
    const asMetadata = (await (
      await httpGet(server.handler, '/.well-known/oauth-authorization-server', HOST)
    ).json()) as Record<string, unknown>;
    expect(asMetadata['dpop_signing_alg_values_supported']).toEqual(['ES256']);
  });

  it('refuses a bound token on a server without auth.dpop, which ignores the proof of a token request', async () => {
    const withDpop = await serverWith();
    const key = await DpopKey.generate();
    const bound = (await machineToken(withDpop, key)).body['access_token'] as string;
    const without = await serverWith(null);

    expect((await machineToken(without, key)).body['token_type']).toBe('Bearer');
    expect((await call(without, { authorization: `Bearer ${bound}` })).status).toBe(401);
    const metadata = (await (
      await httpGet(without.handler, '/.well-known/oauth-protected-resource', HOST)
    ).json()) as Record<string, unknown>;
    expect(metadata).not.toHaveProperty('dpop_signing_alg_values_supported');
  });

  it('redeems a key-bound ID-JAG only with a proof by that key, and binds the token to it', async () => {
    const server = await serverWith();
    const key = await DpopKey.generate();
    const assertion = await new SignJWT({
      iss: IDP,
      sub: 'U-dana',
      aud: ORIGIN,
      jti: 'jti-bound',
      client_id: AGENT.id,
      cnf: { jkt: key.thumbprint },
    })
      .setProtectedHeader({ alg: 'ES256', kid: 'idp', typ: 'oauth-id-jag+jwt' })
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(idpKey);
    const redeem = async (proofKey?: DpopKey) => {
      const headers: Record<string, string> = { authorization: basic };
      if (proofKey) headers['dpop'] = await proofKey.proof('POST', TOKEN_ENDPOINT);
      const response = await postForm(
        server.handler,
        '/oauth/token',
        { grant_type: JWT_BEARER_GRANT_TYPE, assertion },
        HOST,
        headers,
      );
      return (await response.json()) as Record<string, unknown>;
    };

    expect((await redeem())['error']).toBe('invalid_grant');
    expect((await redeem(await DpopKey.generate()))['error']).toBe('invalid_grant');
    const issued = await redeem(key);
    expect(issued['token_type']).toBe('DPoP');
    expect(decodeJwtPayload(issued['access_token'] as string)['cnf']).toEqual({ jkt: key.thumbprint });
  });
});
