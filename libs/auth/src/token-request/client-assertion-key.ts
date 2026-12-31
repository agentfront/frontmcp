import type { JWK } from 'jose';

import { loadJose } from '../jwks/jose.loader';
import { LocalTokenKeys } from '../jwks/local-token-keys';
import { CLIENT_ASSERTION_JWT_TYPE, type SignClientAssertion } from './client-assertion';

/** The private key one OAuth client signs its assertions with, when FrontMCP holds it. */
export class ClientAssertionKey {
  /** The algorithm of the key: its `alg`, else the usual one of its type (`RS256`, `ES256`, `EdDSA`, ...). */
  readonly algorithm: string;
  private readonly keys: LocalTokenKeys;
  private readonly keyId?: string;

  /**
   * @param key - A private RSA (2048 bits or more), EC or Ed25519 JWK
   * @param optionPath - The option that holds the key, which a `SigningKeyInvalidError` names
   */
  constructor(key: JWK, optionPath = 'clientKey') {
    this.keys = LocalTokenKeys.fromPrivateJwk(key, optionPath);
    this.algorithm = this.keys.alg;
    this.keyId = key.kid;
  }

  readonly sign: SignClientAssertion = async ({ issuer, clientId, issuedAt, expiresAt, jwtId }) => {
    const { SignJWT } = await loadJose();
    const kid = this.keyId;
    return new SignJWT({ jti: jwtId })
      .setProtectedHeader({ alg: this.algorithm, typ: CLIENT_ASSERTION_JWT_TYPE, ...(kid !== undefined && { kid }) })
      .setIssuer(clientId)
      .setSubject(clientId)
      .setAudience(issuer)
      .setIssuedAt(issuedAt)
      .setExpirationTime(expiresAt)
      .sign(await this.keys.signingKey());
  };
}
