import { getEnv } from '@frontmcp/utils';

/** The secret stored credentials are keyed with, as the environment gives it. */
export interface VaultSecretFromEnv {
  /** `VAULT_SECRET`, else `JWT_SECRET`; a value that is empty or only whitespace counts as unset. */
  secret: string | undefined;
  /** `VAULT_SECRET` is set but empty or only whitespace, so it was skipped. */
  blankVaultSecret: boolean;
}

export function vaultSecretFromEnv(): VaultSecretFromEnv {
  const vaultSecret = getEnv('VAULT_SECRET');
  const secret = [vaultSecret, getEnv('JWT_SECRET')].find((value): value is string => !!value?.trim());
  return { secret, blankVaultSecret: vaultSecret !== undefined && !vaultSecret.trim() };
}
