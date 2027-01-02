import { buildRefreshTokenRecord, GRANT_MAX_AGE_MS, RefreshTokenProof, replacedRefreshToken } from '../../index';

const SECRET = 'a-test-value-for-the-proofs-of-tokens';

describe('RefreshTokenProof', () => {
  it('knows a token it added its proof to, for the client it was issued to', () => {
    const proof = new RefreshTokenProof(SECRET, 'desk');
    const token = proof.addTo('family.random', 'client-1');

    expect(token).toMatch(/^family\.random\.[A-Za-z0-9_-]{43}$/);
    expect(proof.isIssued(token, 'client-1')).toBe(true);
    expect(proof.isIssued(token, 'client-2')).toBe(false);
    for (const other of ['family.random', 'family', '', `${token}x`, token.replace('random', 'other')]) {
      expect(proof.isIssued(other, 'client-1')).toBe(false);
    }
  });

  it('is the same on every instance with the secret and the server name', () => {
    const token = new RefreshTokenProof(SECRET, 'desk').addTo('family.random', 'client-1');

    expect(new RefreshTokenProof(new TextEncoder().encode(SECRET), 'desk').isIssued(token, 'client-1')).toBe(true);
    expect(new RefreshTokenProof(SECRET, 'billing').isIssued(token, 'client-1')).toBe(false);
    expect(new RefreshTokenProof(SECRET).isIssued(token, 'client-1')).toBe(false);
  });

  it('without a secret knows the tokens of one instance only', () => {
    const proof = new RefreshTokenProof();
    const token = proof.addTo('family.random', 'client-1');

    expect(proof.isIssued(token, 'client-1')).toBe(true);
    expect(new RefreshTokenProof().isIssued(token, 'client-1')).toBe(false);
  });

  it('warns in production for a shared store without a secret, and for no other', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const nodeEnv = process.env['NODE_ENV'];
    try {
      new RefreshTokenProof(undefined, undefined, 'SharedStore');
      process.env['NODE_ENV'] = 'production';
      new RefreshTokenProof();
      new RefreshTokenProof('a-secret-of-the-store', undefined, 'SharedStore');
      expect(warn).not.toHaveBeenCalled();

      new RefreshTokenProof('', undefined, 'SharedStore');
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[SharedStore\] No keyHashSecret is set/));
    } finally {
      process.env['NODE_ENV'] = nodeEnv;
      warn.mockRestore();
    }
  });

  it('tells a store of your own how long to keep the record of a replaced token', () => {
    const proof = new RefreshTokenProof(SECRET, 'desk');
    const startedAt = Date.now() - 1000;
    const earlier = buildRefreshTokenRecord({
      clientId: 'client-1',
      userSub: 'ada',
      scopes: [],
      grantTimes: { startedAt },
    });
    const proven = { ...earlier, token: proof.addTo(earlier.token, earlier.clientId) };

    expect(replacedRefreshToken(proven, proof)).toMatchObject({ revoked: true, expiresAt: proven.expiresAt });
    expect(replacedRefreshToken(earlier, proof)).toMatchObject({
      revoked: true,
      expiresAt: startedAt + GRANT_MAX_AGE_MS,
    });
  });
});
