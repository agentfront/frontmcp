import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import {
  ID_JAG_TOKEN_TYPE,
  ID_TOKEN_TYPE,
  IdJagError,
  IdJagVerifier,
  JWT_BEARER_GRANT_TYPE,
  TOKEN_EXCHANGE_GRANT_TYPE,
} from '../id-jag';
import { redeemIdJag, requestIdJag, TokenEndpointError } from '../id-jag.client';

const IDP = 'https://acme.idp.example';
const AS = 'https://auth.chat.example/';
const RESOURCE = 'https://mcp.chat.example/';

let key: CryptoKey;
let jwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  key = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'idp', alg: 'RS256' };
});

function idJag(claims: Record<string, unknown> = {}, typ = 'oauth-id-jag+jwt'): Promise<string> {
  return new SignJWT({ iss: IDP, sub: 'U1', aud: AS, jti: 'j1', client_id: 'agent', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'idp', typ })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);
}

async function verify(assertion: string) {
  const verifier = new IdJagVerifier({ issuers: [{ issuer: IDP, jwks: { keys: [jwk] } }] });
  return verifier.verify({ assertion, audience: AS, clientId: 'agent', isThisResource: (r) => r === RESOURCE });
}

async function refusal(assertion: string): Promise<string | undefined> {
  try {
    await verify(assertion);
    return undefined;
  } catch (error) {
    return error instanceof IdJagError ? error.reason : String(error);
  }
}

describe('IdJagVerifier', () => {
  it('returns the claims of a valid ID-JAG, with a resource naming this server', async () => {
    await expect(verify(await idJag({ resource: [RESOURCE], scope: 'chat.read' }))).resolves.toMatchObject({
      sub: 'U1',
      client_id: 'agent',
      scope: 'chat.read',
    });
  });

  it.each([
    ['wrong_type', () => idJag({}, 'JWT')],
    ['untrusted_issuer', () => idJag({ iss: 'https://other.idp' })],
    ['wrong_audience', () => idJag({ aud: [AS, AS] })],
    ['client_mismatch', () => idJag({ client_id: 'other' })],
    ['missing_claim', () => idJag({ client_id: undefined })],
    ['wrong_resource', () => idJag({ resource: ['https://elsewhere/'] })],
    ['malformed', async () => 'not-a-jwt'],
  ])('refuses with %s', async (reason, make) => {
    expect(await refusal(await make())).toBe(reason);
  });
});

describe('ID-JAG client', () => {
  function fakeFetch(status: number, answer: Record<string, unknown>) {
    return jest.fn(async () => new Response(JSON.stringify(answer), { status }));
  }

  it('requests an ID-JAG with a token exchange at the identity provider', async () => {
    const fetchMock = fakeFetch(200, { access_token: 'jag', token_type: 'N_A', issued_token_type: ID_JAG_TOKEN_TYPE });

    const answer = await requestIdJag({
      tokenEndpoint: `${IDP}/oauth2/token`,
      clientId: 'chat-client',
      clientSecret: 'shh',
      idToken: 'id-token',
      audience: AS,
      resource: RESOURCE,
      scope: 'chat.read',
      fetch: fetchMock,
    });

    expect(answer.access_token).toBe('jag');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${IDP}/oauth2/token`);
    expect((init.headers as Record<string, string>)['authorization']).toBe(`Basic ${btoa('chat-client:shh')}`);
    expect(Object.fromEntries(init.body as URLSearchParams)).toEqual({
      grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
      requested_token_type: ID_JAG_TOKEN_TYPE,
      audience: AS,
      resource: RESOURCE,
      scope: 'chat.read',
      subject_token: 'id-token',
      subject_token_type: ID_TOKEN_TYPE,
    });
  });

  it('redeems an ID-JAG as a public client, with extra headers', async () => {
    const fetchMock = fakeFetch(200, { access_token: 'at', token_type: 'Bearer' });

    await redeemIdJag({
      tokenEndpoint: `${AS}oauth/token`,
      clientId: 'agent',
      assertion: 'jag',
      headers: { dpop: 'proof' },
      fetch: fetchMock,
    });

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)['dpop']).toBe('proof');
    expect(Object.fromEntries(init.body as URLSearchParams)).toEqual({
      grant_type: JWT_BEARER_GRANT_TYPE,
      assertion: 'jag',
      client_id: 'agent',
    });
  });

  it('throws the OAuth error a token endpoint answers', async () => {
    const failure = redeemIdJag({
      tokenEndpoint: `${AS}oauth/token`,
      clientId: 'agent',
      assertion: 'jag',
      fetch: fakeFetch(400, { error: 'invalid_grant', error_description: 'expired' }),
    });

    await expect(failure).rejects.toBeInstanceOf(TokenEndpointError);
    await expect(failure).rejects.toMatchObject({ status: 400, error: 'invalid_grant', errorDescription: 'expired' });
  });
});
