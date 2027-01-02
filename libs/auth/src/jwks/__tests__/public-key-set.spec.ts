import { transparentAuthOptionsSchema } from '../../options/transparent.schema';
import { holdsSecretKey, publicKeySetOf } from '../public-key-set';

const publicKey = { kty: 'EC', crv: 'P-256', x: 'eA', y: 'eQ', kid: 'k1', alg: 'ES256', use: 'sig' };

describe('holdsSecretKey()', () => {
  it('is false for a public key', () => {
    expect(holdsSecretKey(publicKey)).toBe(false);
  });

  it.each(['d', 'p', 'q', 'dp', 'dq', 'qi', 'k', 'priv'])('is true for a key with %s', (member) => {
    expect(holdsSecretKey({ ...publicKey, [member]: 'eA' })).toBe(true);
  });

  it('is true for a symmetric key', () => {
    expect(holdsSecretKey({ kty: 'oct' })).toBe(true);
  });
});

describe('publicKeySetOf()', () => {
  it('gives the public members of each key, and no symmetric key', () => {
    const keys = [{ ...publicKey, d: 'ZA' }, { kty: 'oct', k: 'aw' }, publicKey];
    expect(publicKeySetOf({ keys })).toEqual({ keys: [publicKey, publicKey] });
  });
});

describe('auth.providerConfig.jwks of transparent mode', () => {
  const options = (key: object) => ({
    mode: 'transparent',
    provider: 'https://idp.example.org',
    providerConfig: { jwks: { keys: [key] } },
  });

  it('takes public keys', () => {
    expect(transparentAuthOptionsSchema.parse(options(publicKey)).providerConfig?.jwks?.keys).toEqual([publicKey]);
  });

  it.each([
    { ...publicKey, d: 'ZA' },
    { kty: 'oct', k: 'aw' },
  ])('refuses a key that signs: %j', (key) => {
    const { error } = transparentAuthOptionsSchema.safeParse(options(key));
    expect(error?.issues).toEqual([
      expect.objectContaining({
        path: ['providerConfig', 'jwks'],
        message: expect.stringContaining('list public keys only'),
      }),
    ]);
  });
});
