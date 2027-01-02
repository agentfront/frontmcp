// Export all error classes
export {
  // Base classes
  McpError,
  PublicMcpError,
  InternalMcpError,
  ListTooLongError,
  // Refusals
  refused,
  type ErrorRemedy,
  type RefusalOptions,
  // Tool errors
  ToolError,
  type ToolErrorOptions,
  ToolNotFoundError,
  InvalidRequestParamsError,
  ToolNotConsentedError,
  ToolExecutionError,
  // Availability errors
  EntryUnavailableError,
  FeatureOffError,
  StaleToolListError,
  InvalidFileSignalError,
  // Resource errors
  InvalidResourceStoreError,
  ResourceNotFoundError,
  ResourceReadError,
  // Validation errors
  InvalidInputError,
  InvalidOutputError,
  InvalidMethodError,
  PayloadTooLargeError,
  // Rate limiting errors
  RateLimitError,
  QuotaExceededError,
  // Auth errors
  UnauthorizedError,
  PublicAccessDeniedError,
  // Session & client errors
  UnsupportedClientVersionError,
  // Internal errors
  GenericServerError,
  DependencyNotFoundError,
  InvalidHookFlowError,
  InvalidPluginScopeError,
  RequestContextNotAvailableError,
  // Configuration errors
  AuthConfigurationError,
  GlobalConfigNotFoundError,
  // Prompt errors
  PromptNotFoundError,
  PromptExecutionError,
  // Guard errors
  GuardLimitMcpError,
  // Utilities
  isPublicError,
  isClientFacingError,
  toMcpError,
  formatMcpErrorResponse,
  extractPublicMessage,
  // Error codes
  MCP_ERROR_CODES,
  type McpErrorCode,
  // The answer contract (its helpers stay internal: import them from ./mcp.error and ./mcp-answer)
  type ErrorOutcome,
  type ErrorAnswerData,
  type AnswerableError,
  type UrlElicitation,
} from './mcp.error';

// One error contract: the answer every error gets on every path
export {
  toMcpAnswer,
  // The error a failed flow stands for: what this.fail() passed, for a plugin that catches a flow's failure
  failureOf,
  type McpAnswer,
  type McpAnswerContext,
  type ErrorStage,
  type AnswerLogger,
  type JsonRpcErrorBody,
  type ToolErrorResult,
  type AnswerClient,
  type UrlInputExchange,
} from './mcp-answer';
export type { InputRequiredLike, InterimSignal, UploadRequiredLike } from './mcp-answer';
// Whether an error is a request for client input (protocol 2026-07-28), from this copy of the SDK or another
export { isInputRequired, isInterimSignal, isUploadRequired } from './mcp-answer';
// The _meta of an isError result, for a tool that answers an error with a result it builds itself
export { answerDataOf } from './mcp.error';

// Export authorization required error for progressive auth
export {
  // Schemas
  authorizationRequiredParamsSchema,
  authorizationRequiredMetaSchema,
  // Error class
  AuthorizationRequiredError,
} from './authorization-required.error';
export type { AuthorizationRequiredParams, AuthorizationRequiredMeta } from './authorization-required.error';

// Export tool-level credential gate error (checkToolCredentials stage)
export { ToolCredentialsRequiredError } from './tool-credentials-required.error';
export { ToolCallError } from './tool-call.error';
export {
  CalledToolError,
  CALL_TOOL_PASS_THROUGH_CODES,
  passesThroughCallTool,
  isCalledToolError,
} from './called-tool.error';
export { describeConfigIssues } from './misconfiguration';
export { SessionIdentityRequiredError } from './session-identity-required.error';
export type { ToolCredentialsRequiredData } from './tool-credentials-required.error';

// Export error handler utilities
export { ErrorHandler, createErrorHandler, shouldStopExecution } from './error-handler';
export type { ErrorHandlerOptions } from './error-handler';

// Export agent errors
export {
  AgentNotFoundError,
  AgentExecutionError,
  AgentLoopExceededError,
  AgentTimeoutError,
  AgentVisibilityError,
  AgentCallDepthExceededError,
  AgentLlmError,
  AgentConfigurationError,
  AgentNotConfiguredError,
  AgentToolNotFoundError,
} from './agent.errors';

// Export task errors (MCP 2025-11-25 background tasks)
export {
  TaskNotFoundError,
  TaskAlreadyTerminalError,
  TaskAugmentationNotSupportedError,
  TaskAugmentationRequiredError,
  TaskConcurrencyLimitError,
  TaskResultNotKeptError,
  TaskStoreNotInitializedError,
  TaskUpdateRefusedError,
} from './task.error';

// Export elicitation errors
export {
  ElicitationNotSupportedError,
  ElicitationNotOwnedError,
  ElicitationQuestionChangedError,
  ElicitationTimeoutError,
  ElicitationFallbackRequired,
  ElicitationStoreNotInitializedError,
  ElicitationDisabledError,
  ElicitationEncryptionError,
  ElicitationSubscriptionError,
} from './elicitation.error';

// Export worker offload errors
export {
  OffloadBudgetExceededError,
  OffloadAbortedError,
  OffloadUnsupportedRuntimeError,
  InvalidOffloadCallError,
  OffloadNotCloneableError,
  OffloadWorkerError,
} from './offload.errors';

// Export MRTR signals (protocol 2026-07-28)
export {
  InputRequiredSignal,
  isMrtrSignal,
  MissingClientCapabilityError,
  SamplingNotAvailableError,
  type RequestStateSource,
} from './mrtr.error';

// Export the MCP files extension's errors
export { FileRefusedError, UploadRequiredSignal, type FileRefusalCode } from './files.errors';

// Export remote MCP errors
export {
  // Connection errors
  RemoteConnectionError,
  // Timeout errors
  RemoteTimeoutError,
  // Not found errors
  RemoteToolNotFoundError,
  RemoteResourceNotFoundError,
  RemotePromptNotFoundError,
  // Auth errors
  RemoteAuthError,
  // Execution errors
  RemoteToolExecutionError,
  RemoteResourceReadError,
  RemotePromptGetError,
  // Transport errors
  // Capability errors
  RemoteCapabilityDiscoveryError,
  // Configuration errors
  RemoteNotConnectedError,
  // Retry errors
  InvalidRetryOptionsError,
} from './remote.errors';

// Export normalization errors
export {
  MissingProvideError,
  InvalidUseClassError,
  InvalidUseFactoryError,
  InvalidUseValueError,
  InvalidEntityError,
} from './normalization.errors';

// Export registry errors
export {
  RegistryDefinitionNotFoundError,
  RegistryGraphEntryNotFoundError,
  RegistryDependencyNotRegisteredError,
  InvalidRegistryKindError,
  NameDisambiguationError,
  EntryValidationError,
  ToolNameConflictError,
  ToolNameCollisionError,
  ToolAliasConflictError,
  ReservedAppIdError,
  DuplicateAppIdError,
  FlowNotRegisteredError,
  FlowNameConflictError,
  FlowOwnerConflictError,
  UnsupportedHookOwnerKindError,
  HookOrderCycleError,
} from './registry.errors';

export { EntrySchemaError } from './entry-schema.errors';

// Export provider errors
export {
  ProviderNotRegisteredError,
  ProviderScopeMismatchError,
  ProviderNotInstantiatedError,
  DependencyCycleError,
  ProviderConstructionError,
  ProviderBootstrapError,
  ContainerDisposedError,
  ContainerProviderScopeError,
  ProviderDependencyError,
  ProviderScopedAccessError,
  ProviderNotAvailableError,
  PluginDependencyError,
  InvalidDependencyScopeError,
  ServerProviderScopeTokenError,
  PerEndpointProviderError,
  InvalidProviderScopeError,
} from './provider.errors';

// Export decorator errors
export { InvalidDecoratorMetadataError, HookTargetNotDefinedError } from './decorator.errors';

// Export clock errors
export { ClockStoreError, ClockTickError } from './clock.errors';

// Export duty errors
export {
  ClusterScopeNeedsRedisError,
  DutyNameConflictError,
  DutyLeaseKeyError,
  InvalidDutyCronError,
  UnsafeDutyStoreError,
} from './duty.errors';

// Export event errors
export {
  EventNameConflictError,
  EventProtocolError,
  EventNotFoundError,
  EventForbiddenError,
  EventResourceExhaustedError,
  EventUnsupportedError,
  EventCallbackEndpointError,
  EventSubscribeConflictError,
  EVENT_SUBSCRIBE_CONFLICT,
  EventPublishEndpointError,
  EventSubscriptionStoreError,
  EventOwnerUnknownError,
  EventsNotEnabledError,
  EventNotRegisteredError,
  InvalidEventPublishError,
} from './event.errors';
export type { EventErrorCodes } from './event.errors';

// Export worker errors
export { WorkerNameConflictError } from './worker.errors';

// Export the error a browser startup throws for a store that would open Redis or SQLite
export { BrowserStoreUnavailableError, type BrowserRefusedStore } from './browser-store.errors';

// Export the error a store that a build left unopened throws when it is used
export { StoreNotOpenedInBuildError } from './build-store.errors';

// Export the error a browser throws for an entry point that needs Node
export { BrowserEntryPointUnavailableError, type BrowserRefusedEntryPoint } from './browser-entry-point.errors';

// Export HTTP route errors
export {
  CrossOriginRequestError,
  InvalidHttpRouteError,
  InvalidHttpRouteResponseError,
  InvalidPeopleAuthOptionsError,
  PersonNotSignedInError,
  SignInLockedError,
  SignInRefusedError,
} from './http-route.errors';

// Export shared local server errors
export {
  InvalidSharedServerOptionsError,
  SharedServerIdentityError,
  SharedServerStartError,
  UnsafeSharedServerDirectoryError,
} from './shared-server.errors';

// Export transport errors
export {
  MethodNotImplementedError,
  UnsupportedTransportTypeError,
  TransportBusRequiredError,
  InvalidTransportSessionError,
  TransportNotConnectedError,
  TransportAlreadyStartedError,
  UnsupportedContentTypeError,
  TransportServiceNotAvailableError,
  SessionClaimConflictError,
  SessionOwnerUnreachableError,
  SessionEndUnconfirmedError,
  SessionLimitReachedError,
  RequestIdTooLongError,
  StreamNotReadError,
  ClientDataTooLargeError,
  SessionDataTooLargeError,
  SessionStorageUnavailableError,
  InvalidMcpRequestError,
  SessionNotFoundError,
  SessionNotInitializedError,
  UnsupportedMediaTypeError,
  HttpMethodNotAllowedError,
  IpRejectedError,
  UnsafeSocketDirectoryError,
  SocketInUseError,
  SocketPathConflictError,
  SocketPermissionError,
  UserContentConfigurationError,
  HttpHostFeatureError,
  ServerAddressRequiredError,
  TransparentAudienceRequiredError,
} from './transport.errors';

// Export auth internal errors
export {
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
} from './auth-internal.errors';

// Export workflow errors
export {
  WorkflowStepNotFoundError,
  WorkflowTimeoutError,
  WorkflowDagValidationError,
  WorkflowJobTimeoutError,
  WorkflowTriggerConfigError,
} from './workflow.errors';

// Export ESM loader errors
export {
  EsmPackageLoadError,
  EsmVersionResolutionError,
  EsmManifestInvalidError,
  EsmCacheError,
  EsmRegistryAuthError,
  EsmInvalidSpecifierError,
} from './esm.errors';

// Export .esm() / .remote() entry errors
export {
  ExternalEntryError,
  ExternalEntryLoadError,
  ExternalEntryNotFoundError,
  ExternalEntryNotSupportedError,
  type ExternalEntryKind,
} from './external-entry.errors';

export { LazyAppConfigurationError, LazyAppLoadError } from './lazy-app.errors';

// Export SDK errors
export {
  EntryUpdatingError,
  FlowExitedWithoutOutputError,
  ServerNotFoundError,
  ConfigNotFoundError,
  SessionVerificationFailedError,
  ContextExtensionNotAvailableError,
  ScopeConfigurationError,
  AuthModeRequiredError,
  InMemoryStateError,
  EgressDeniedError,
  HaConfigurationError,
  InvokeStateMissingKeyError,
  SkillSessionError,
  InvalidSkillError,
  SkillInstructionFetchError,
  InvalidInstructionSourceError,
  SkillContextNotImplementedError,
  ServerlessHandlerNotInitializedError,
  MissingPromptArgumentError,
  DynamicAdapterNameError,
  AgentConfigKeyNotFoundError,
  AgentToolExecutionError,
  AgentMethodNotAvailableError,
  UpstashNotSupportedError,
  UpstashAsyncInitRequiredError,
  RequiredConfigUndefinedError,
  RegistryNotInitializedError,
  FlowInputMissingError,
  CallRecorderConfigurationError,
  MissingPackageError,
} from './sdk.errors';
export * from './job.errors';
export * from './background-run.errors';
export * from './workload.errors';
export * from './idempotency.errors';
export * from './discovery.errors';
export * from './plugin.errors';
export * from './tool-ui.errors';
