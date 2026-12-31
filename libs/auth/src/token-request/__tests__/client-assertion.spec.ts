/** `signClientAssertion` signs with a key FrontMCP never sees; what it returns is read before it is sent. */
import { decodeJwt, exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';

import {
  clientAssertionParams,
  ClientAuthenticationError,
  type ClientAssertionRequest,
  type SignClientAssertion,
} from '../client-assertion';

const ISSUER = 'https://auth.remote.example/tenant-1';
const asked = { issuer: ISSUER, clientId: 'help-desk', allowedAlgorithms: ['ES256'] };

let keys: Awaited<ReturnType<typeof generateKeyPair>>;

beforeAll(async () => {
  keys = await generateKeyPair('ES256', { extractable: true });
});

/** Signs what is asked for, with `changes` to the claims. */
const signer =
  (changes: Record<string, unknown> = {}): SignClientAssertion =>
  ({ issuer, clientId, issuedAt, expiresAt, jwtId }: ClientAssertionRequest) => {
    const claims = { iss: clientId, sub: clientId, aud: issuer, iat: issuedAt, exp: expiresAt, jti: jwtId };
    return new SignJWT({ ...claims, ...changes }).setProtectedHeader({ alg: 'ES256' }).sign(keys.privateKey);
  };

const refusalOf = async (sign: SignClientAssertion) =>
  (await clientAssertionParams(sign, asked).then(
    () => new Error('it was accepted'),
    (error: Error) => error,
  )) as Error;

describe('clientAssertionParams', () => {
  it('asks for an assertion for the issuer, valid for 60 seconds, and sends the JWT it gets', async () => {
    const sign = jest.fn(signer());
    const params = await clientAssertionParams(sign, asked);

    expect(params['client_assertion_type']).toBe('urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    const { payload } = await jwtVerify(String(params['client_assertion']), keys.publicKey, { audience: ISSUER });
    const [request] = sign.mock.calls[0];
    expect(request).toEqual({ ...asked, issuedAt: payload.iat, expiresAt: payload.exp, jwtId: payload.jti });
    expect(request.expiresAt - request.issuedAt).toBe(60);
  });

  it('asks for another assertion for each request', async () => {
    const [first, second] = [
      await clientAssertionParams(signer(), asked),
      await clientAssertionParams(signer(), asked),
    ];
    const idOf = (params: Record<string, string>) => decodeJwt(String(params['client_assertion'])).jti;
    expect(idOf(first)).not.toBe(idOf(second));
  });

  it.each([
    ['iss', { iss: 'another-client' }],
    ['sub', { sub: 'another-client' }],
    ['aud', { aud: 'https://auth.remote.example/token' }],
    ['aud', { aud: [ISSUER, 'https://elsewhere.example'] }],
    ['aud', { aud: `${ISSUER}/` }],
    ['iat', { iat: undefined }],
    ['iat', { iat: Math.floor(Date.now() / 1000) - 3600 }],
    ['exp', { exp: Math.floor(Date.now() / 1000) + 3600 }],
    ['jti', { jti: 'always-the-same' }],
  ])('refuses one with another %s: %j', async (name, changes) => {
    const refusal = await refusalOf(signer(changes));
    expect(refusal).toBeInstanceOf(ClientAuthenticationError);
    expect(refusal.message).toBe(
      `signClientAssertion returned a JWT with another ${name} than it was asked for, so it was not sent`,
    );
  });

  it('compares with what was asked for, also when the callback changes the request', async () => {
    const longer = await refusalOf((request) =>
      signer()(Object.assign(request, { expiresAt: request.expiresAt + 3600 })),
    );
    expect(longer.message).toContain('another exp');

    const elsewhere = { ...asked, allowedAlgorithms: ['RS256'] };
    const sign: SignClientAssertion = (request) => {
      (request.allowedAlgorithms as string[]).push('ES256');
      return signer()(request);
    };
    await expect(clientAssertionParams(sign, elsewhere)).rejects.toThrow('alg is not one of allowedAlgorithms');
    expect(elsewhere.allowedAlgorithms).toEqual(['RS256']);
  });

  it('refuses an algorithm the server does not take, an unsigned JWT and what is no JWT', async () => {
    const unsigned = (request: ClientAssertionRequest) =>
      [{ alg: 'none' }, { iss: request.clientId }, '']
        .map((part) => (part ? Buffer.from(JSON.stringify(part)).toString('base64url') : ''))
        .join('.');
    const elsewhere = { ...asked, allowedAlgorithms: ['RS256'] };
    await expect(clientAssertionParams(signer(), elsewhere)).rejects.toThrow('alg is not one of allowedAlgorithms');
    expect((await refusalOf(unsigned)).message).toContain('alg is not one of allowedAlgorithms');
    expect((await refusalOf(() => 'not a JWT')).message).toContain('returned no usable JWT');
    expect((await refusalOf(() => undefined as never)).message).toContain('returned no usable JWT');
  });

  it('says that the callback failed, and why, for the log', async () => {
    const failing = async () => Promise.reject(new Error('the key store does not answer'));
    expect(await refusalOf(failing)).toEqual(
      new ClientAuthenticationError('signClientAssertion failed: the key store does not answer'),
    );
  });

  it('never repeats a refused assertion in the error', async () => {
    const secretKey = await exportJWK(keys.privateKey);
    const refusal = await refusalOf(() => `${String(secretKey.d)}.x.y`);
    expect(refusal.message).not.toContain(String(secretKey.d));
  });
});
