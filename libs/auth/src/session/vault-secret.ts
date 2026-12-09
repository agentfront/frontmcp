import { getEnv } from '@frontmcp/utils';

import { secretFromEnv } from '../utils/secret-env';

/** The secret stored credentials are keyed with, as the environment gives it. */
export interface VaultSecretFromEnv {
  /** `VAULT_SECRET`, else `JWT_SECRET`; a value that is empty or only whitespace counts as unset. */
  secret: string | undefined;
  /** `VAULT_SECRET` is set but empty or only whitespace, so it was skipped. */
  blankVaultSecret: boolean;
}

export function vaultSecretFromEnv(): VaultSecretFromEnv {
  const vaultSecret = getEnv('VAULT_SECRET');
  return {
    secret: secretFromEnv('VAULT_SECRET') ?? secretFromEnv('JWT_SECRET'),
    blankVaultSecret: vaultSecret !== undefined && vaultSecret.trim().length === 0,
  };
}
