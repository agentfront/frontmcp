import { type AuthProvidersVaultOptions } from '@frontmcp/auth';
import { secretFromEnv } from '@frontmcp/utils';

/** RFC 7518 §3.2 — HS256 requires a key at least as long as the SHA-256 output. */
export const MIN_HS256_SECRET_BYTES = 32;

/** Whether `JWT_SECRET` stands in for an unset `VAULT_SECRET` with fewer than 32 bytes. */
export function standsInWithShortJwtSecret(): boolean {
  if (typeof process === 'undefined') return false;
  const jwtSecret = secretFromEnv('VAULT_SECRET') ? undefined : secretFromEnv('JWT_SECRET');
  return jwtSecret !== undefined && new TextEncoder().encode(jwtSecret).length < MIN_HS256_SECRET_BYTES;
}

/** `VAULT_SECRET_PREVIOUS` is a list, so a secret with a comma is no entry of it. */
export const KEYS_FOR_A_SECRET_WITH_A_COMMA =
  'If JWT_SECRET contains a comma, set authProvidersVault.keys instead: the new secret first, then the value of JWT_SECRET.';

const KEEPS_STORED_CREDENTIALS =
  'Set VAULT_SECRET_PREVIOUS to the value of JWT_SECRET with it: without that, the stored credentials cannot be read ' +
  `any more, and their users connect again. ${KEYS_FOR_A_SECRET_WITH_A_COMMA}`;

let noted = false;

/** Say once what a server whose sign-in mode does not check `JWT_SECRET` uses a short one for, and what 2.0 does. */
export function warnIfJwtSecretIsShort(
  logger: { warn(message: string): void },
  vault: AuthProvidersVaultOptions | undefined,
): void {
  if (noted || !standsInWithShortJwtSecret()) return;
  noted = true;
  const enabledVault = vault?.enabled === false ? undefined : vault;
  const signsLinks = enabledVault?.providers?.some((provider) => provider.connect);
  const storage = enabledVault?.keys?.length ? undefined : enabledVault?.storage;
  const encryptsCredentials = storage !== undefined && storage !== 'memory';
  const uses = [
    'signs requestState (elicit/sample)',
    ...(signsLinks ? ['signs connect links'] : []),
    ...(encryptsCredentials ? ['encrypts the credentials in authProvidersVault.storage'] : []),
  ];
  logger.warn(
    `JWT_SECRET is under ${MIN_HS256_SECRET_BYTES} bytes, and without a VAULT_SECRET this server ${uses.join(', ')} ` +
      'with it. 2.0 does not use it for that. Set VAULT_SECRET to a long value (openssl rand -hex 32), the same on ' +
      `every instance${encryptsCredentials ? `. ${KEEPS_STORED_CREDENTIALS}` : '.'}`,
  );
}

/** Reset the one-time warning. Test-only. @internal */
export function resetShortJwtSecretWarning(): void {
  noted = false;
}
