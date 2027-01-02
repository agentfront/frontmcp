// The declarations use Node's types: a project whose tsconfig lists no `types` gets them through this (#1959)
/// <reference types="node" preserve="true" />
/**
 * @frontmcp/auth
 *
 * FrontMCP Auth - Authentication, session management, and credential vault.
 *
 * This library provides standalone authentication components that can be used
 * independently or as part of the @frontmcp/sdk.
 *
 * @example
 * ```typescript
 * import { JwksService, buildLoginPage, InMemoryAuthorizationVault } from '@frontmcp/auth';
 *
 * // Provider JWKS verification
 * const jwks = new JwksService();
 * const result = await jwks.verifyTransparentToken(token, [{ id: 'idp', issuerUrl: 'https://idp.example.com' }]);
 *
 * // Auth UI templates
 * const html = buildLoginPage({
 *   clientName: 'My App',
 *   scope: 'openid profile',
 *   pendingAuthId: 'abc123',
 *   callbackPath: '/oauth/callback',
 * });
 *
 * // Credential vault
 * const vault = new InMemoryAuthorizationVault();
 * const entry = await vault.create({
 *   userSub: 'user123',
 *   clientId: 'client456',
 * });
 * ```
 */

// ============================================
// JWKS Module
// ============================================
export {
  JwksService,
  LocalTokenKeys,
  publicKeySetOf,
  trimSlash,
  normalizeIssuer,
  decodeJwtPayloadSafe,
  isOwnServerToken,
  tokenVerifyFailureOf,
} from './jwks';
export type {
  JwksServiceOptions,
  LocalSigningKeyConfig,
  ProviderVerifyRef,
  TokenVerifyFailure,
  VerifyResult,
} from './jwks';

// ============================================
// UI Module
// ============================================
export {
  // Base Layout
  CDN,
  DEFAULT_THEME,
  baseLayout,
  createLayout,
  authLayout,
  centeredCardLayout,
  wideLayout,
  extraWideLayout,
  escapeHtml,
  BUILT_IN_AUTH_PAGE_CSP,
  INLINE_AUTH_PAGE_CSP,
  builtInAuthPageHeaders,
  // Templates
  buildConsentPage,
  buildIncrementalAuthPage,
  buildFederatedLoginPage,
  buildFederatedStepPage,
  buildToolConsentPage,
  buildClientApprovalPage,
  buildLoginPage,
  buildConnectPage,
  buildConnectSuccessPage,
  buildErrorPage,
  renderToHtml,
  // Local-login rendering helper (Checkpoint 3a)
  renderLocalLoginPage,
  toLoginExtraFields,
  withoutSecretFieldValues,
} from './ui';
export type {
  ThemeColors,
  ThemeFonts,
  ThemeConfig,
  BaseLayoutOptions,
  AppAuthCard,
  ProviderCard,
  FederatedStepView,
  ToolCard,
  LoginExtraField,
  ConsentHiddenField,
  ClientDetails,
} from './ui';

// ============================================
// Session Module
// ============================================
export {
  // OAuth Authorization Store
  InMemoryAuthorizationStore,
  RedisAuthorizationStore,
  StorageAuthorizationStore,
  sealPendingLogin,
  openPendingLogin,
  // Who named a stored grant's subject
  grantSubjectOf,
  providerNamesOtherIssuers,
  SIGNIN_BINDING_COOKIE_PREFIX,
  SIGNIN_BINDING_SECURE_COOKIE_PREFIX,
  SIGNIN_BINDING_MAX_AGE_SECONDS,
  createSigninBinding,
  signinBindingCookieName,
  signinBindingMatches,
  BROWSER_SIGNIN_COOKIE,
  BROWSER_SIGNIN_SECURE_COOKIE,
  BROWSER_SIGNIN_MAX_AGE_SECONDS,
  BROWSER_SIGNIN_MAX_USERS,
  browserSigninCookieName,
  browserSigninCookieValue,
  browserSignedInAs,
  connectPageOpensIn,
  readBrowserSignins,
  verifyPkce,
  generatePkceChallenge,
  isGrantRedeemedError,
  generateAuthorizationCode,
  generateRefreshTokenValue,
  familyOfRefreshToken,
  refreshTokenFamilyOfCode,
  reusedRefreshTokenFamily,
  replacedRefreshToken,
  RefreshTokenProof,
  buildCodeRecord,
  buildPendingRecord,
  keepAuthUiCsrf,
  buildRefreshTokenRecord,
  grantEndsAt,
  grantHasEnded,
  grantTimesOf,
  GRANT_MAX_AGE_MS,
  type GrantTimes,
  pkceChallengeSchema,
  authorizationCodeRecordSchema,
  // Credential schemas
  credentialTypeSchema,
  oauthCredentialSchema,
  apiKeyCredentialSchema,
  basicAuthCredentialSchema,
  bearerCredentialSchema,
  privateKeyCredentialSchema,
  mtlsCredentialSchema,
  customCredentialSchema,
  sshKeyCredentialSchema,
  serviceAccountCredentialSchema,
  pkceOAuthCredentialSchema,
  credentialSchema,
  // App credential schemas
  appCredentialSchema,
  vaultConsentRecordSchema,
  vaultFederatedRecordSchema,
  pendingIncrementalAuthSchema,
  authorizationVaultEntrySchema,
  // Vault implementations
  InMemoryAuthorizationVault,
  // Vault implementations (storage-backed - recommended)
  StorageAuthorizationVault,
  // Encrypted storage
  EncryptedTypedStorage,
  EncryptedStorageError,
  // Vault Encryption
  encryptedDataSchema,
  encryptedVaultEntrySchema,
  VaultEncryption,
  // Token Vault
  TokenVault,
  // Token Store (storage-backed)
  StorageTokenStore,
  // TypedStorage (re-exported from @frontmcp/utils)
  TypedStorage,
  // Crypto utilities (re-exported from @frontmcp/utils)
  hkdfSha256,
  encryptValue,
  decryptValue,
  encryptAesGcm,
  decryptAesGcm,
  // Utilities
  TinyTtlCache,
  // Who a token speaks for: a person, a machine or no one (#1363)
  authTimeOf,
  detectPrincipal,
  detectPrincipalForMode,
  isAuthPrincipal,
  PRINCIPAL_KIND_CLAIMS,
  reservePrincipalClaims,
  resolvePrincipal,
  // Transport Session
  transportProtocolSchema,
  sseTransportStateSchema,
  streamableHttpTransportStateSchema,
  statefulHttpTransportStateSchema,
  statelessHttpTransportStateSchema,
  legacySseTransportStateSchema,
  transportStateSchema,
  transportSessionSchema,
  sessionJwtPayloadSchema,
  encryptedBlobSchema,
  storedSessionSchema,
  redisConfigSchema,
  // Session Crypto
  signSession,
  verifySession,
  isSignedSession,
  verifyOrParseSession,
  // Session Rate Limiter
  SessionRateLimiter,
  defaultSessionRateLimiter,
  // Transport ID Generator
  TransportIdGenerator,
  // Session Utils
  isJwt,
  getTokenSignatureFingerprint,
  deriveTypedUser,
  anonymousCallerClaims,
  anonymousScopesOf,
  FILLED_IN_ISSUERS,
  IN_PROCESS_ISSUER,
  inProcessAuthInfo,
  extractBearerToken,
  getKey,
  encryptJson,
  decryptSessionJson,
  isCanonicalBase64url,
  isCanonicalSessionId,
  safeDecrypt,
  resetCachedKey,
  isSessionSecretConfigured,
  // Redis Session Store
  RedisSessionStore,
  // Upstash Session Store
  UpstashSessionStore,
  // Orchestrated Token Store
  InMemoryOrchestratedTokenStore,
  StorageOrchestratedTokenStore,
  // Federated Auth Session
  InMemoryFederatedAuthSessionStore,
  StorageFederatedAuthSessionStore,
  toSessionRecord,
  fromSessionRecord,
  createFederatedAuthSession,
  isSessionComplete,
  getNextProvider,
  completeCurrentProvider,
  startNextProvider,
  // Remembered Consent Store
  InMemoryConsentStore,
  StorageConsentStore,
  consentDestinationOf,
  consentRecordKey,
  consentRecordOwner,
  consentRecordUser,
  isConsentRecordOf,
  rememberedConsentUser,
  // Token-storage adapter factory
  createTokenStorageAdapter,
  isAdapterTokenStorage,
  isRedisTokenStorage,
  isSqliteTokenStorage,
  isPersistentTokenStorage,
  tokenStorageKeyHashSecret,
  // Encrypted Authorization Vault
  redisVaultEntrySchema,
  EncryptedRedisVault,
  createEncryptedVault,
  // Token Refresh
  toEpochSeconds,
  isSoonExpiring,
  isSoonExpiringProvider,
  tryJwtExp,
  // Session Credential Vault (Checkpoint 3b)
  SessionCredentialVault,
  vaultSecretFromEnv,
  type VaultSecretFromEnv,
  createSessionCredentialVault,
  // Credential resume-link signing
  signCredentialResumeToken,
  ConnectLinkGuard,
  CONNECT_LINK_MAX_ATTEMPTS,
  storageConnectLinkClaims,
  connectConfirmationCode,
  confirmationCodeMatches,
  type ConnectLinkClaims,
  type ConnectLinkRefusal,
  type ConnectLinkRef,
  connectAccountOf,
  CREDENTIAL_RESUME_KIND,
  verifyCredentialResumeToken,
  resumeOwnerOf,
  buildCredentialResumeUrl,
  DEFAULT_RESUME_TTL_MS,
  // Incremental-authorization ticket signing (GHSA-2c4g-9c8x-6m8g)
  signIncrementalAuthTicket,
  verifyIncrementalAuthTicket,
  openIncrementalAuthTicketProfile,
  incrementalAuthTicketOwner,
  DEFAULT_INCREMENTAL_TICKET_TTL_MS,
  // Credentials accessor (`this.credentials`)
  CREDENTIALS_ACCESSOR,
  CredentialsAccessorImpl,
  // Secure-store primitive (#470)
  EncryptedStorageSecureStoreBackend,
  SECURE_STORE_ACCESSOR,
  SecureStoreAccessorImpl,
  createSecureStore,
} from './session';
export type {
  // Anonymous / static-key caller claims
  AnonymousCallerClaimsOptions,
  InProcessAuthInfo,
  InProcessCaller,
  // The principal of a token, and a server's own resolver of it
  AuthPrincipal,
  PrincipalDetectionOptions,
  PrincipalKind,
  PrincipalResolver,
  WorkloadPrincipal,
  // OAuth Authorization Store types
  AuthorizationStore,
  PkceChallenge,
  AuthorizationCodeRecord,
  SubjectOrigin,
  GrantSubject,
  GrantSubjectPolicy,
  ProviderIssuers,
  ExistingGrant,
  PendingAuthorizationRecord,
  PendingLoginState,
  SigninBinding,
  SigninBindingCookieOptions,
  BrowserSignin,
  ConnectPageBrowser,
  RefreshTokenRecord,
  ConsentStateRecord,
  FederatedLoginStateRecord,
  CreateCodeRecordParams,
  CreatePendingRecordParams,
  CreateRefreshTokenRecordParams,
  StorageAuthorizationStoreOptions,
  RedisAuthorizationStoreOptions,
  AuthorizationKeyHashSecret,
  // Credential types
  CredentialType,
  OAuthCredential,
  ApiKeyCredential,
  BasicAuthCredential,
  BearerCredential,
  PrivateKeyCredential,
  MtlsCredential,
  CustomCredential,
  SshKeyCredential,
  ServiceAccountCredential,
  PkceOAuthCredential,
  Credential,
  AppCredential,
  VaultConsentRecord,
  VaultFederatedRecord,
  PendingIncrementalAuth,
  AuthorizationVaultEntry,
  AuthorizationVault,
  InMemoryAuthorizationVaultOptions,
  EncryptedData,
  VaultKeyDerivationClaims,
  VaultEncryptionConfig,
  EncryptedVaultEntry,
  VaultSensitiveData,
  EncBlob,
  VaultKey,
  SecretRecord,
  TokenStore,
  // Storage types
  TypedStorageOptions,
  TypedSetOptions,
  TypedSetEntry,
  EncryptedTypedStorageOptions,
  EncryptedSetOptions,
  EncryptedSetEntry,
  EncryptionKey,
  StoredEncryptedBlob,
  ClientKeyBinding,
  StorageTokenStoreOptions,
  StorageAuthorizationVaultOptions,
  ToolOwnerOf,
  // Crypto types (re-exported from @frontmcp/utils)
  EncryptedBlob,
  // Transport Session types
  TransportProtocol,
  SessionStorageMode,
  TransportSession,
  TransportState,
  SseTransportState,
  StreamableHttpTransportState,
  StatefulHttpTransportState,
  StatelessHttpTransportState,
  LegacySseTransportState,
  SessionJwtPayload,
  StoredSession,
  TransportEncryptedBlob,
  SessionStore,
  SessionStorageConfig,
  RedisConfig,
  SessionSecurityConfig,
  // Session types
  SessionMode,
  ProviderEmbedMode,
  SessionEncBlob,
  ProviderSnapshot,
  CreateSessionArgs,
  // Session Crypto types
  SignedSession,
  SessionSigningConfig,
  // Session Rate Limiter types
  SessionRateLimiterConfig,
  RateLimitResult,
  // Redis Session Store types
  RedisSessionStoreConfig,
  // Upstash Session Store types
  UpstashSessionConfig,
  // Orchestrated Token Store types
  InMemoryOrchestratedTokenStoreOptions,
  StorageOrchestratedTokenStoreOptions,
  StorageFederatedAuthSessionStoreOptions,
  // Federated Auth Session types
  ProviderPkce,
  ProviderTokens,
  ProviderUserInfo,
  CompletedProvider,
  FederatedAuthSession,
  FederatedAuthSessionRecord,
  FederatedAuthSessionStore,
  FederatedAuthSessionCreateParams,
  // Remembered Consent Store types
  ConsentStore,
  RememberedConsentRecord,
  StorageConsentStoreOptions,
  // Encrypted Authorization Vault types
  RedisVaultEntry,
  EncryptionContext,
  // Token Refresh types
  TokenRefreshCtx,
  TokenRefreshResult,
  TokenRefresher,
  // Session Credential Vault types (Checkpoint 3b)
  StoredCredential,
  SessionCredentialVaultOptions,
  CreateSessionCredentialVaultOptions,
  // Credential resume-link types
  CredentialResumePayload,
  // Incremental-authorization ticket types
  IncrementalAuthTicketPayload,
  // Credentials accessor types
  CredentialsAccessor,
  CredentialValue,
  CredentialNotConnected,
  CredentialConnected,
  RequireConnectResult,
  RequireConnectOptions,
  CredentialsAccessorDeps,
  // Secure-store primitive types (#470)
  SecureStoreBackend,
  SecureStoreScope,
  SecureStoreScopeRef,
  EncryptedStorageSecureStoreBackendOptions,
  SecureStoreAccessor,
  SecureStoreSetOptions,
  SecureStoreAccessorDeps,
  CreateSecureStoreOptions,
  ResolvedSecureStore,
  SecureStoreBackendKind,
} from './session';

// ============================================
// Authorization Module
// ============================================
export {
  // Types
  type AuthMode,
  type AuthUser,
  type AuthorizedTool,
  type AuthorizedPrompt,
  type LLMSafeAuthContext,
  type AppAuthorizationRecord,
  type ProgressiveAuthState,
  type AuthorizationCreateCtx,
  type Authorization,
  // Enums
  AppAuthState,
  // Schemas
  authModeSchema,
  authUserSchema,
  authorizedToolSchema,
  authorizedPromptSchema,
  llmSafeAuthContextSchema,
  appAuthStateSchema,
  appAuthorizationRecordSchema,
  progressiveAuthStateSchema,
  // Base class
  AuthorizationBase,
  // Mode-specific implementations
  PublicAuthorization,
  type PublicAuthorizationCreateCtx,
  TransparentAuthorization,
  type TransparentAuthorizationCreateCtx,
  type TransparentVerifiedPayload,
  OrchestratedAuthorization,
  type OrchestratedAuthorizationCreateCtx,
  type OrchestratedProviderState,
  type OrchestratedTokenStore,
  type TokenRefreshCallback,
  providerSignInProof,
  withRenewalLocks,
  PROVIDER_RENEWAL_TIMEOUT_MS,
  readIdToken,
  type ProviderSignIn,
  type ProviderSignInProof,
  // Orchestrated auth accessor
  type OrchestratedAuthAccessor,
  OrchestratedAuthAccessorAdapter,
  NullOrchestratedAuthAccessor,
  ORCHESTRATED_AUTH_ACCESSOR,
  // Local-AS Dynamic Client Registration registry (#462)
  DcrClientRegistry,
  CLIENT_PROOF_CLAIM,
  clientProofOf,
  clientSubjectOf,
  machineClientOf,
  type ClientProof,
  type MachineClientRef,
  clientRegistrationSchema,
  storedClientSchema,
  CLIENT_METADATA_LIMITS,
  type RegisteredClient,
  type PreRegisteredClientInput,
  type DcrRegistryConfig,
  type DcrClientStoreOptions,
  type PresentedClientSecret,
  clientAuthMethodToRecord,
  meetsRecordedClientAuth,
} from './authorization';

// ============================================
// Common Types
// ============================================
export type { AuthLogger } from './common';
export type { RawZodShape } from './common';
export type { SessionUser } from './common';

// Common JWT Types
export { jwkParametersSchema, jwkSchema, jsonWebKeySetSchema } from './common';
export type { JWKParameters, JWK, JSONWebKeySet } from './common';

// Common Session Types
export { aiPlatformTypeSchema, userClaimSchema, sessionIdPayloadSchema } from './common';
export type { TransportProtocolType, AIPlatformType, UserClaim, SessionIdPayload } from './common';

// ============================================
// Errors Module
// ============================================
export {
  AuthInternalError,
  EncryptionContextNotSetError,
  VaultLoadError,
  VaultNotFoundError,
  TokenNotAvailableError,
  TokenStoreRequiredError,
  NoProviderIdError,
  TokenLeakDetectedError,
  JwtSecretRequiredError,
  VaultSecretRequiredError,
  JwtSecretWeakError,
  SigningKeyInvalidError,
  SessionSecretRequiredError,
  CredentialProviderAlreadyRegisteredError,
  AuthProvidersNotConfiguredError,
  OrchestratedAuthNotAvailableError,
  EncryptionKeyNotConfiguredError,
  SessionIdEmptyError,
  ElicitationSecretRequiredError,
  ScopeDeniedError,
  InMemoryStoreRequiredError,
  OrchestratorJwksNotAvailableError,
  SecureStoreConfigError,
  AuthInvalidInputError,
  CredentialStorageError,
  CredentialChangeRefusedError,
  CredentialProviderFailedError,
  CredentialStoreUnavailableError,
  type CredentialFailureStage,
  type CredentialFailureSummary,
  type CredentialStoreOperation,
} from './errors';

// ============================================
// Options Module
// ============================================
export * from './options';
export * from './assertion-grants';
export * from './id-jag';
export type { IdJagSubjectTokenType } from './id-jag/id-jag.client';
export * from './token-request';
export * from './dpop';

// ============================================
// Consent Module
// ============================================
export {
  consentToolItemSchema,
  consentSelectionSchema,
  consentStateSchema,
  federatedProviderItemSchema,
  federatedLoginStateSchema,
  federatedSelectionSchema,
} from './consent';
export type {
  ConsentToolItem,
  ConsentSelection,
  ConsentState,
  FederatedProviderItem,
  FederatedLoginState,
  FederatedSelection,
} from './consent';

// ============================================
// Detection Module
// ============================================
export * from './detection';

// ============================================
// Machine ID Module — MOVED to @frontmcp/utils
// Import getMachineId/setMachineIdOverride from '@frontmcp/utils' directly.
// ============================================

// ============================================
// Utils Module
// ============================================
export {
  // WWW-Authenticate
  buildWwwAuthenticate,
  buildPrmUrl,
  buildUnauthorizedHeader,
  buildInvalidTokenHeader,
  buildInsufficientScopeHeader,
  buildInvalidRequestHeader,
  parseWwwAuthenticate,
  authChallengesOf,
  type AuthChallenge,
  // Audience Validation
  validateAudience,
  createAudienceValidator,
  deriveExpectedAudience,
  AudienceValidator,
  // Issuing server
  acceptsIssuingServer,
  ISSUING_SERVER_CLAIM,
  issuingServerClaim,
  type IssuingServerCheck,
  // Client assertion audiences (RFC 7523)
  clientAssertionAudiences,
  clientAssertionIssuers,
  mayNameTokenEndpoint,
  TOKEN_ENDPOINT_AUDIENCE_CLIENTS,
  type ClientAssertionAddress,
  type ClientAssertionAudiences,
  type ClientAssertionEndpoint,
  // Token requests
  authorizationDetailsRefusal,
  namesResource,
  readTokenRequestClient,
  requestedResources,
  resolveBasicClient,
  type BasicClient,
  type BasicClientCredentials,
  type BasicCredentialPair,
  type ClientParameters,
  type TokenRequestAuthentication,
  type TokenRequestRefusal,
  // Transparent token audiences
  ambiguousAudienceHosts,
  requestChosenAudienceHosts,
  type TransparentAudienceConfig,
  // Authorization ID
  deriveAuthorizationId,
  // Scope grants
  advertisedScopes,
  DEFAULT_ALLOWED_SCOPES,
  grantScopes,
  resourceScopesFor,
  scopesStillGranted,
  scopesFromClaims,
  // Redirect URIs
  isLoopbackRedirectUri,
  // Provider addresses
  providerAddressProblem,
  // Caller keys
  issuerSubjectKey,
  issuerTenantSubjectKey,
  subjectIssuerOf,
  // Subject identifiers (RFC 9493)
  issuerSubjectIdentifier,
  serverSubjectIdentifier,
  SUBJECT_ID_CLAIM,
  subjectIdIssuerOf,
  subjectIdOriginOf,
  type IssuerSubjectIdentifier,
  type OpaqueSubjectIdentifier,
  // Per-user store owners
  isQualifiedUser,
  isSameOwner,
  QUALIFIED_USER_FAMILY,
  qualifiedUser,
  secretFromEnv,
  subjectOfOwner,
  userStoreKeyPart,
  // Sign-in policy
  grantTimeClaims,
  grantTimesOfToken,
  isReservedJwtClaim,
  isUnverifiedEmail,
  signInClaimsOf,
  subjectFromProvider,
  subjectOfValue,
  typedProfile,
  verifiedProfile,
  type SignInProfile,
  type SubjectFromOptions,
  unforwardedTenantClaim,
  unverifiedLocalSignIn,
  type TenantForwardingOptions,
  type UnverifiedSignInOptions,
  checkIncrementalSignIn,
  incrementalAuthRequiresSignIn,
  isSameSubject,
  namesGrantToExpand,
  signInCanNameTicketUser,
  type IncrementalSignInOptions,
  type IncrementalSignInResult,
  type SignedInSubject,
  isOwnResource,
  signInIssuerOf,
  userStoreIssuerOf,
  type ServerSignInLayout,
  isPrincipalIdentity,
  principalIdentity,
  qualifiedSubject,
  type SubjectNaming,
  mayIssuerNameTenant,
  UNLISTED_TENANT_MESSAGE,
  type IssuerTenantOptions,
  type IssuerTenants,
  MAX_AUTHORIZE_PARAM_LENGTH,
  credentialUserOwner,
} from './utils';
export type {
  QualifiedUser,
  UserStoreOwner,
  BearerErrorCode,
  ResourceScopeOptions,
  WwwAuthenticateOptions,
  AudienceValidationResult,
  AudienceValidatorOptions,
} from './utils';

// ============================================
// Vault Module (Auth Providers Types)
// ============================================
export {
  // Types (re-exported)
  type CredentialScope,
  type LoadingStrategy,
  type GetCredentialOptions,
  type CredentialConnectionOptions,
  type ResolvedCredential,
  type CredentialFactoryContext,
  type CredentialFactory,
  type CredentialRefreshFn,
  type CredentialHeadersFn,
  type CredentialProviderConfig,
  type CredentialConnectConfig,
  type CredentialConnectResult,
  type AuthProviderMapping,
  type CredentialCacheEntry,
  type VaultStorageKey,
  type AuthProvidersVaultOptions,
  type AuthProvidersVaultKey,
  type AuthProvidersVaultStorage,
  type CredentialEventType,
  type CredentialEvent,
  type CredentialPrincipal,
  type CredentialChangeCaller,
  type CredentialChangeType,
  type CredentialChangeEvent,
  type CredentialChangeListener,
  type CredentialUseType,
  type CredentialUseEvent,
  type CredentialUseListener,
  type ConnectRefusalReason,
  type CredentialAuditOptions,
  type CredentialSource,
  type CredentialSourceListRequest,
  type CredentialSourceRequest,
  type CredentialRevokeReason,
  type CredentialRevokeContext,
  type CredentialRevokeFn,
  type CredentialRevokeRequest,
  type CredentialUpstreamRevoker,
  type CacheStats,
  // Schemas
  credentialScopeSchema,
  loadingStrategySchema,
  getCredentialOptionsSchema,
  credentialProviderConfigSchema,
  authProviderMappingSchema,
  authProvidersVaultOptionsSchema,
  authProvidersVaultStorageSchema,
  // Helpers
  extractCredentialExpiry,
  REDACTED_CREDENTIAL_VALUE,
  MIN_REDACTED_SECRET_LENGTH,
  redactedCredential,
  credentialSecretsOf,
  withRedactedSerialization,
  redactCredentialText,
  // Storage
  connectAuthProvidersVaultStorage,
  type ConnectedVaultStorage,
  // Cache
  CredentialCache,
  // Accessor
  type AuthProvidersAccessor,
  type AuthProvidersLifecycleAccessor,
  type CredentialOriginsSource,
  AUTH_PROVIDERS_ACCESSOR,
  AuthProvidersAccessorImpl,
  // Registry
  AuthProvidersRegistry,
  AUTH_PROVIDERS_REGISTRY,
  // Connections
  CREDENTIAL_CONNECTION_PATTERN,
  DEFAULT_CREDENTIAL_CONNECTION,
  credentialNameOf,
  isCredentialConnection,
  namedConnectionOf,
  parseCredentialName,
  // Upstream revocation
  createUpstreamRevoker,
  UPSTREAM_REVOKE_TIMEOUT_MS,
  type NormalizedProviderConfig,
  // Vault
  AuthProvidersVault,
  AUTH_PROVIDERS_VAULT,
  UNIDENTIFIED_SESSION_PREFIX,
  type AuthProvidersVaultStorageOptions,
  type CredentialVaultLock,
  // Credential Loaders
  EagerCredentialLoader,
  type EagerLoadResult,
  LazyCredentialLoader,
} from './vault';

// ============================================
// CIMD Module
// ============================================
export {
  // Logger
  type CimdLogger,
  noopLogger,
  // Types & Schemas
  clientMetadataDocumentSchema,
  cimdCacheConfigSchema,
  cimdSecurityConfigSchema,
  cimdNetworkConfigSchema,
  cimdConfigSchema,
  type ClientMetadataDocument,
  type ClientMetadataDocumentInput,
  type CimdCacheConfig,
  type CimdSecurityConfig,
  type CimdNetworkConfig,
  type CimdConfig,
  type CimdConfigInput,
  type CimdResolutionResult,
  // Errors
  CimdError,
  InvalidClientIdUrlError,
  CimdFetchError,
  CimdValidationError,
  CimdClientIdMismatchError,
  CimdSecurityError,
  RedirectUriMismatchError,
  CimdResponseTooLargeError,
  CimdDisabledError,
  CimdClientAssertionError,
  type ClientAssertionRefusal,
  // Client authentication (private_key_jwt)
  CLIENT_ASSERTION_TYPE_JWT_BEARER,
  CLIENT_ASSERTION_SIGNING_ALGORITHMS,
  MAX_CLIENT_ASSERTION_LIFETIME_SECONDS,
  verifyClientAssertion,
  type ClientAssertionInput,
  type ClientAssertionCheck,
  type VerifiedClientAssertion,
  // Validator
  isCimdClientId,
  validateClientIdUrl,
  checkSsrfProtection,
  hasOnlyLocalhostRedirectUris,
  fetchHasOwnDispatcher,
  // Cache
  InMemoryCimdCache,
  extractCacheHeaders,
  parseCacheHeaders,
  type CimdCacheEntry,
  type CacheableHeaders,
  // Service
  CimdService,
} from './cimd';

// ============================================
// Upstream Client Registration Module
// ============================================
export { resolveUpstreamClient, UpstreamClientRegistrationError } from './upstream';
export type { UpstreamClient, UpstreamClientRegistrationOptions } from './upstream';

// ============================================
// Auth Context Module
// ============================================
export { FrontMcpAuthContextImpl, buildAuthContext } from './context';
export type { FrontMcpAuthContext, FrontMcpAuthUser, AuthContextSourceInfo } from './context';

// ============================================
// Authorities Module (RBAC/ABAC/ReBAC)
// ============================================
export * from './authorities';

// ============================================
// Fetch Credential Middleware Module
// ============================================
export {
  FetchCredentialMiddleware,
  providerHeadersCredentials,
  isFrontMcpCredentials,
  bearerApplier,
  basicApplier,
  headerApplier,
  queryApplier,
  isCredentialOriginAllowed,
  CredentialOriginNotAllowedError,
} from './fetch';
export type {
  FetchCredentialApplier,
  TokenAccessor,
  CredentialApplier,
  CredentialDestinationRules,
  FrontMcpCredentials,
  FrontMcpFetchInit,
} from './fetch';

// ============================================
// People Auth Module (sign-in for a server's own pages)
// ============================================
export {
  LoopbackTokenAuth,
  PEOPLE_SESSION_COOKIE,
  peopleAuthOptionsSchema,
  peopleSessionCookie,
  StoredLoopbackTokenAuth,
} from './people';
export type {
  LoopbackTokenPeopleAuthOptions,
  PeopleAuthOption,
  PeopleAuthOptions,
  PeopleCodeIssue,
  PeopleSession,
  PeopleSessionCookie,
  PeopleSessionIssue,
  PeopleSessionPersistence,
  PeopleSignInCode,
  PeopleSignInRefusal,
  PeopleSignInStore,
  PeopleStartupToken,
} from './people';

// ============================================
// Shared Local Server Identity Module
// ============================================
export {
  createSharedServerNonce,
  createSharedServerSecret,
  deriveSharedServerKeys,
  isSharedServerNonce,
  proveSharedServerIdentity,
  verifySharedServerIdentity,
} from './shared-server';
export type { SharedServerIdentityStatement, SharedServerKeys } from './shared-server';
