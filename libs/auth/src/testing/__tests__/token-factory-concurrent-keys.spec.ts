import { createLocalJWKSet, jwtVerify } from 'jose';

import { TestTokenFactory } from '../token-factory';

describe('TestTokenFactory signing keys', () => {
  it('signs concurrent first tokens with the one key its JWKS publishes', async () => {
    const factory = new TestTokenFactory({ issuer: 'https://idp.example.com', audience: 'api' });

    const tokens = await Promise.all([
      factory.createTestToken({ sub: 'kim' }),
      factory.createTestToken({ sub: 'kim' }),
    ]);

    const jwks = createLocalJWKSet(await factory.getPublicJwks());
    for (const token of tokens) await expect(jwtVerify(token, jwks)).resolves.toBeDefined();
  });
});
