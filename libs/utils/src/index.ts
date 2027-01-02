// The declarations use Node's types: a project whose tsconfig lists no `types` gets them through this (#1959)
/// <reference types="node" preserve="true" />
/**
 * @frontmcp/utils
 *
 * Shared utility functions for the FrontMCP ecosystem.
 * Provides generic, protocol-neutral utilities for string manipulation,
 * URI handling, path operations, content processing, and more.
 */

// Naming utilities
export { splitWords, toCase, sepFor, shortHash, ensureMaxLen, idFromString } from './naming';
export type { NameCase } from './naming';
export { NAMESPACED_NAME_SEPARATOR, MAX_TOOL_NAME_LENGTH, namespacedName } from './naming';
export {
  PROVIDER_TOOL_NAME_MAX_LENGTH,
  isProviderToolName,
  mapProviderToolNames,
  type ProviderToolNames,
} from './naming';

// URI utilities
export {
  isValidMcpUri,
  extractUriScheme,
  isValidMcpUriTemplate,
  parseUriTemplate,
  matchUriTemplate,
  expandUriTemplate,
  extractTemplateParams,
  isUriTemplate,
  pathParameterProblem,
} from './uri';
export type { ParsedUriTemplate, PathParameterOptions } from './uri';

// Path utilities
export {
  trimSlashes,
  joinPath,
  isHiddenBelow,
  pathResolve,
  pathJoin,
  basename,
  dirname,
  extname,
  isAbsolute,
  pathToFileURL,
  sep,
} from './path';

// Content utilities
export { sanitizeToJson, inferMimeType, findNonFiniteNumber, findDroppedKeys } from './content';

// HTTP utilities
export {
  validateBaseUrl,
  shownAddress,
  withShownAddress,
  withShownAddresses,
  withoutPathOf,
  buildSetCookie,
  parseCookies,
  getCookie,
  isLocalhost,
  isSecureRequest,
  readBodyWithLimit,
  readTextWithLimit,
  ReceivedBytes,
  ResponseTooLargeError,
  parseBearerToken,
  parseAuthorizationCredentials,
} from './http';
export type { CookieOptions, SecureDetectionRequest, LimitedBodySource } from './http';

// Network utilities (IP-literal classification for SSRF guards, redirect detection, SSRF-hardened outbound requests)
export {
  classifyIpAddress,
  expandIpv6,
  extractEmbeddedIpv4,
  isGloballyRoutableIp,
  parseIpv4,
  fetchWithoutRedirect,
  isRedirectResponse,
  pinnedFetch,
  comparableHostname,
  validateOutboundUrl,
  sendOutboundRequest,
  outboundFailureCategory,
  OUTBOUND_TIMEOUT_MS,
  OUTBOUND_MAX_REQUEST_BYTES,
} from './net';
export type {
  IpAddressClassification,
  IpAddressRange,
  SpecialPurposeIpRange,
  RedirectCandidate,
  PinnedFetch,
  PinnedRequestInit,
  OutboundTargetOptions,
  OutboundUrlCheck,
  OutboundUrlProblem,
  OutboundRequest,
  OutboundAnswer,
  OutboundFailure,
  OutboundFailureReason,
  OutboundFailureCategory,
  OutboundResult,
} from './net';

// File system utilities (Node.js only)
export {
  readFile,
  readFileSync,
  readFileBuffer,
  writeFile,
  writeFileAtomic,
  appendFile,
  mkdir,
  rename,
  unlink,
  stat,
  lstat,
  chmod,
  copyFile,
  cp,
  readdir,
  readdirSync,
  realpath,
  rm,
  mkdtemp,
  symlink,
  access,
  fileExists,
  fileExistsSync,
  readJSON,
  writeJSON,
  ensureDir,
  ensureDirSync,
  ensureOwnerOnlyDirSync,
  ensureOwnerOnlyFileSync,
  findReplaceableDirectorySync,
  isDirEmpty,
  runCmd,
  watchFile,
  watchFiles,
  getSpawnFn,
} from './fs';
export type {
  FileWatcherHandle,
  FileWatchEvent,
  FileWatchEventType,
  ReplaceableDirectorySync,
  TrustedOwnersSync,
  WatchFilesOptions,
} from './fs';

// Process supervision (Node.js only): process trees, owned children, orphan reaping, parent and path watchers
export {
  processTreeSpawnOptions,
  signalProcessTree,
  isProcessTreeAlive,
  stopProcessTree,
  spawnOwned,
  reapOrphans,
  OwnedProcessError,
  watchParent,
  watchPath,
} from './process';
export type {
  ProcessTreeDeps,
  SpawnOwnedOptions,
  OwnedProcess,
  ReapOrphansOptions,
  ParentGoneReason,
  ProcessWatcher,
  WatchParentOptions,
  WatchPathOptions,
} from './process';

// The stdio bridge (Node.js only): a newline-delimited JSON-RPC framer, an upstream MCP client, and the state
// machine that buffers a client's requests while its server starts or restarts
export {
  DEV_BUFFER_FULL,
  DEV_ERROR_MESSAGE,
  DEV_RELOAD_DEADLINE,
  DEV_SERVER_UNREACHABLE,
  makeDevError,
  listChangedNotifications,
  createBridgeStateMachine,
  createStdioFramer,
  createHttpUpstream,
  createPipeUpstream,
} from './stdio-bridge';
export type {
  BridgeState,
  BridgeStateMachine,
  BridgeStateMachineOptions,
  InflightRequest,
  JsonRpcFrame,
  StdioFramer,
  StdioFramerOptions,
  BridgeLogger,
  HttpUpstreamClient,
  HttpUpstreamOptions,
  PipeUpstreamOptions,
  UpstreamClient,
  UpstreamClientOptions,
} from './stdio-bridge';

// Redaction of sensitive fields in log entries and recorded calls
export {
  credentialPartValues,
  redactFields,
  redactJson,
  redactSecrets,
  redactSecretsInTurns,
  redactSentCredentials,
  sentCredentialTexts,
} from './redaction';
export type { RedactedFields } from './redaction';

// Escape utilities (HTML, JS, XSS prevention, control characters in text output)
export {
  escapeHtml,
  escapeHtmlAttr,
  escapeJsString,
  escapeScriptClose,
  safeJsonForScript,
  escapeControlCharacters,
  escapeHiddenCharacters,
} from './escape';

// Class identity across two copies of a package in one process (`instanceof` by brand)
export { brandClass, isBrandedInstance } from './class-brand';
export {
  brandFrontMcpError,
  FRAMEWORK_PROTOCOL_ERROR_MARK,
  FRONTMCP_ERROR_BRAND,
  isFrameworkProtocolError,
  isFrontMcpError,
  markFrameworkProtocolError,
  type FrontMcpErrorLike,
} from './class-brand/error-brand';

// Optional packages a bundle hands over, for runtimes where `require()` cannot reach them
export { registerOptionalModule, requireOptionalModule } from './optional-module';

// Serialization utilities
export { safeStringify, canonicalJson } from './serialization';

// YAML loading with js-yaml 4's defaults kept on js-yaml 5
export { loadYaml, loadAllYaml, dumpYaml, type LoadYamlOptions, type DumpYamlOptions } from './yaml/yaml';
export { repeatProblem, YAML_REPEAT_LIMITS, type RepeatLimits } from './yaml/repeated-values';

// Crypto utilities (cross-platform: Node.js and browser)
// Includes: core crypto, encrypted blobs, PKCE (RFC 7636), secret persistence
export {
  // Core crypto
  getCrypto,
  rsaVerify,
  rsaVerifySync,
  pemToPublicJwk,
  generateRsaKeyPair,
  rsaSignBase64Url,
  type RsaJwk,
  type RsaKeyPair,
  jwtAlgToNodeAlg,
  isRsaPssAlg,
  randomUUID,
  randomBytes,
  sha1,
  sha256,
  sha256Hex,
  sha256Base64url,
  hmacSha256,
  hkdfSha256,
  encryptAesGcm,
  decryptAesGcm,
  timingSafeEqual,
  bytesToHex,
  base64urlEncode,
  base64urlDecode,
  base64Encode,
  base64Decode,
  isNode,
  isBrowser,
  assertNode,
  // Encrypted blob helpers
  EncryptedBlobError,
  encryptValue,
  decryptValue,
  tryDecryptValue,
  serializeBlob,
  deserializeBlob,
  tryDeserializeBlob,
  isValidEncryptedBlob,
  encryptAndSerialize,
  deserializeAndDecrypt,
  tryDeserializeAndDecrypt,
  // PKCE utilities (RFC 7636)
  generateCodeVerifier,
  generateCodeChallenge,
  verifyCodeChallenge,
  generatePkcePair,
  isValidCodeVerifier,
  isValidCodeChallenge,
  MIN_CODE_VERIFIER_LENGTH,
  MAX_CODE_VERIFIER_LENGTH,
  DEFAULT_CODE_VERIFIER_LENGTH,
  PkceError,
  type PkcePair,
  // Secret persistence utilities (legacy)
  type SecretData,
  type SecretPersistenceOptions,
  type SecretValidationResult,
  secretDataSchema,
  validateSecretData,
  parseSecretData,
  isSecretPersistenceEnabled,
  resolveSecretPath,
  loadSecret,
  saveSecret,
  deleteSecret,
  generateSecret,
  createSecretData,
  getOrCreateSecret,
  clearCachedSecret,
  isSecretCached,
  // HMAC signing utilities
  type SignedData,
  type HmacSigningConfig,
  signData,
  verifyData,
  isSignedData,
  verifyOrParseData,
  // Standard Webhooks signing and verification
  WEBHOOK_ID_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
  signingKeyOf,
  isStandardWebhookSecret,
  generateStandardWebhookSecret,
  generateWebhookMessageId,
  signWebhookMessage,
  webhookSignatureHeaders,
  verifyWebhookSignature,
  type WebhookMessage,
  type SignedWebhookMessage,
  type WebhookSignatureCheck,
  // Unified key persistence (recommended)
  type BaseKeyData,
  type SecretKeyData,
  type AsymmetricKeyData,
  type AnyKeyData,
  type KeyPersistenceOptions,
  type CreateKeyPersistenceOptions,
  type CreateSecretOptions,
  type CreateAsymmetricOptions,
  type KeyValidationResult,
  asymmetricAlgSchema,
  secretKeyDataSchema,
  asymmetricKeyDataSchema,
  anyKeyDataSchema,
  validateKeyData,
  parseKeyData,
  isSecretKeyData,
  isAsymmetricKeyData,
  KeyPersistence,
  PlaintextKeyStorageError,
  createKeyPersistence,
  createKeyPersistenceWithStorage,
  IndexedDBKeyMigrationError,
  IndexedDBKeyRequiredError,
  LocalStorageKeyLostError,
  LocalStorageKeyRequiredError,
  LocalStorageKeyUnavailableError,
  UnreadableKeyRecordError,
} from './crypto';
export type { CryptoProvider, EncBlob, EncryptedBlob } from './crypto';

// Async context (cross-platform AsyncLocalStorage; the browser build runs requests one at a time
// unless the runtime has AsyncContext)
export {
  AsyncContextOverlapError,
  AsyncLocalStorage,
  awaitOutsideRequest,
  captureRequest,
  createRequestStore,
  getAsyncContextMode,
  heldTurn,
  runCancellable,
  runEach,
  runOutsideRequest,
  runRequestExclusive,
  runSharedWork,
  SharedRun,
  SharedRuns,
  startOutsideRequest,
  startSharedWork,
  Turns,
  type AsyncContextMode,
  type ObjectRequestStore,
  type RequestEntry,
} from './async-context';

// Event emitter (cross-platform)
export { EventEmitter } from './event-emitter';

// Environment utilities (cross-platform)
export {
  getEnv,
  getNodeEnv,
  getCwd,
  isProduction,
  isDevelopment,
  getEnvFlag,
  secretFromEnv,
  isDebug,
  setEnv,
  isEdgeRuntime,
  isServerless,
  supportsAnsi,
  // Runtime context detection and entry availability matching
  getRuntimeContext,
  resetRuntimeContext,
  detectRuntimeContext,
  isEntryAvailable,
  checkEntryAvailability,
  entryAvailabilitySchema,
} from './env';
export type { RuntimeContext, EntryAvailability } from './env';

// Safe regex utilities (ReDoS prevention)
export {
  // Core safe regex functions
  analyzePattern,
  isPatternSafe,
  dynamicRefIn,
  MAX_MATCH_STEPS,
  matchLimitCheck,
  slowPatternsIn,
  uncountedKeywordIn,
  type MatchLimitCheck,
  type PatternPlace,
  type SchemaReader,
  type UnmatchedText,
  createSafeRegExp,
  safeTest,
  safeMatch,
  safeReplace,
  safeExec,
  isInputLengthSafe,
  DEFAULT_MAX_INPUT_LENGTH,
  REDOS_THRESHOLDS,
  // Pre-built safe pattern utilities
  trimLeading,
  trimTrailing,
  trimBoth,
  trimChars,
  extractBracedParams,
  expandTemplate,
  hasTemplatePlaceholders,
  collapseChar,
  collapseWhitespace,
  // Types
  type SafeRegexOptions,
  type PatternAnalysisResult,
} from './regex';

// Storage utilities (unified key-value storage with pluggable backends)
export {
  // Factory
  acknowledgeMemoryStorage,
  createStorage,
  createMemoryStorage,
  getDetectedStorageType,
  // Change feed
  createChangeFeed,
  DEFAULT_CHANGE_FEED_COALESCE_MS,
  DEFAULT_CHANGE_FEED_POLL_INTERVAL_MS,
  // Namespace
  NamespacedStorageImpl,
  createRootStorage,
  createNamespacedStorage,
  buildPrefix,
  NAMESPACE_SEPARATOR,
  // Errors
  StorageError,
  StorageConnectionError,
  StorageOperationError,
  StorageNotSupportedError,
  StorageConfigError,
  StorageTTLError,
  StoragePatternError,
  StorageNotConnectedError,
  EncryptedStorageError,
  VercelKvRemovedError,
  vercelKvRemovedMessage,
  // Adapters
  BaseStorageAdapter,
  MemoryStorageAdapter,
  RedisStorageAdapter,
  UpstashStorageAdapter,
  createUpstashClient,
  type UpstashConnection,
  FileSystemStorageAdapter,
  type FileSystemAdapterOptions,
  // Cloudflare Workers stores (KV, D1, Durable Object), found through the Worker's bindings
  CloudflareKvStorageAdapter,
  CloudflareD1StorageAdapter,
  CloudflareDurableObjectStorageAdapter,
  DEFAULT_DURABLE_OBJECT_STORE_NAME,
  DURABLE_OBJECT_STORE_OPERATIONS,
  DurableObjectStorageAdapter,
  DurableObjectStoreCallError,
  serveDurableObjectStorageCall,
  type DurableObjectKeyValueStorage,
  DEFAULT_D1_BINDING,
  DEFAULT_DURABLE_OBJECT_STORE_BINDING,
  DEFAULT_KV_BINDING,
  setWorkerBindings,
  workerBinding,
  // TypedStorage (type-safe JSON wrapper)
  TypedStorage,
  type TypedStorageOptions,
  type TypedSetOptions,
  type TypedSetEntry,
  // Encrypted values that an earlier version wrote
  DEFAULT_EARLIER_VALUES,
  EarlierValuesPolicy,
  type EarlierValues,
  type EarlierValuesLogger,
  type RewritableStorage,
  // EncryptedTypedStorage (encrypted storage with key rotation)
  EncryptedTypedStorage,
  type EncryptedTypedStorageOptions,
  type EncryptedSetOptions,
  type EncryptedSetEntry,
  type EncryptionKey,
  type StoredEncryptedBlob,
  type ClientKeyBinding,
  // Utilities
  createGlobMatcher,
  globToRegex,
  matchesPattern,
  validatePattern,
  assertValidPattern,
  escapeGlob,
  MAX_TTL_SECONDS,
  validateTTL,
  validateOptionalTTL,
  ttlToExpiresAt,
  expiresAtToTTL,
  isExpired,
  normalizeTTL,
  parseStoredSet,
  serializeStoredSet,
  storedSetTtlMs,
  attachRedisErrorListener,
  DEFAULT_REDIS_ERROR_LOG_INTERVAL_MS,
  mergeRedisUrlFields,
  describeRedisUrlConflicts,
  createRedisConnection,
  isRedisConnection,
  redisConnectionOf,
  redisAdapterOptionsOf,
  hasRedisClusterNodes,
  adoptRedisClient,
  wantsRedisCluster,
  detectRedisClientKind,
  isRedisClientInput,
  missingRedisClientMethods,
  redisClientProblem,
  REQUIRED_REDIS_CLIENT_METHODS,
  UNSUPPORTED_REDIS_CLIENT_MESSAGE,
  borrowRedisClient,
  isBorrowedRedisClient,
  NodeRedisClientAdapter,
  isRedisClusterClient,
  redisMasterNodes,
  scanRedisKeys,
  publishRedisMessage,
  countRedisSubscribers,
  deleteRedisKeys,
  getRedisKeys,
} from './storage';
export type {
  StorageAdapter,
  NamespacedStorage,
  RootStorage,
  SetOptions,
  SetMemberOptions,
  CompareAndSetOptions,
  SetEntry,
  MessageHandler,
  Unsubscribe,
  MemoryAdapterOptions,
  RedisAdapterOptions,
  RedisHostConnectionConfig,
  RedisUrlConnectionConfig,
  RedisUrlFillInConfig,
  RedisClusterConnectionConfig,
  UpstashAdapterOptions,
  SqliteAdapterOptions,
  CloudflareKvNamespace,
  CloudflareKvAdapterOptions,
  CloudflareD1Database,
  CloudflareD1PreparedStatement,
  CloudflareD1RunResult,
  CloudflareD1AdapterOptions,
  CloudflareDurableObjectNamespace,
  CloudflareDurableObjectAdapterOptions,
  StorageType,
  StorageConfig,
  RedisErrorListenerOptions,
  RedisUrlConnection,
  RedisUrlMerge,
  RedisUrlSiblingFields,
  CreateRedisConnectionOptions,
  FrontMcpRedisClient,
  FrontMcpRedisPipeline,
  RedisArgument,
  RedisClientInput,
  RedisClientKind,
  RedisClusterConfig,
  RedisClusterNode,
  RedisClusterOption,
  RedisConnection,
  RedisConnectionConfig,
  RedisConnectionSettings,
  RedisEventListener,
  RedisMessageListener,
  RedisPipelineResult,
  NodeRedisClientAdapterOptions,
  NodeRedisLike,
  RedisScanClient,
  ErrorEmitterClient,
  ChangeFeed,
  ChangeFeedKind,
  ChangeFeedOptions,
  PublishOptions,
} from './storage';

// LLM platform tool call processing (cross-platform: Node.js and browser)
export { processPlatformToolCalls } from './llm';
export type {
  CallToolFn,
  OpenAIToolCallItem,
  OpenAIToolResponse,
  ClaudeToolUseBlock,
  ClaudeToolResultBlock,
  VercelToolCallInfo,
  PlatformToolCallsInput,
  PlatformToolCallsOutput,
  SupportedPlatform,
} from './llm';

// Machine ID (deployment-aware node identity)
export { getHostname, getMachineId, setMachineIdOverride } from './machine-id';
