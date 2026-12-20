/**
 * Vault Module
 *
 * Types and utilities for credential management and auth provider integration.
 */

// Types
export type {
  CredentialScope,
  LoadingStrategy,
  GetCredentialOptions,
  CredentialConnectionOptions,
  ResolvedCredential,
  CredentialFactoryContext,
  CredentialFactory,
  CredentialRefreshFn,
  CredentialHeadersFn,
  CredentialProviderConfig,
  CredentialConnectConfig,
  CredentialConnectResult,
  AuthProviderMapping,
  CredentialCacheEntry,
  VaultStorageKey,
  AuthProvidersVaultOptions,
  AuthProvidersVaultKey,
  AuthProvidersVaultStorage,
  CredentialEventType,
  CredentialEvent,
  CredentialPrincipal,
  CredentialChangeCaller,
  CredentialChangeType,
  CredentialChangeEvent,
  CredentialChangeListener,
  CredentialUseType,
  CredentialUseEvent,
  CredentialUseListener,
  ConnectRefusalReason,
  CredentialAuditOptions,
  CredentialSource,
  CredentialSourceListRequest,
  CredentialSourceRequest,
  CredentialRevokeReason,
  CredentialRevokeContext,
  CredentialRevokeFn,
  CredentialRevokeRequest,
  CredentialUpstreamRevoker,
} from './auth-providers.types';

// Schemas
export {
  credentialScopeSchema,
  loadingStrategySchema,
  getCredentialOptionsSchema,
  credentialProviderConfigSchema,
  authProviderMappingSchema,
  authProvidersVaultOptionsSchema,
} from './auth-providers.types';

// Storage
export {
  authProvidersVaultStorageSchema,
  connectAuthProvidersVaultStorage,
  type ConnectedVaultStorage,
} from './auth-providers.storage';

// Helpers
export { extractCredentialExpiry } from './credential-helpers';
export {
  REDACTED_CREDENTIAL_VALUE,
  MIN_REDACTED_SECRET_LENGTH,
  redactedCredential,
  credentialSecretForms,
  credentialSecretsOf,
  withRedactedSerialization,
  redactCredentialText,
} from './credential-secrets';

// Cache
export { CredentialCache, type CacheStats } from './credential-cache';

// Accessor
export type {
  AuthProvidersAccessor,
  AuthProvidersLifecycleAccessor,
  CredentialOriginsSource,
} from './auth-providers.accessor';
export { AUTH_PROVIDERS_ACCESSOR } from './auth-providers.accessor';
export { AuthProvidersAccessorImpl } from './auth-providers.accessor.impl';

// Registry
export { AuthProvidersRegistry, AUTH_PROVIDERS_REGISTRY } from './auth-providers.registry';
export type { NormalizedProviderConfig } from './auth-providers.registry';

// Vault
export {
  AuthProvidersVault,
  AUTH_PROVIDERS_VAULT,
  UNIDENTIFIED_SESSION_PREFIX,
  type AuthProvidersVaultStorageOptions,
  type CredentialVaultLock,
} from './auth-providers.vault';
export { credentialUserOwner } from '../utils/credential-user-owner';

// Connections: several credentials of one caller and provider
export {
  CREDENTIAL_CONNECTION_PATTERN,
  DEFAULT_CREDENTIAL_CONNECTION,
  credentialNameOf,
  isCredentialConnection,
  namedConnectionOf,
  parseCredentialName,
} from './credential-connection';

// Upstream revocation (the providers' onRevoke)
export { createUpstreamRevoker, UPSTREAM_REVOKE_TIMEOUT_MS } from './credential-upstream-revoke';

// Credential Loaders
export { EagerCredentialLoader } from './credential-loaders/eager-loader';
export type { EagerLoadResult } from './credential-loaders/eager-loader';
export { LazyCredentialLoader } from './credential-loaders/lazy-loader';
