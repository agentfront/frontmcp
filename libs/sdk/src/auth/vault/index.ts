// auth/vault/index.ts

// SDK-specific DI token for CredentialCache
export { CREDENTIAL_CACHE } from './credential-cache';

// Providers (DI)
export {
  type AuthProvidersVaultStore,
  createAuthProvidersProviders,
  isAuthProvidersEnabled,
  LAZY_CREDENTIAL_LOADER,
  registerAuthProvidersVault,
} from './auth-providers.providers';

// Credential changes
export { CREDENTIAL_CHANGES, CredentialChanges } from './credential-changes';

// Connect pages of user providers
export { AUTH_PROVIDERS_CONNECT, AuthProvidersConnect, type AuthProvidersConnectLink } from './auth-providers.connect';
