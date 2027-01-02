/**
 * Session Module
 *
 * Provides session management, credential storage, and encryption.
 */

// OAuth Authorization Store
export {
  // Classes
  InMemoryAuthorizationStore,
  RedisAuthorizationStore,
  // Functions
  verifyPkce,
  generatePkceChallenge,
  isGrantRedeemedError,
  // Record builders (pure, backend-agnostic)
  generateAuthorizationCode,
  generateRefreshTokenValue,
  familyOfRefreshToken,
  refreshTokenFamilyOfCode,
  reusedRefreshTokenFamily,
  replacedRefreshToken,
  buildCodeRecord,
  buildPendingRecord,
  keepAuthUiCsrf,
  buildRefreshTokenRecord,
  AUTH_CODE_TTL_MS,
  PENDING_AUTH_TTL_MS,
  REFRESH_TOKEN_TTL_MS,
  // Schemas
  pkceChallengeSchema,
  authorizationCodeRecordSchema,
} from './authorization.store';
export { RefreshTokenProof } from './refresh-token-proof';
export { GRANT_MAX_AGE_MS, grantEndsAt, grantHasEnded, grantTimesOf, type GrantTimes } from './grant-times';
export type {
  // Interfaces
  AuthorizationStore,
  PkceChallenge,
  AuthorizationCodeRecord,
  SubjectOrigin,
  ExistingGrant,
  PendingAuthorizationRecord,
  RefreshTokenRecord,
  ConsentStateRecord,
  FederatedLoginStateRecord,
  CreateCodeRecordParams,
  CreatePendingRecordParams,
  CreateRefreshTokenRecordParams,
  RedisAuthorizationStoreOptions,
} from './authorization.store';
export type { AuthorizationKeyHashSecret } from './authorization-row-names';

// Verified sign-in kept on a pending authorization during consent
export { sealPendingLogin, openPendingLogin } from './pending-login';

// Who named a stored grant's subject
export { grantSubjectOf, providerNamesOtherIssuers } from './grant-subject';
export type { GrantSubject, GrantSubjectPolicy, ProviderIssuers } from './grant-subject';
export type { PendingLoginState } from './pending-login';

// Sign-in bound to the browser that started it
export {
  SIGNIN_BINDING_COOKIE_PREFIX,
  SIGNIN_BINDING_SECURE_COOKIE_PREFIX,
  SIGNIN_BINDING_MAX_AGE_SECONDS,
  createSigninBinding,
  signinBindingCookieName,
  signinBindingMatches,
} from './signin-binding';
export type { SigninBinding, SigninBindingCookieOptions } from './signin-binding';

// The users who signed in in a browser, which connect links are bound to (#1694)
export {
  BROWSER_SIGNIN_COOKIE,
  BROWSER_SIGNIN_SECURE_COOKIE,
  BROWSER_SIGNIN_MAX_AGE_SECONDS,
  BROWSER_SIGNIN_MAX_USERS,
  browserSigninCookieName,
  browserSigninCookieValue,
  browserSignedInAs,
  connectPageOpensIn,
  readBrowserSignins,
} from './browser-signin';
export type { BrowserSignin, ConnectPageBrowser } from './browser-signin';

// Storage-backed Authorization Store (memory / Redis / SQLite via StorageAdapter)
export { StorageAuthorizationStore } from './storage-authorization.store';
export type { StorageAuthorizationStoreOptions } from './storage-authorization.store';

// Authorization Vault
export {
  // Credential type schemas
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
} from './authorization-vault';
export type {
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
} from './authorization-vault';

// Session Credential Vault (Checkpoint 3b) — per-session encrypted credential store
export { SessionCredentialVault } from './session-credential-vault';
export { vaultSecretFromEnv, type VaultSecretFromEnv } from './vault-secret';
export type { StoredCredential, SessionCredentialVaultOptions } from './session-credential-vault';
export { createSessionCredentialVault } from './session-credential-vault.factory';
export type { CreateSessionCredentialVaultOptions } from './session-credential-vault.factory';

// Credential resume-link signing (framework-signed mid-session connect URL)
export {
  signCredentialResumeToken,
  connectAccountOf,
  CREDENTIAL_RESUME_KIND,
  verifyCredentialResumeToken,
  resumeOwnerOf,
  buildCredentialResumeUrl,
  DEFAULT_RESUME_TTL_MS,
} from './credential-resume-link';
export type { CredentialResumePayload } from './credential-resume-link';
export {
  ConnectLinkGuard,
  CONNECT_LINK_MAX_ATTEMPTS,
  storageConnectLinkClaims,
  connectConfirmationCode,
  confirmationCodeMatches,
  type ConnectLinkClaims,
  type ConnectLinkRefusal,
  type ConnectLinkRef,
} from './connect-link-guard';

// Incremental-authorization ticket signing (GHSA-2c4g-9c8x-6m8g)
export {
  signIncrementalAuthTicket,
  verifyIncrementalAuthTicket,
  openIncrementalAuthTicketProfile,
  incrementalAuthTicketOwner,
  DEFAULT_INCREMENTAL_TICKET_TTL_MS,
} from './incremental-auth-ticket';
export type { IncrementalAuthTicketPayload } from './incremental-auth-ticket';

// Credentials accessor (`this.credentials` ToolContext API)
export { CREDENTIALS_ACCESSOR } from './credentials-accessor';
export type {
  CredentialsAccessor,
  CredentialValue,
  CredentialNotConnected,
  CredentialConnected,
  RequireConnectResult,
  RequireConnectOptions,
} from './credentials-accessor';
export { CredentialsAccessorImpl } from './credentials-accessor.impl';
export type { CredentialsAccessorDeps } from './credentials-accessor.impl';

// Secure-store primitive (#470) — general session-scoped secure-secret store
export type { SecureStoreBackend, SecureStoreScope, SecureStoreScopeRef } from './secure-store';
export { EncryptedStorageSecureStoreBackend } from './secure-store-backends';
export type { EncryptedStorageSecureStoreBackendOptions } from './secure-store-backends';
export { SECURE_STORE_ACCESSOR } from './secure-store-accessor';
export type { SecureStoreAccessor, SecureStoreSetOptions } from './secure-store-accessor';
export { SecureStoreAccessorImpl } from './secure-store-accessor.impl';
export type { SecureStoreAccessorDeps } from './secure-store-accessor.impl';
export { createSecureStore } from './secure-store.factory';
export type { CreateSecureStoreOptions, ResolvedSecureStore, SecureStoreBackendKind } from './secure-store.factory';

// Vault Encryption
export { encryptedDataSchema, encryptedVaultEntrySchema, VaultEncryption } from './vault-encryption';
export type {
  EncryptedData,
  VaultKeyDerivationClaims,
  VaultEncryptionConfig,
  EncryptedVaultEntry,
  VaultSensitiveData,
} from './vault-encryption';

// Token Vault
export { TokenVault } from './token.vault';
export type { EncBlob, VaultKey } from './token.vault';

// Token Store
export type { SecretRecord, TokenStore } from './token.store';

// Crypto utilities (re-exported from @frontmcp/utils)
export {
  hkdfSha256,
  encryptValue,
  decryptValue,
  encryptAesGcm,
  decryptAesGcm,
  type EncryptedBlob,
} from '@frontmcp/utils';

// Transport Session Types
export {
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
} from './transport-session.types';
export type {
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
  EncryptedBlob as TransportEncryptedBlob,
  SessionStore,
  SessionStorageConfig,
  RedisConfig,
  SessionSecurityConfig,
} from './transport-session.types';

// Session Types (provider snapshots, create args)
export type {
  SessionMode,
  ProviderEmbedMode,
  EncBlob as SessionEncBlob,
  ProviderSnapshot,
  CreateSessionArgs,
} from './session.types';

// Session Crypto (signing/verification)
export { signSession, verifySession, isSignedSession, verifyOrParseSession } from './session-crypto';
export type { SignedSession, SessionSigningConfig } from './session-crypto';

// Session Rate Limiter
export { SessionRateLimiter, defaultSessionRateLimiter } from './session-rate-limiter';
export type { SessionRateLimiterConfig, RateLimitResult } from './session-rate-limiter';

// Transport ID Generator
export { TransportIdGenerator } from './session.transport';

// Session Utilities (auth-token, session-crypto)
export {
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
  TinyTtlCache,
  authTimeOf,
  detectPrincipal,
  detectPrincipalForMode,
  isAuthPrincipal,
  PRINCIPAL_KIND_CLAIMS,
  reservePrincipalClaims,
  resolvePrincipal,
} from './utils';
export type {
  AnonymousCallerClaimsOptions,
  AuthPrincipal,
  InProcessAuthInfo,
  InProcessCaller,
  PrincipalDetectionOptions,
  PrincipalKind,
  PrincipalResolver,
  WorkloadPrincipal,
} from './utils';

// Storage-backed implementations (using @frontmcp/utils/storage)
export {
  TypedStorage,
  EncryptedTypedStorage,
  EncryptedStorageError,
  StorageTokenStore,
  StorageAuthorizationVault,
  InMemoryAuthorizationVault,
} from './storage';
export type {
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
  InMemoryAuthorizationVaultOptions,
} from './storage';
export type { ToolOwnerOf } from './consent-tool-owner';

// Redis Session Store
export { RedisSessionStore } from './redis-session.store';
export type { RedisSessionStoreConfig } from './redis-session.store';

// Upstash Session Store
export { UpstashSessionStore } from './upstash-session.store';
export type { UpstashSessionConfig } from './upstash-session.store';

// Orchestrated Token Store
export { InMemoryOrchestratedTokenStore } from './orchestrated-token.store';
export type { InMemoryOrchestratedTokenStoreOptions } from './orchestrated-token.store';

// Storage-backed Orchestrated Token Store (memory / Redis / SQLite)
export { StorageOrchestratedTokenStore } from './storage-orchestrated-token.store';
export type { StorageOrchestratedTokenStoreOptions } from './storage-orchestrated-token.store';

// Federated Auth Session
export {
  InMemoryFederatedAuthSessionStore,
  toSessionRecord,
  fromSessionRecord,
  createFederatedAuthSession,
  isSessionComplete,
  getNextProvider,
  completeCurrentProvider,
  startNextProvider,
} from './federated-auth.session';
export type {
  ProviderPkce,
  ProviderTokens,
  ProviderUserInfo,
  CompletedProvider,
  FederatedAuthSession,
  FederatedAuthSessionRecord,
  FederatedAuthSessionStore,
  FederatedAuthSessionCreateParams,
} from './federated-auth.session';

// Storage-backed Federated Auth Session Store (memory / Redis / SQLite)
export { StorageFederatedAuthSessionStore } from './storage-federated-auth.session';
export type { StorageFederatedAuthSessionStoreOptions } from './storage-federated-auth.session';

// Remembered Consent Store (per-(user, client) tool selection)
export {
  InMemoryConsentStore,
  consentDestinationOf,
  consentRecordKey,
  consentRecordOwner,
  consentRecordUser,
  isConsentRecordOf,
  rememberedConsentUser,
} from './consent.store';
export type { ConsentStore, RememberedConsentRecord } from './consent.store';

// Storage-backed Remembered Consent Store (memory / Redis / SQLite)
export { StorageConsentStore } from './storage-consent.store';
export type { StorageConsentStoreOptions } from './storage-consent.store';

// Token-storage adapter factory (memory / Redis / SQLite)
export {
  createTokenStorageAdapter,
  isAdapterTokenStorage,
  isRedisTokenStorage,
  isSqliteTokenStorage,
  isPersistentTokenStorage,
  tokenStorageKeyHashSecret,
} from './token-storage.factory';

// Encrypted Authorization Vault
export { redisVaultEntrySchema, EncryptedRedisVault, createEncryptedVault } from './encrypted-authorization-vault';
export type { RedisVaultEntry, EncryptionContext } from './encrypted-authorization-vault';

// Token Refresh
export { toEpochSeconds, isSoonExpiring, isSoonExpiringProvider, tryJwtExp } from './token.refresh';
export type { TokenRefreshCtx, TokenRefreshResult, TokenRefresher } from './token.refresh';
