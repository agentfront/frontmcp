/** `requestIdJag` and `redeemIdJag`: subject token types, client keys, and which answer counts as the ID-JAG asked for. */
import { decodeJwt, exportJWK, generateKeyPair, type JWK } from 'jose';

import { redeemIdJag, requestIdJag, type IdJagRequest } from '../id-jag.client';
import { ID_JAG_TOKEN_TYPE } from '../id-jag.constants';

const IDP = 'https://acme.idp.example';
const AS = 'https://auth.chat.example/';
const RESOURCE = 'https://mcp.chat.example/';

const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** An ID-JAG as the client reads it; its signature is not for the client to check. */
function idJag(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}): string {
  const payload = {
    iss: IDP,
    sub: 'U019488227',
    aud: AS,
    client_id: 'chat-agent',
    resource: RESOURCE,
    jti: 'one',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 300,
    ...claims,
  };
  return `${encoded({ alg: 'ES256', typ: 'oauth-id-jag+jwt', ...header })}.${encoded(payload)}.c2ln`;
}

function answering(body: Record<string, unknown>, status = 200) {
  return jest.fn(
    async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify(body), { status }),
  );
}

const exchangeAnswer = (accessToken: string, extra: Record<string, unknown> = {}) => ({
  access_token: accessToken,
  token_type: 'N_A',
  issued_token_type: ID_JAG_TOKEN_TYPE,
  ...extra,
});

const request = (fetchMock: typeof fetch, extra: Partial<IdJagRequest> = {}): IdJagRequest => ({
  tokenEndpoint: `${IDP}/oauth2/token`,
  clientId: 'chat-client',
  clientSecret: 'shh',
  idToken: 'id-token',
  audience: AS,
  resource: RESOURCE,
  issuer: IDP,
  redeemingClientId: 'chat-agent',
  subject: 'U019488227',
  fetch: fetchMock,
  ...extra,
});

const formOf = (fetchMock: ReturnType<typeof answering>) =>
  Object.fromEntries(new URLSearchParams(String(fetchMock.mock.calls[0]?.[1]?.body)));

describe('requestIdJag — the subject token', () => {
  it.each(['id_token', 'refresh_token', 'saml2'] as const)('names the type of a %s', async (subjectTokenType) => {
    const fetchMock = answering(exchangeAnswer(idJag()));

    await requestIdJag(request(fetchMock, { idToken: undefined, subjectToken: 'proof', subjectTokenType }));

    expect(formOf(fetchMock)).toMatchObject({
      subject_token: 'proof',
      subject_token_type: `urn:ietf:params:oauth:token-type:${subjectTokenType}`,
    });
  });

  it('sends nothing without exactly one token, or for a type it does not know', async () => {
    const fetchMock = answering(exchangeAnswer(idJag()));

    await expect(requestIdJag(request(fetchMock, { idToken: undefined }))).rejects.toThrow('needs one token');
    await expect(requestIdJag(request(fetchMock, { subjectToken: 'other' }))).rejects.toThrow('needs one token');
    const unknownType = { idToken: undefined, subjectToken: 'x', subjectTokenType: 'access_token' as 'id_token' };
    await expect(requestIdJag(request(fetchMock, unknownType))).rejects.toThrow('subjectTokenType must be one of');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('requestIdJag — the answer', () => {
  const asked = (accessToken: string, extra?: Record<string, unknown>, overrides?: Partial<IdJagRequest>) =>
    requestIdJag(request(answering(exchangeAnswer(accessToken, extra)), overrides));

  it('takes the ID-JAG that was asked for', async () => {
    await expect(asked(idJag())).resolves.toMatchObject({ token_type: 'N_A' });
    await expect(asked(idJag({ aud: [AS], resource: [RESOURCE] }))).resolves.toBeDefined();
  });

  it.each([
    ['another issued type', idJag(), { issued_token_type: 'urn:ietf:params:oauth:token-type:access_token' }],
    ['no issued type', idJag(), { issued_token_type: undefined }],
    ['a Bearer token type', idJag(), { token_type: 'Bearer' }],
    ['a token that is no JWT', 'opaque', {}],
    ['another typ', idJag({}, { typ: 'JWT' }), {}],
    ['another audience', idJag({ aud: 'https://auth.other.example/' }), {}],
    ['one audience more', idJag({ aud: [AS, 'https://auth.other.example/'] }), {}],
    ['another resource', idJag({ resource: 'https://mcp.other.example/' }), {}],
    ['one resource more', idJag({ resource: [RESOURCE, 'https://mcp.other.example/'] }), {}],
    ['no resource', idJag({ resource: undefined }), {}],
    ['another issuer', idJag({ iss: 'https://other.idp.example' }), {}],
    ['another client', idJag({ client_id: 'other-agent' }), {}],
    ['another person', idJag({ sub: 'U000000001' }), {}],
    ['a past expiry', idJag({ exp: Math.floor(Date.now() / 1000) - 1 }), {}],
    ['no expiry', idJag({ exp: undefined }), {}],
    ['more than 16 KiB', idJag({ padding: 'x'.repeat(20_000) }), {}],
  ])('refuses one with %s', async (_name, accessToken, extra) => {
    const failure = asked(accessToken, extra);

    await expect(failure).rejects.toMatchObject({ name: 'TokenEndpointError', status: 200, error: 'invalid_response' });
    await expect(failure).rejects.not.toThrow(accessToken);
  });

  it('accepts only the tenant of the person, when the request names one', async () => {
    await expect(asked(idJag({ tenant: 'acme' }), {}, { tenant: 'acme' })).resolves.toBeDefined();
    for (const tenant of [undefined, 'umbrella']) {
      await expect(asked(idJag({ tenant }), {}, { tenant: 'acme' })).rejects.toThrow('tenant');
    }
  });

  it('checks the issuer, the client and the person only where the request says what they must be', async () => {
    const loose = { issuer: undefined, redeemingClientId: undefined, subject: undefined, resource: undefined };

    await expect(asked(idJag({ resource: undefined }), {}, loose)).resolves.toBeDefined();
  });
});

describe('client keys at both token endpoints', () => {
  let clientKey: JWK;

  beforeAll(async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    clientKey = await exportJWK(privateKey);
  });

  it('sends an assertion for the issuer of each server, and no client id or secret beside it', async () => {
    const exchange = answering(exchangeAnswer(idJag()));
    await requestIdJag(request(exchange, { clientSecret: undefined, clientKey }));
    const redemption = answering({ access_token: 'at', token_type: 'Bearer' });
    await redeemIdJag({
      tokenEndpoint: 'https://auth.chat.example/token',
      issuer: AS,
      clientId: 'chat-agent',
      clientKey,
      assertion: idJag(),
      fetch: redemption,
    });

    const [atProvider, atServer] = [formOf(exchange), formOf(redemption)];
    expect(decodeJwt(atProvider['client_assertion'] ?? '')).toMatchObject({ iss: 'chat-client', aud: IDP });
    expect(decodeJwt(atServer['client_assertion'] ?? '')).toMatchObject({ iss: 'chat-agent', aud: AS });
    for (const form of [atProvider, atServer]) {
      expect(form).not.toHaveProperty('client_id');
      expect(form).not.toHaveProperty('client_secret');
    }
  });

  it('sends nothing when no issuer says whom the assertion is for', async () => {
    const fetchMock = answering({ access_token: 'at', token_type: 'Bearer' });
    const redeeming = redeemIdJag({
      tokenEndpoint: 'https://auth.chat.example/token',
      clientId: 'chat-agent',
      clientKey,
      assertion: idJag(),
      fetch: fetchMock,
    });

    await expect(redeeming).rejects.toThrow('needs the issuer of the authorization server');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
