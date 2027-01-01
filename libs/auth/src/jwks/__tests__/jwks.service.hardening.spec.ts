/**
 * JwksService hardening regression tests:
 *  - transparent verify pins asymmetric algorithms, so a symmetric (`oct`) key
 *    in a provider JWKS can never authenticate an HS-signed token;
 *  - the weak-RSA (<2048-bit) fallback enforces `nbf` (not-yet-valid rejected),
 *    matching the primary jose path which previously it did not;
 *  - a token without `exp` is refused on both paths (#272): it would never expire.
 */
import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';

import { base64url, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { noopAuthLogger } from '../../common/auth-logger.interface';
import { JwksService } from '../jwks.service';

const ISSUER = 'https://idp.hardening.example';

function b64urlJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

/** Sign an RS256 JWT via node:crypto, bypassing jose's <2048-bit key-size guard. */
function signRs256(header: Record<string, unknown>, payload: Record<string, unknown>, privateKey: KeyObject): string {
  const signingInput = `${b64urlJson({ ...header, alg: 'RS256', typ: 'JWT' })}.${b64urlJson(payload)}`;
  const sig = createSign('RSA-SHA256').update(signingInput).sign(privateKey).toString('base64url');
  return `${signingInput}.${sig}`;
}

describe('JwksService — transparent algorithm pinning', () => {
  it('rejects an HS256 token even when the provider JWKS carries a matching symmetric key', async () => {
    const service = new JwksService();
    const secret = new Uint8Array(32).fill(7);
    const octJwk = { kty: 'oct', k: base64url.encode(secret), alg: 'HS256', kid: 'sym', use: 'sig' } as unknown as JWK;
    const hsToken = await new SignJWT({ sub: 'u' })
      .setProtectedHeader({ alg: 'HS256', kid: 'sym' })
      .setIssuer(ISSUER)
      .setExpirationTime('1h')
      .sign(secret);

    const res = await service.verifyTransparentToken(hsToken, [
      { id: 'p', issuerUrl: ISSUER, jwks: { keys: [octJwk] } },
    ]);
    expect(res.ok).toBe(false);
  });

  it('rejects an RS256 token that has no exp (#272)', async () => {
    const service = new JwksService();
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const jwk = (await exportJWK(publicKey)) as JWK;
    jwk.kid = 'rs';
    jwk.alg = 'RS256';
    const token = await new SignJWT({ sub: 'u' })
      .setProtectedHeader({ alg: 'RS256', kid: 'rs' })
      .setIssuer(ISSUER)
      .setIssuedAt()
      .sign(privateKey);
    const res = await service.verifyTransparentToken(token, [{ id: 'p', issuerUrl: ISSUER, jwks: { keys: [jwk] } }]);
    expect(res.ok).toBe(false);
  });

  it('still verifies a normal RS256 token (regression)', async () => {
    const service = new JwksService();
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const jwk = (await exportJWK(publicKey)) as JWK;
    jwk.kid = 'rs';
    jwk.alg = 'RS256';
    jwk.use = 'sig';
    const token = await new SignJWT({ sub: 'u' })
      .setProtectedHeader({ alg: 'RS256', kid: 'rs' })
      .setIssuer(ISSUER)
      .setExpirationTime('1h')
      .sign(privateKey);
    const res = await service.verifyTransparentToken(token, [{ id: 'p', issuerUrl: ISSUER, jwks: { keys: [jwk] } }]);
    expect(res.ok).toBe(true);
  });
});

describe('JwksService — weak-RSA (<2048-bit) fallback hardening', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const weakJwk = {
    ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
    kid: 'weak',
    alg: 'RS256',
    use: 'sig',
  } as unknown as JWK;
  const now = Math.floor(Date.now() / 1000);

  it('accepts a valid weak-key token via the fallback (baseline — exercises the weak path)', async () => {
    const service = new JwksService();
    const token = signRs256({ kid: 'weak' }, { sub: 'u', iss: ISSUER, exp: now + 3600 }, privateKey);
    const res = await service.verifyTransparentToken(token, [
      { id: 'p', issuerUrl: ISSUER, jwks: { keys: [weakJwk] } },
    ]);
    expect(res.ok).toBe(true);
  });

  it('uses an RSA key of 1024 bits or more, and names the length of a shorter one in the log', async () => {
    const use = async (bits: number) => {
      const pair = generateKeyPairSync('rsa', { modulusLength: bits });
      const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'short', alg: 'RS256', use: 'sig' } as JWK;
      const warn = jest.fn();
      const service = new JwksService({ logger: { ...noopAuthLogger, warn } });
      const token = signRs256({ kid: 'short' }, { sub: 'u', iss: ISSUER, exp: now + 3600 }, pair.privateKey);
      const { ok } = await service.verifyTransparentToken(token, [
        { id: 'desk-idp', issuerUrl: ISSUER, jwks: { keys: [jwk] } },
      ]);
      const named = warn.mock.calls.some(([line]) => String(line).includes(`provider desk-idp has ${bits} bits`));
      return { ok, named };
    };

    expect(await use(1024)).toEqual({ ok: true, named: false });
    expect((await use(1016)).named).toBe(true);
  });

  it('rejects a weak-key token whose nbf is in the future (not-yet-valid)', async () => {
    const service = new JwksService();
    const token = signRs256({ kid: 'weak' }, { sub: 'u', iss: ISSUER, exp: now + 3600, nbf: now + 3600 }, privateKey);
    const res = await service.verifyTransparentToken(token, [
      { id: 'p', issuerUrl: ISSUER, jwks: { keys: [weakJwk] } },
    ]);
    expect(res.ok).toBe(false);
  });

  it('rejects a weak-key token that has no exp (#272)', async () => {
    const service = new JwksService();
    const token = signRs256({ kid: 'weak' }, { sub: 'u', iss: ISSUER }, privateKey);
    const res = await service.verifyTransparentToken(token, [
      { id: 'p', issuerUrl: ISSUER, jwks: { keys: [weakJwk] } },
    ]);
    expect(res.ok).toBe(false);
  });

  it('rejects a weak-key token in the second its exp names (exp is exclusive, as on the jose path)', async () => {
    const service = new JwksService();
    const frozenMs = (now + 60) * 1000 + 500;
    const token = signRs256({ kid: 'weak' }, { sub: 'u', iss: ISSUER, exp: now + 60 }, privateKey);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(frozenMs);
    try {
      const res = await service.verifyTransparentToken(token, [
        { id: 'p', issuerUrl: ISSUER, jwks: { keys: [weakJwk] } },
      ]);
      expect(res.ok).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  describe('a token under a short key', () => {
    const verify = (header: Record<string, unknown>, claims: Record<string, unknown> = {}, provider = {}) =>
      new JwksService().verifyTransparentToken(
        signRs256(header, { sub: 'u', iss: ISSUER, exp: now + 3600, ...claims }, privateKey),
        [{ id: 'p', issuerUrl: ISSUER, jwks: { keys: [weakJwk] }, ...provider }],
      );

    it('accepts an iss of issuerUrl or additionalIssuers, with or without a trailing slash', async () => {
      const additionalIssuers = ['https://second.example.com'];

      for (const iss of [ISSUER, `${ISSUER}/`, 'https://second.example.com']) {
        expect((await verify({ kid: 'weak' }, { iss }, { additionalIssuers })).ok).toBe(true);
      }
      for (const iss of [undefined, 'https://third.example.com']) {
        expect(await verify({ kid: 'weak' }, { iss }, { additionalIssuers })).toMatchObject({
          ok: false,
          failure: 'wrong_issuer',
        });
      }
    });

    it('accepts any iss when the provider opts out (verifyIssuer: false)', async () => {
      const answer = await verify({ kid: 'weak' }, { iss: 'https://third.example.com' }, { verifyIssuer: false });
      expect(answer.ok).toBe(true);
    });

    it('understands no header extension (RFC 7515 §4.1.11)', async () => {
      expect((await verify({ kid: 'weak', crit: ['b64'], b64: false })).ok).toBe(false);
    });

    it('verifies a token without kid when the key set has other keys too', async () => {
      const other = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'jwk' });
      const others = [
        { ...other, kid: 'pss', alg: 'PS256' },
        { ...other, kid: 'enc', use: 'enc' },
        { ...other, kid: 'ops', key_ops: ['encrypt'] },
      ];
      expect((await verify({}, {}, { jwks: { keys: [...others, weakJwk] } })).ok).toBe(true);
    });
  });
});
