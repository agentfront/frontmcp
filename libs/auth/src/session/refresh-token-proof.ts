import { base64urlEncode, hkdfSha256, hmacSha256, isProduction, randomBytes, timingSafeEqual } from '@frontmcp/utils';

import { type AuthorizationKeyHashSecret } from './authorization-row-names';

const encoder = new TextEncoder();
const HKDF_SALT = encoder.encode('frontmcp-authorization-store-v1');
const HKDF_INFO = encoder.encode('refresh-token-proof');

/**
 * Ends each refresh token of a store with a proof, `<familyId>.<random>.<proof>`: a keyed hash of what is before it, the
 * client and the server. So a store knows a token it issued, and to which client, after the token's row is gone too.
 *
 * The key is derived from the store's secret, and is the same on every instance that has it. Without a secret it is
 * random: then a store knows the tokens it issued itself, until its process stops, and `sharedStore`, the name of a store
 * whose rows outlive that, says so in production.
 */
export class RefreshTokenProof {
  private readonly key: Uint8Array;

  constructor(
    secret?: AuthorizationKeyHashSecret,
    private readonly serverName?: string,
    sharedStore?: string,
  ) {
    const material = typeof secret === 'string' ? encoder.encode(secret) : secret;
    const hasSecret = !!material && material.length > 0;
    this.key = hasSecret ? hkdfSha256(material, HKDF_SALT, HKDF_INFO, 32) : randomBytes(32);
    if (!hasSecret && sharedStore && isProduction()) {
      console.warn(
        `[${sharedStore}] No keyHashSecret is set, so refresh tokens are proven with a random key of this process. After a ` +
          'restart, or on another instance, a replaced refresh token whose row has expired no longer ends its sign-in. ' +
          'Set keyHashSecret to the same secret on every instance.',
      );
    }
  }

  /** `token` with the proof that this store issued it to `clientId`. */
  addTo(token: string, clientId: string): string {
    return `${token}.${this.proofOf(token, clientId)}`;
  }

  /** Whether this store issued `token` to `clientId`. */
  isIssued(token: string, clientId: string): boolean {
    const dot = token.lastIndexOf('.');
    if (dot < 0) return false;
    const expected = encoder.encode(this.proofOf(token.slice(0, dot), clientId));
    const presented = encoder.encode(token.slice(dot + 1));
    return presented.length === expected.length && timingSafeEqual(presented, expected);
  }

  private proofOf(token: string, clientId: string): string {
    const proven = JSON.stringify([token, clientId, this.serverName ?? null]);
    return base64urlEncode(hmacSha256(this.key, encoder.encode(proven)));
  }
}
