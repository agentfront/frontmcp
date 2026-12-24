import { DpopKey } from '../dpop';
import { DPOP_SIGNING_ALGORITHMS } from '../dpop.constants';
import { checkTokenBinding, type TokenBindingCheck } from '../token-binding';

const URL_ = 'https://mcp.example.com/mcp';
const TOKEN = 'token-of-ada';

describe('checkTokenBinding', () => {
  let key: DpopKey;
  let bound: Record<string, unknown>;

  beforeAll(async () => {
    key = await DpopKey.generate();
    bound = { sub: 'ada', cnf: { jkt: key.thumbprint } };
  });

  const check = (request: Partial<TokenBindingCheck>) =>
    checkTokenBinding({
      token: TOKEN,
      tokenScheme: 'bearer',
      claims: { sub: 'ada' },
      method: 'POST',
      url: () => URL_,
      ...request,
    });

  it('admits a bearer token, and reads no address for it', async () => {
    const url = jest.fn(() => URL_);

    expect(await check({ url })).toBeUndefined();
    expect(await check({ url, dpop: {} })).toBeUndefined();
    expect(url).not.toHaveBeenCalled();
  });

  it('admits a bound token with the DPoP scheme and a proof by its key', async () => {
    const dpopHeader = await key.proof('POST', URL_, { accessToken: TOKEN });

    expect(await check({ claims: bound, tokenScheme: 'dpop', dpopHeader, dpop: {} })).toBeUndefined();
  });

  it.each<[string, Partial<TokenBindingCheck>, string]>([
    ['a bearer token where bound ones are required', { dpop: { required: true } }, 'requires a DPoP-bound'],
    ['a bearer token sent with the DPoP scheme', { tokenScheme: 'dpop', dpop: {} }, 'is not bound to a DPoP key'],
    ['a token bound to a certificate', { claims: { cnf: { 'x5t#S256': 'c' } }, dpop: {} }, 'cannot check'],
  ])('answers %s with invalid_token', async (_name, request, description) => {
    expect(await check(request)).toEqual({
      error: 'invalid_token',
      description: expect.stringContaining(description),
    });
  });

  it('answers a bound token sent as a bearer token, or to a server without auth.dpop, with invalid_token', async () => {
    const dpopHeader = await key.proof('POST', URL_, { accessToken: TOKEN });

    expect(await check({ claims: bound, dpopHeader, dpop: {} })).toMatchObject({ error: 'invalid_token' });
    expect(await check({ claims: bound, dpopHeader, tokenScheme: 'dpop' })).toMatchObject({ error: 'invalid_token' });
  });

  it('answers a missing, doubled or used proof with invalid_dpop_proof and the algorithms it takes', async () => {
    const request = { claims: bound, tokenScheme: 'dpop' as const, dpop: {} };
    const dpopHeader = await key.proof('POST', URL_, { accessToken: TOKEN });
    const refusal = (reason: string) => ({
      error: 'invalid_dpop_proof',
      description: `The DPoP proof was refused: ${reason}`,
      algorithms: DPOP_SIGNING_ALGORITHMS,
    });

    expect(await check(request)).toEqual(refusal('malformed'));
    expect(await check({ ...request, dpopHeader: `${dpopHeader},${dpopHeader}` })).toEqual(refusal('malformed'));
    expect(await check({ ...request, dpopHeader, claimOnce: async () => false })).toEqual(refusal('replayed'));
    expect(await check({ ...request, dpop: { algorithms: ['ES384'] }, dpopHeader })).toEqual({
      ...refusal('unsupported_algorithm'),
      algorithms: ['ES384'],
    });
  });
});
