import { secretFromEnv } from '@frontmcp/utils';

/** RFC 7518, section 3.2: a key for HS256 is at least as long as the SHA-256 output. */
export const MIN_HS256_SECRET_BYTES = 32;

/** Whether HS256 takes no key as short as `secret`. */
export function isShortForHs256(secret: string): boolean {
  return new TextEncoder().encode(secret).length < MIN_HS256_SECRET_BYTES;
}

export interface SigningSecret {
  secret: string;
  source: 'VAULT_SECRET' | 'JWT_SECRET';
}

/**
 * The secret of what a server signs besides its tokens, for every instance the same: `VAULT_SECRET`, else `JWT_SECRET`
 * when it is long enough for a token too. Undefined without one: the key is then a random one of the process.
 */
export function signingSecretFromEnv(): SigningSecret | undefined {
  const vaultSecret = secretFromEnv('VAULT_SECRET');
  if (vaultSecret) return { secret: vaultSecret, source: 'VAULT_SECRET' };
  const jwtSecret = secretFromEnv('JWT_SECRET');
  return jwtSecret && !isShortForHs256(jwtSecret) ? { secret: jwtSecret, source: 'JWT_SECRET' } : undefined;
}

/** Whether {@link signingSecretFromEnv} passes over a `JWT_SECRET` that is set, as it is too short. */
export function isJwtSecretPassedOver(): boolean {
  return signingSecretFromEnv() === undefined && secretFromEnv('JWT_SECRET') !== undefined;
}
