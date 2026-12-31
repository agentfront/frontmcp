import { secretFromEnv } from '@frontmcp/utils';

/** The secret stored credentials are keyed with, as the environment gives it. */
export interface VaultSecretFromEnv {
  /** `VAULT_SECRET`, else `JWT_SECRET`; a value that is empty or only whitespace counts as unset. */
  secret: string | undefined;
  /** `VAULT_SECRET` is set but empty or only whitespace, so it was skipped. */
  blankVaultSecret: boolean;
}

export function vaultSecretFromEnv(): VaultSecretFromEnv {
  // An edge runtime has a process.env that `getEnv()` leaves alone, and a page has no process
  const vaultSecret = globalThis.process?.env?.['VAULT_SECRET'];
  return {
    secret: secretFromEnv('VAULT_SECRET') ?? secretFromEnv('JWT_SECRET'),
    blankVaultSecret: vaultSecret !== undefined && vaultSecret.trim().length === 0,
  };
}
