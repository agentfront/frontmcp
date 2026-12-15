import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { idJagConfigSchema } from '../../options/shared.schemas';
import {
  ID_JAG_TOKEN_TYPE,
  ID_TOKEN_TYPE,
  IdJagError,
  IdJagVerifier,
  JWT_BEARER_GRANT_TYPE,
  TOKEN_EXCHANGE_GRANT_TYPE,
  type IdJagIssuerConfig,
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

  it('names the subject after its issuer prefix, and refuses an unprefixed subject that looks like another issuer', () => {
    const verifier = new IdJagVerifier({
      issuers: [
        { issuer: IDP, jwks: { keys: [jwk] } },
        { issuer: 'https://other.idp', jwks: { keys: [jwk] }, subjectPrefix: 'other:' },
      ],
    });

    expect(verifier.subjectOf({ iss: IDP, sub: 'U1' })).toBe('U1');
    expect(verifier.subjectOf({ iss: 'https://other.idp', sub: 'U1' })).toBe('other:U1');
    expect(verifier.subjectOf({ iss: IDP, sub: 'other:U1' })).toBeUndefined();
  });

  describe('tenant', () => {
    const OTHER = 'https://other.idp';

    async function tenantRefusal(issuers: IdJagIssuerConfig[], claims: Record<string, unknown>) {
      const verifier = new IdJagVerifier({ issuers });
      try {
        await verifier.verify({
          assertion: await idJag(claims),
          audience: AS,
          clientId: 'agent',
          isThisResource: () => true,
        });
        return undefined;
      } catch (error) {
        return error instanceof IdJagError ? error.reason : String(error);
      }
    }

    it('lets a sole issuer that lists no tenants name any tenant', async () => {
      expect(await tenantRefusal([{ issuer: IDP, jwks: { keys: [jwk] } }], { tenant: 'acme' })).toBeUndefined();
    });

    it('lets an issuer name only the tenants it lists', async () => {
      const issuers = [{ issuer: IDP, jwks: { keys: [jwk] }, tenants: ['acme'] }];

      expect(await tenantRefusal(issuers, { tenant: 'acme' })).toBeUndefined();
      expect(await tenantRefusal(issuers, { tenant: 'globex' })).toBe('wrong_tenant');
    });

    it('refuses a tenant from an issuer that lists none when there are several issuers', async () => {
      const issuers = [
        { issuer: IDP, jwks: { keys: [jwk] }, tenants: ['acme'] },
        { issuer: OTHER, jwks: { keys: [jwk] }, subjectPrefix: 'other:' },
      ];

      expect(await tenantRefusal(issuers, { tenant: 'acme' })).toBeUndefined();
      expect(await tenantRefusal(issuers, { iss: OTHER, tenant: 'acme' })).toBe('wrong_tenant');
      expect(await tenantRefusal(issuers, { iss: OTHER, tenant: 'other-tenant' })).toBe('wrong_tenant');
      expect(await tenantRefusal(issuers, { iss: OTHER })).toBeUndefined();
    });

    it.each([
      ['a number', 42],
      ['an empty string', ''],
      ['an object', { id: 'acme' }],
    ])('refuses a tenant that is %s', async (_case, tenant) => {
      expect(await tenantRefusal([{ issuer: IDP, jwks: { keys: [jwk] } }], { tenant })).toBe('wrong_tenant');
    });
  });
});

describe('auth.idJag options', () => {
  const keys = { keys: [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }] };
  const parse = (issuers: Array<Record<string, unknown>>) => idJagConfigSchema.safeParse({ issuers });

  it('takes remote keys only over https, or http on a loopback host', () => {
    expect(parse([{ issuer: IDP, jwksUri: 'https://acme.idp.example/keys' }]).success).toBe(true);
    expect(parse([{ issuer: IDP, jwksUri: 'http://127.0.0.1:4000/keys' }]).success).toBe(true);
    expect(parse([{ issuer: IDP, jwksUri: 'http://acme.idp.example/keys' }]).success).toBe(false);
  });

  it('keeps the subjects of several issuers apart', () => {
    const second = { issuer: 'https://other.idp', jwks: keys };
    expect(parse([{ issuer: IDP, jwks: keys }]).success).toBe(true);
    expect(
      parse([
        { issuer: IDP, jwks: keys },
        { ...second, subjectPrefix: 'other:' },
      ]).success,
    ).toBe(true);
    expect(parse([{ issuer: IDP, jwks: keys }, second]).success).toBe(false);
    expect(parse([{ issuer: IDP, jwks: keys, subjectPrefix: '' }, second]).success).toBe(false);
    expect(
      parse([
        { issuer: IDP, jwks: keys, subjectPrefix: 'a:' },
        { ...second, subjectPrefix: 'a:' },
      ]).success,
    ).toBe(false);
    expect(
      parse([
        { issuer: IDP, jwks: keys, subjectPrefix: 'a:' },
        { ...second, subjectPrefix: 'a:b:' },
      ]).success,
    ).toBe(false);
  });

  it('keeps the tenants of several issuers apart', () => {
    const second = { issuer: 'https://other.idp', jwks: keys, subjectPrefix: 'other:' };
    expect(
      parse([
        { issuer: IDP, jwks: keys, tenants: ['acme'] },
        { ...second, tenants: ['globex'] },
      ]).success,
    ).toBe(true);
    expect(
      parse([
        { issuer: IDP, jwks: keys, tenants: ['acme'] },
        { ...second, tenants: ['acme'] },
      ]).success,
    ).toBe(false);
    expect(parse([{ issuer: IDP, jwks: keys, tenants: [''] }]).success).toBe(false);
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

  it('refuses an http token endpoint off this machine before sending anything', async () => {
    const fetchMock = fakeFetch(200, { access_token: 'jag', token_type: 'N_A' });

    const failure = requestIdJag({
      tokenEndpoint: 'http://acme.idp.example/oauth2/token',
      clientId: 'chat-client',
      clientSecret: 'shh',
      idToken: 'id-token',
      audience: AS,
      fetch: fetchMock,
    });

    await expect(failure).rejects.toThrow(/is not an https URL/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts an http token endpoint on a loopback host, and never follows a redirect', async () => {
    const fetchMock = fakeFetch(200, { access_token: 'at', token_type: 'Bearer' });

    await redeemIdJag({
      tokenEndpoint: 'http://127.0.0.1:4000/token',
      clientId: 'agent',
      assertion: 'jag',
      fetch: fetchMock,
    });

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.redirect).toBe('error');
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
