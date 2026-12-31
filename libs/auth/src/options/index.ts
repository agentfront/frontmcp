// options/index.ts
// Barrel export for auth options

// ============================================
// EXPLICIT INTERFACES (for better autocomplete)
// ============================================
export type {
  PublicAccessConfig,
  LocalSigningConfig,
  ProviderConfig,
  RemoteProviderConfig,
  TokenStorageConfig,
  TokenStorageSqliteConfig,
  // Secure store config (#470)
  SecureStoreConfig,
  SecureStoreScope as SecureStoreScopeType,
  SecureStoreEncryptionConfig,
  SecureStoreCustomBackend,
  TokenRefreshConfig,
  SkippedAppBehavior,
  ConsentConfig,
  FederatedAuthConfig,
  IncrementalAuthConfig,
  ConnectLinkConfig,
  ClientAssertionsConfig,
  UpstreamProviderOptions,
  // Local-AS Dynamic Client Registration config (#462)
  LocalDcrConfig,
  LocalDcrClient,
  PublicAuthOptionsInterface,
  StaticAuthOptionsInterface,
  TransparentAuthOptionsInterface,
  TransparentResourceMetadataOptions,
  LocalAuthOptionsInterface,
  RemoteAuthOptionsInterface,
  LocalOrRemoteAuthOptionsInterface,
  AuthOptionsInterface,
  AuthMode,
  // Local login customization + authenticate() (Checkpoint 3a)
  LoginFieldConfig,
  LoginSubjectConfig,
  LoginConfig,
  LoginRenderContext,
  AuthenticateInput,
  AuthenticateContext,
  AuthenticateCredential,
  AuthenticateSuccess,
  AuthenticateFailure,
  AuthenticateResult,
  AuthenticateFn,
  // Custom auth-UI slots + extras (#469, map form)
  AuthSlot,
  AuthUiMap,
  AuthExtraContext,
  AuthExtraResult,
  AuthExtraHandler,
  AuthExtrasMap,
  StdioIdentityClaims,
  StdioIdentityResolver,
  StdioIdentityOptions,
  DpopOptions,
} from './interfaces';

// ============================================
// SHARED SCHEMAS & TYPES
// ============================================
export {
  publicAccessConfigSchema,
  localSigningConfigSchema,
  providerConfigSchema,
  remoteProviderConfigSchema,
  flatRemoteProviderFields,
  tokenStorageConfigSchema,
  tokenStorageSqliteSchema,
  // Secure store schemas (#470)
  secureStoreConfigSchema,
  secureStoreScopeSchema,
  secureStoreEncryptionSchema,
  secureStoreCustomBackendSchema,
  tokenRefreshConfigSchema,
  skippedAppBehaviorSchema,
  consentConfigSchema,
  federatedAuthConfigSchema,
  incrementalAuthConfigSchema,
  connectLinkConfigSchema,
  upstreamProviderSchema,
  localDcrClientSchema,
  localDcrConfigSchema,
  stdioIdentitySchema,
  assertionGrantsConfigSchema,
  clientAssertionsConfigSchema,
  dpopConfigSchema,
} from './shared.schemas';

export type {
  PublicAccessConfig as PublicAccessConfigZod,
  PublicAccessConfigInput,
  LocalSigningConfig as LocalSigningConfigZod,
  LocalSigningConfigInput,
  ProviderConfig as ProviderConfigZod,
  ProviderConfigInput,
  RemoteProviderConfig as RemoteProviderConfigZod,
  RemoteProviderConfigInput,
  TokenStorageConfig as TokenStorageConfigZod,
  TokenStorageConfigInput,
  // Secure store schema-inferred types (#470)
  SecureStoreConfig as SecureStoreConfigZod,
  SecureStoreConfigInput,
  SecureStoreScope as SecureStoreScopeZod,
  SecureStoreEncryptionConfig as SecureStoreEncryptionConfigZod,
  TokenRefreshConfig as TokenRefreshConfigZod,
  TokenRefreshConfigInput,
  SkippedAppBehavior as SkippedAppBehaviorZod,
  ConsentConfig as ConsentConfigZod,
  ConsentConfigInput,
  FederatedAuthConfig as FederatedAuthConfigZod,
  FederatedAuthConfigInput,
  IncrementalAuthConfig as IncrementalAuthConfigZod,
  IncrementalAuthConfigInput,
  UpstreamProviderOptions as UpstreamProviderOptionsZod,
  UpstreamProviderOptionsInput,
  LocalDcrClientConfig as LocalDcrClientConfigZod,
  LocalDcrClientConfigInput,
  LocalDcrConfig as LocalDcrConfigZod,
  LocalDcrConfigInput,
  RedisConfig,
} from './shared.schemas';

// ============================================
// PUBLIC MODE SCHEMA
// ============================================
export { publicAuthOptionsSchema } from './public.schema';
export type { PublicAuthOptions, PublicAuthOptionsInput } from './public.schema';

// ============================================
// STATIC MODE SCHEMA (#544)
// ============================================
export { staticAuthOptionsSchema } from './static.schema';
export type { StaticAuthOptions, StaticAuthOptionsInput } from './static.schema';

// ============================================
// TRANSPARENT MODE SCHEMA
// ============================================
export { transparentAuthOptionsSchema } from './transparent.schema';
export type { TransparentAuthOptions, TransparentAuthOptionsInput } from './transparent.schema';

// ============================================
// LOCAL / REMOTE MODE SCHEMAS
// ============================================
export {
  localAuthSchema,
  remoteAuthSchema,
  // Local login customization + authenticate() schemas (Checkpoint 3a)
  loginConfigSchema,
  authenticateFnSchema,
} from './orchestrated.schema';
export type {
  LocalAuthOptions,
  LocalAuthOptionsInput,
  RemoteAuthOptions,
  RemoteAuthOptionsInput,
  LocalOrRemoteAuthOptions,
  LocalOrRemoteAuthOptionsInput,
} from './orchestrated.schema';

// ============================================
// UNIFIED AUTH SCHEMA
// ============================================
export { authOptionsSchema } from './schema';
export type { AuthOptions, AuthOptionsInput, AuthMode as AuthModeZod } from './schema';

// ============================================
// APP-LEVEL AUTH SCHEMA
// ============================================
export { appAuthOptionsSchema } from './app-auth.schema';
export type { AppAuthOptions, AppAuthOptionsInput } from './app-auth.schema';

// ============================================
// UTILITY FUNCTIONS
// ============================================
export {
  parseAuthOptions,
  isPublicMode,
  isStaticMode,
  isTransparentMode,
  isLocalMode,
  isRemoteMode,
  isOrchestratedMode,
  requiresSignedInBrowser,
  asksForConnectCode,
  isOrchestratedLocal,
  isOrchestratedRemote,
  allowsPublicAccess,
  admitsAnonymousCallers,
  discoversRemoteEndpoints,
  publicAccessResourcesOf,
} from './utils';
