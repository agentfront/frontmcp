import type { AuthProvidersVaultOptions } from '@frontmcp/auth';

/** One entry of `@FrontMcp({ authProvidersVault: { providers } })`. */
export type VaultProvider = NonNullable<AuthProvidersVaultOptions['providers']>[number];
