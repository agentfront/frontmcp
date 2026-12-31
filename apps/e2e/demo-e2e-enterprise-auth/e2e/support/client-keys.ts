import { randomUUID } from 'node:crypto';

import { exportJWK, exportPKCS8, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

export const CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

/** A client's key pair, made at run time. */
export interface ClientKey {
  alg: string;
  key: CryptoKey;
  pem: string;
  privateJwk: JWK;
  publicJwk: JWK;
}

export async function newClientKey(alg = 'ES256'): Promise<ClientKey> {
  const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true });
  const names = { kid: randomUUID(), alg };
  return {
    alg,
    key: privateKey,
    pem: await exportPKCS8(privateKey),
    privateJwk: { ...(await exportJWK(privateKey)), ...names },
    publicJwk: { ...(await exportJWK(publicKey)), ...names, use: 'sig' },
  };
}

/** A client assertion for `audience`, as RFC 10070 shows it, made at `issuedAt`. */
export function clientAssertion(
  { key, alg, publicJwk }: ClientKey,
  clientId: string,
  audience: string | string[],
  typ: string | undefined = 'client-authentication+jwt',
  issuedAt = new Date(),
): Promise<string> {
  const seconds = Math.floor(issuedAt.getTime() / 1000);
  return new SignJWT({ iss: clientId, sub: clientId, aud: audience, jti: randomUUID() })
    .setProtectedHeader({ alg, kid: publicJwk.kid, typ })
    .setIssuedAt(seconds)
    .setExpirationTime(seconds + 60)
    .sign(key);
}

/** The body parameters of a client that authenticates with an assertion. */
export function assertionForm(assertion: string): Record<string, string> {
  return { client_assertion_type: CLIENT_ASSERTION_TYPE, client_assertion: assertion };
}
