/** `ClientAssertionKey` signs the JWT a client authenticates with at one authorization server (RFC 7523, RFC 10070). */
import {
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  jwtVerify,
  type JWK,
} from 'jose';

import { verifyClientAssertion } from '../../cimd/cimd-client-assertion';
import { CLIENT_ASSERTION_JWT_TYPE, ClientAssertionKey } from '../client-assertion-key';

const ISSUER = 'https://auth.remote.example/tenant-1';

async function privateKey(alg: string, extra: Partial<JWK> = {}): Promise<{ key: JWK; publicKey: JWK }> {
  const pair = await generateKeyPair(alg, { extractable: true });
  const publicKey = { ...(await exportJWK(pair.publicKey)), ...extra };
  return { key: { ...(await exportJWK(pair.privateKey)), ...extra }, publicKey };
}

describe('ClientAssertionKey', () => {
  it('signs a typed assertion of the client for the issuer alone, valid for 60 seconds', async () => {
    const { key } = await privateKey('ES256', { kid: 'key-1' });

    const params = await new ClientAssertionKey(key).authenticationParams('help-desk', ISSUER);

    expect(params['client_assertion_type']).toBe('urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    const assertion = params['client_assertion'] ?? '';
    expect(decodeProtectedHeader(assertion)).toEqual({ alg: 'ES256', typ: CLIENT_ASSERTION_JWT_TYPE, kid: 'key-1' });
    const claims = decodeJwt(assertion);
    expect(claims).toEqual({
      iss: 'help-desk',
      sub: 'help-desk',
      aud: ISSUER,
      jti: expect.any(String),
      iat: expect.any(Number),
      exp: Number(claims.iat) + 60,
    });
    expect(Math.abs(Number(claims.iat) - Date.now() / 1000)).toBeLessThan(30);
  });

  it('signs a new assertion for each request', async () => {
    const { key } = await privateKey('ES256');
    const clientKey = new ClientAssertionKey(key);

    const [first, second] = [
      await clientKey.authenticationParams('help-desk', ISSUER),
      await clientKey.authenticationParams('help-desk', ISSUER),
    ];

    expect(decodeJwt(first['client_assertion'] ?? '').jti).not.toBe(decodeJwt(second['client_assertion'] ?? '').jti);
  });

  it.each(['RS256', 'PS256', 'ES256', 'ES384', 'EdDSA'])(
    'signs with a %s key what its public half verifies',
    async (alg) => {
      const { key, publicKey } = await privateKey(alg, { alg });

      const params = await new ClientAssertionKey(key).authenticationParams('help-desk', ISSUER);

      const keys = createLocalJWKSet({ keys: [publicKey] });
      const { protectedHeader } = await jwtVerify(params['client_assertion'] ?? '', keys, { audience: ISSUER });
      expect(protectedHeader.alg).toBe(alg);
      expect(protectedHeader.kid).toBeUndefined();
    },
  );

  it("passes this server's own check of client assertions", async () => {
    const { key, publicKey } = await privateKey('ES256', { kid: 'key-1' });
    const params = await new ClientAssertionKey(key).authenticationParams('help-desk', ISSUER);

    const checked = verifyClientAssertion({
      clientId: 'help-desk',
      type: params['client_assertion_type'],
      assertion: params['client_assertion'],
      audiences: [ISSUER],
      claimOnce: async () => true,
      keys: async () => ({ keys: [publicKey] }),
    });

    await expect(checked).resolves.toBeUndefined();
  });

  it('refuses a public, a symmetric and a short key, naming the option and no key material', async () => {
    const { key, publicKey } = await privateKey('ES256');
    const refusal = (jwk: JWK) => {
      try {
        new ClientAssertionKey(jwk, 'remoteAuth.clientKey');
        return 'accepted';
      } catch (error) {
        return (error as Error).message;
      }
    };

    expect(refusal(publicKey)).toMatch(/^remoteAuth\.clientKey is a public key/);
    expect(refusal({ kty: 'oct', k: 'c2VjcmV0LXNlY3JldC1zZWNyZXQ' })).toMatch(/^remoteAuth\.clientKey has kty "oct"/);
    expect(refusal({ ...key, alg: 'ES512' })).toMatch(/^remoteAuth\.clientKey has curve "P-256" and alg "ES512"/);
    expect(refusal({ ...key, use: 'enc' })).toMatch(/^remoteAuth\.clientKey has use "enc"/);
    expect(refusal({ ...key, alg: 'ES512' })).not.toContain(key.d);
  });

  it('says why a server cannot check its assertions', async () => {
    const { key } = await privateKey('ES256');
    const clientKey = new ClientAssertionKey(key);

    expect(clientKey.unsupportedBy({})).toBeUndefined();
    expect(
      clientKey.unsupportedBy({
        token_endpoint_auth_methods_supported: ['private_key_jwt'],
        token_endpoint_auth_signing_alg_values_supported: ['RS256', 'ES256'],
      }),
    ).toBeUndefined();
    expect(clientKey.unsupportedBy({ token_endpoint_auth_signing_alg_values_supported: [] })).toBeUndefined();
    expect(clientKey.unsupportedBy({ token_endpoint_auth_methods_supported: ['client_secret_basic'] })).toMatch(
      /private_key_jwt is not one of them/,
    );
    expect(clientKey.unsupportedBy({ token_endpoint_auth_signing_alg_values_supported: ['RS256'] })).toMatch(
      /does not list ES256/,
    );
  });
});
