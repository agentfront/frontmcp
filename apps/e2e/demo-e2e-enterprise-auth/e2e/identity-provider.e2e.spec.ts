/**
 * The test identity provider itself: the other specs only mean something when it behaves as the draft says.
 */
import { discoverAndRequestJwtAuthGrant } from '@modelcontextprotocol/client';
import { createRemoteJWKSet, decodeJwt, exportJWK, generateKeyPair, jwtVerify, SignJWT, type CryptoKey } from 'jose';

import { requestIdJag } from '@frontmcp/auth';

import { IdentityProvider, type IdpFault } from '../src/idp';

const AUDIENCE = 'https://as.example.test';
const RESOURCE = 'https://mcp.example.test/mcp';
const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:';

let idp: IdentityProvider;
let clientKey: CryptoKey;

const exchange = (form: Record<string, string>) =>
  fetch(idp.tokenEndpoint, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: TOKEN_EXCHANGE,
      requested_token_type: `${TOKEN_TYPE}id-jag`,
      audience: AUDIENCE,
      ...form,
    }),
  }).then(async (response) => ({ status: response.status, body: (await response.json()) as Record<string, string> }));

/** An ID-JAG for a person who signed in at the desktop client. */
async function idJagFor(login: string, form: Record<string, string> = {}) {
  const { idToken } = await idp.signIn('desk', login);
  return exchange({
    subject_token: idToken,
    subject_token_type: `${TOKEN_TYPE}id_token`,
    client_id: 'desk',
    client_secret: 'desk-value',
    ...form,
  });
}

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  clientKey = pair.privateKey;
  idp = await IdentityProvider.start({
    clients: [
      {
        clientId: 'desk',
        clientSecret: 'desk-value',
        redirectUris: ['http://127.0.0.1:*/callback'],
        samlAudience: 'https://desk.example.test/saml',
        clientIdAt: { [AUDIENCE]: 'desk-at-as' },
      },
      { clientId: 'robot', jwks: { keys: [await exportJWK(pair.publicKey)] } },
    ],
    people: [
      { login: 'dana@acme.example', sub: 'u-1', email: 'dana@acme.example', tenant: 'acme', amr: ['pwd', 'mfa'] },
      { login: 'dana@globex.example', sub: 'u-1', tenant: 'globex', idJagClaims: { aud_sub: 'local-7' } },
      { login: 'eve', sub: 'u-2' },
      { login: 'gone', sub: 'u-3' },
    ],
    rules: [
      { clientId: 'desk', audience: AUDIENCE, people: ['eve'], scopes: [], refuse: 'insufficient_user_authentication' },
      { clientId: 'desk', audience: AUDIENCE, resource: RESOURCE, scopes: ['chat.read', 'chat.write'] },
      { clientId: 'robot', audience: AUDIENCE, scopes: ['chat.read'] },
    ],
  });
});

beforeEach(() => idp.clearFaults());
afterAll(() => idp?.stop());

describe('token exchange', () => {
  it('gives the official client and requestIdJag an ID-JAG for a signed-in person', async () => {
    const { idToken } = await idp.signIn('desk', 'dana@acme.example');
    const official = await discoverAndRequestJwtAuthGrant({
      idpUrl: idp.issuer,
      audience: AUDIENCE,
      resource: RESOURCE,
      idToken,
      clientId: 'desk',
      clientSecret: 'desk-value',
      scope: 'chat.read admin',
    });
    const ours = await requestIdJag({
      tokenEndpoint: idp.tokenEndpoint,
      clientId: 'desk',
      clientSecret: 'desk-value',
      idToken,
      audience: AUDIENCE,
      resource: RESOURCE,
      scope: 'chat.read admin',
    });

    expect(official.scope).toBe('chat.read');
    expect(ours).toMatchObject({ issued_token_type: `${TOKEN_TYPE}id-jag`, token_type: 'N_A', scope: 'chat.read' });
    for (const assertion of [official.jwtAuthGrant, ours.access_token]) {
      const { payload } = await jwtVerify(assertion, createRemoteJWKSet(new URL(`${idp.issuer}/jwks`)), {
        issuer: idp.issuer,
        audience: AUDIENCE,
        typ: 'oauth-id-jag+jwt',
      });
      expect(payload).toMatchObject({
        sub: 'u-1',
        client_id: 'desk-at-as',
        resource: RESOURCE,
        scope: 'chat.read',
        tenant: 'acme',
        amr: ['pwd', 'mfa'],
      });
    }
  });

  it('takes a refresh token, and a SAML assertion directly or through a refresh token', async () => {
    const credentials = { client_id: 'desk', client_secret: 'desk-value' };
    const saml = { subject_token_type: `${TOKEN_TYPE}saml2`, ...credentials };
    const assertion = idp.samlAssertion('desk', 'dana@acme.example');
    const direct = await exchange({ subject_token: assertion, ...saml });
    const session = await exchange({
      ...saml,
      subject_token: assertion,
      requested_token_type: `${TOKEN_TYPE}refresh_token`,
      scope: 'openid offline_access email',
    });
    const refreshed = await exchange({
      subject_token: session.body['access_token'],
      subject_token_type: `${TOKEN_TYPE}refresh_token`,
      ...credentials,
    });

    expect(session.body).toMatchObject({ issued_token_type: `${TOKEN_TYPE}refresh_token`, token_type: 'N_A' });
    for (const { status, body } of [direct, refreshed]) {
      expect(status).toBe(200);
      expect(decodeJwt(body['access_token'])).toMatchObject({ sub: 'u-1', tenant: 'acme' });
    }
  });

  it('names a person of another tenant with their own claims', async () => {
    const { body } = await idJagFor('dana@globex.example');
    expect(decodeJwt(body['access_token'])).toMatchObject({ sub: 'u-1', tenant: 'globex', aud_sub: 'local-7' });
  });

  it('refuses what its rules do not allow', async () => {
    const dana = 'dana@acme.example';
    expect((await idJagFor(dana, { audience: 'https://other.example.test' })).body['error']).toBe('invalid_target');
    expect((await idJagFor(dana, { resource: 'https://other.example.test' })).body['error']).toBe('invalid_target');
    expect((await idJagFor(dana, { scope: 'admin' })).body['error']).toBe('invalid_scope');
    expect((await idJagFor('eve')).body['error']).toBe('insufficient_user_authentication');
  });

  it('refuses a token of another client, another kind, or of a person who left', async () => {
    const wrongKind = await idJagFor('gone', { subject_token: (await idp.signIn('desk', 'gone')).accessToken });
    const otherClient = await idJagFor('gone', { subject_token: (await idp.signIn('robot', 'gone')).idToken });
    const { idToken } = await idp.signIn('desk', 'gone');
    idp.people.delete('gone');
    const left = await exchange({
      subject_token: idToken,
      subject_token_type: `${TOKEN_TYPE}id_token`,
      client_id: 'desk',
      client_secret: 'desk-value',
    });

    for (const { status, body } of [wrongKind, otherClient, left]) {
      expect({ status, error: body['error'] }).toEqual({ status: 400, error: 'invalid_grant' });
    }
  });
});

describe('client authentication', () => {
  async function asRobot(audience: string | string[], jti: string) {
    const assertion = await new SignJWT({ iss: 'robot', sub: 'robot', aud: audience, jti })
      .setProtectedHeader({ alg: 'ES256', typ: 'client-authentication+jwt' })
      .setIssuedAt()
      .setExpirationTime('60s')
      .sign(clientKey);
    return exchange({
      subject_token: (await idp.signIn('robot', 'dana@acme.example')).idToken,
      subject_token_type: `${TOKEN_TYPE}id_token`,
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertion,
    });
  }

  it('takes a client assertion once, and only for its issuer', async () => {
    expect((await asRobot(idp.issuer, 'one')).status).toBe(200);
    expect((await asRobot(idp.issuer, 'one')).status).toBe(401);
    expect((await asRobot(idp.tokenEndpoint, 'two')).status).toBe(401);
    expect((await asRobot([idp.issuer], 'three')).status).toBe(401);
  });

  it('refuses a wrong secret, and two ways at once', async () => {
    expect((await idJagFor('dana@acme.example', { client_secret: 'wrong' })).body['error']).toBe('invalid_client');
    const both = await idJagFor('dana@acme.example', { client_assertion: 'x' });
    expect(both.body['error']).toBe('invalid_request');
  });
});

describe('faults and rotation', () => {
  it('signs with a new key, and still publishes the old one unless told otherwise', async () => {
    const kids = async () =>
      ((await (await fetch(`${idp.issuer}/jwks`)).json()) as { keys: { kid: string }[] }).keys.map(({ kid }) => kid);
    const [first] = await kids();
    await idp.rotateKeys();
    expect(await kids()).toEqual([first, expect.any(String)]);
    await idp.rotateKeys(true);
    expect(await kids()).toEqual([expect.not.stringContaining(first)]);
  });

  it.each<[IdpFault, object]>([
    ['wrong-issuer', { iss: expect.stringMatching(/\/other$/) }],
    ['wrong-audience', { aud: 'https://other-as.example.test' }],
    ['wrong-client', { client_id: 'another-client' }],
    ['wrong-resource', { resource: 'https://other-mcp.example.test/mcp' }],
  ])('makes one ID-JAG with the fault %s', async (fault, claims) => {
    idp.fault('token', fault, 1);
    expect(decodeJwt((await idJagFor('dana@acme.example')).body['access_token'])).toMatchObject(claims);
    expect(decodeJwt((await idJagFor('dana@acme.example')).body['access_token'])).not.toMatchObject(claims);
  });

  it('answers slowly, without an end, too much, elsewhere or not at all', async () => {
    const ask = () => fetch(idp.issuer + '/jwks', { signal: AbortSignal.timeout(300) }).then((answer) => answer.text());
    for (const fault of ['slow', 'stalled', 'down'] as const) {
      idp.fault('jwks', fault, 1);
      await expect(ask()).rejects.toThrow();
    }
    idp.fault('jwks', 'huge', 1);
    const huge = await (await fetch(`${idp.issuer}/jwks`)).text();
    expect(huge.length).toBeGreaterThan(32_000_000);
    idp.fault('token', 'redirect', 1);
    await idJagFor('dana@acme.example');
    expect(idp.elsewhere).toEqual([expect.stringContaining('subject_token=')]);
  });

  it('is back at the same address after a stop', async () => {
    const { issuer } = idp;
    await idp.stop();
    await expect(fetch(`${issuer}/jwks`)).rejects.toThrow();
    await idp.listen();
    expect((await fetch(`${issuer}/jwks`)).status).toBe(200);
  });
});
