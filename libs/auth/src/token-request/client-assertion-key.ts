/**
 * The client half of `private_key_jwt` (RFC 7523 section 2.2, RFC 10070 section 4): this process authenticates at an
 * authorization server's token endpoint with a short-lived JWT it signs, instead of a client secret.
 */
import type { JWK } from 'jose';

import { randomUUID } from '@frontmcp/utils';

import { CLIENT_ASSERTION_TYPE_JWT_BEARER } from '../cimd/cimd-client-assertion';
import { loadJose } from '../jwks/jose.loader';
import { LocalTokenKeys } from '../jwks/local-token-keys';

/** The `typ` of a client assertion (RFC 10070 section 4). */
export const CLIENT_ASSERTION_JWT_TYPE = 'client-authentication+jwt';

/** How long an assertion this client signs is valid, in seconds. */
export const SENT_CLIENT_ASSERTION_LIFETIME_SECONDS = 60;

/** What an authorization server's metadata says about how a client authenticates at its token endpoint (RFC 8414). */
export interface TokenEndpointAuthMetadata {
  token_endpoint_auth_methods_supported?: unknown;
  token_endpoint_auth_signing_alg_values_supported?: unknown;
}

/** The private key one OAuth client signs its assertions with. */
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

  /** Why the server with this metadata cannot check this key's assertions, or undefined. */
  unsupportedBy(metadata: TokenEndpointAuthMetadata): string | undefined {
    const methods = metadata.token_endpoint_auth_methods_supported;
    if (Array.isArray(methods) && !methods.includes('private_key_jwt')) {
      return 'lists the client authentication methods it supports, and private_key_jwt is not one of them';
    }
    const algorithms = metadata.token_endpoint_auth_signing_alg_values_supported;
    if (Array.isArray(algorithms) && algorithms.length > 0 && !algorithms.includes(this.algorithm)) {
      return `does not list ${this.algorithm}, the algorithm of the client key, for client assertions`;
    }
    return undefined;
  }

  /**
   * The form parameters that authenticate `clientId` in one token request. Each call signs a new assertion, so a
   * repeated request never carries the one before.
   *
   * @param audience - The authorization server's issuer, exactly as its metadata names it
   */
  async authenticationParams(clientId: string, audience: string): Promise<Record<string, string>> {
    const { SignJWT } = await loadJose();
    const issuedAt = Math.floor(Date.now() / 1000);
    const assertion = await new SignJWT({ jti: randomUUID() })
      .setProtectedHeader({
        alg: this.algorithm,
        typ: CLIENT_ASSERTION_JWT_TYPE,
        ...(this.keyId !== undefined && { kid: this.keyId }),
      })
      .setIssuer(clientId)
      .setSubject(clientId)
      .setAudience(audience)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + SENT_CLIENT_ASSERTION_LIFETIME_SECONDS)
      .sign(await this.keys.signingKey());
    return { client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER, client_assertion: assertion };
  }
}
