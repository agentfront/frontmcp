// The declarations use Node's types: a project whose tsconfig lists no `types` gets them through this (#1959)
/// <reference types="node" preserve="true" />
import 'reflect-metadata';

import { FlowHooksOf } from './common';

// NOTE: Importing `@frontmcp/sdk` installs a small global `process.emitWarning` filter.
// It suppresses a noisy Express deprecation warning ("req.host has been replaced by req.hostname")
// that can be triggered when validating request-like objects with Zod v4.
// Express docs: https://expressjs.com/en/4x/api.html#req.hostname
(function suppressZodExpressWarning() {
  if (typeof process === 'undefined' || typeof process.emitWarning !== 'function') return;
  const originalEmitWarning = process.emitWarning.bind(process);

  (process as any).emitWarning = (warning: string | Error, ...args: any[]) => {
    const message = typeof warning === 'string' ? warning : warning?.message;
    if (message?.includes('req.host') && message?.includes('req.hostname')) {
      return; // Suppress the Express req.host deprecation warning from Zod v4
    }
    return originalEmitWarning(warning, ...args);
  };
})();

export { FrontMcpInstance, FrontMcpConfig } from './front-mcp';
export type { ConfigOrServerClass, FrontMcpRequestListener } from './front-mcp';
export type {
  SharedServerKeyFunction,
  SharedServerKeyReread,
  SharedServerOptions,
  SharedServerTransport,
} from './shared/shared-server.options';
export { assertStaticStartupConfig } from './front-mcp/static-startup.check';
export { reportEdgeStartup } from './front-mcp/edge-startup.report';
export { assertExplicitAuth } from './front-mcp/explicit-auth.check';
export { applyProductionThrottle, PRODUCTION_THROTTLE_DEFAULTS } from './front-mcp/production-throttle';
export { registerOptionalModule } from './scope/optional-dependency.util';
export { refusePluginStoreInBrowser, type PluginStoreInBrowser } from './scope/browser-stores';
export {
  getServerlessConfig,
  getServerlessHandler,
  getServerlessHandlerAsync,
  setServerlessHandler,
  setServerlessHandlerPromise,
  setServerlessHandlerError,
} from './front-mcp/serverless-handler';
export * from './common';
export {
  ANSWER_COUNTERS,
  BUDGET_META_KEY,
  fitResourceAnswer,
  fitToolAnswer,
  type BudgetNote,
  type BudgetOmission,
} from './answer';
export {
  fileSignal,
  isEntryEnabled,
  SURFACE_META_KEY,
  surfaceHash,
  switchesOf,
  type EntrySwitches,
  type FileSignalOptions,
  type ListChangeBatch,
  type LiveSurface,
  type SwitchedEntry,
  type SwitchesScope,
} from './surface';
// Work spans: what a stall names besides MCP calls (#1357)
export { registerWorkTracker, trackWork, type WorkKind, type WorkSpan, type WorkTracker } from './work';
export {
  MATERIALIZED_META_KEY,
  MaterializedResourceContext,
  resourceStore,
  ResourceStore,
  type ProducedFamilyOptions,
  type ProducedKeyOptions,
  type ProducedKeyThrottle,
  type ResourceKeyOptions,
  type ResourceStoreOptions,
  type ResourceStoreStorage,
} from './resource/materialized';
export * from './errors';
export {
  addHookObserver,
  HOOK_OBSERVER_KEY,
  HOOK_TRACE_META_KEY,
  type HookObserver,
  type HookObserverHost,
  type HookTraceEntry,
  type HookTraceOutcome,
  type ObservedHook,
} from './hooks/hook-observers';
export * from './elicitation';
export * from './task';
export { default as LoggerRegistry } from './logger/logger.registry';
export * from '@frontmcp/guard';
// Remote MCP and the ESM loader; the classes and functions of every subsystem in ./subsystems load on first use under CommonJS
export type {
  McpClientConnection,
  McpRemoteClient,
  McpConnectionStatus,
  McpConnectionInfo,
  McpTransportType,
  McpHttpTransportOptions,
  McpWorkerTransportOptions,
  McpEsmTransportOptions,
  McpTransportOptions,
  McpStaticCredentials,
  McpRemoteAuthConfig,
  McpRemoteAuthContext,
  McpRemoteCapabilities,
  McpCapabilityChangeEvent,
  McpClientServiceOptions,
  McpConnectRequest,
  McpRemoteCallToolResult,
  McpRemoteReadResourceResult,
  McpRemoteGetPromptResult,
  McpCapabilityChangeCallback,
  McpConnectionChangeCallback,
  McpUnsubscribeFn,
  CapabilityCacheConfig,
  RetryOptions,
  CircuitState,
  CircuitBreakerOptions,
  HealthStatus,
  HealthCheckResult,
  HealthCheckOptions,
} from './remote-mcp';
export {
  McpClientService,
  CapabilityCache,
  withRetry,
  isTransientError,
  isConnectionError,
  isAuthError,
  CircuitBreaker,
  CircuitBreakerManager,
  CircuitOpenError,
  HealthChecker,
  HealthCheckManager,
  createRemoteToolContextClass,
  createRemoteResourceContextClass,
  createRemotePromptContextClass,
  buildRemoteToolRecord,
  buildRemoteResourceRecord,
  buildRemoteResourceTemplateRecord,
  buildRemotePromptRecord,
  createRemoteToolInstance,
  createRemoteResourceInstance,
  createRemoteResourceTemplateInstance,
  createRemotePromptInstance,
} from './subsystems';
export type {
  ParsedPackageSpecifier,
  EsmRegistryAuth,
  EsmCacheEntry,
  EsmCacheOptions,
  FrontMcpPackageManifest,
  ManifestPrimitiveKey,
  VersionResolutionResult,
  VersionResolverOptions,
  EsmLoadResult,
  EsmModuleLoaderOptions,
  VersionPollerOptions,
  VersionCheckResult,
  EsmToolExecuteHandler,
  EsmResourceReadHandler,
  EsmPromptExecuteHandler,
  EsmToolDefinition,
  EsmResourceDefinition,
  EsmPromptDefinition,
} from './esm-loader';
export {
  parsePackageSpecifier,
  isPackageSpecifier,
  buildEsmShUrl,
  ESM_SH_BASE_URL,
  esmRegistryAuthSchema,
  resolveRegistryToken,
  getRegistryUrl,
  DEFAULT_NPM_REGISTRY,
  satisfiesRange,
  maxSatisfying,
  isValidRange,
  isValidVersion,
  compareVersions,
  isNewerVersion,
  EsmCacheManager,
  normalizeEsmExport,
  frontMcpPackageManifestSchema,
  MANIFEST_PRIMITIVE_KEYS,
  VersionResolver,
  EsmModuleLoader,
  VersionPoller,
  createEsmToolContextClass,
  createEsmResourceContextClass,
  createEsmPromptContextClass,
  buildEsmToolRecord,
  buildEsmResourceRecord,
  buildEsmPromptRecord,
  createEsmToolInstance,
  createEsmResourceInstance,
  createEsmPromptInstance,
} from './subsystems';

// Lazy-zod: `z` is lazy by default for cold-start wins, `eagerZ` is the
// straight zod pass-through, `lazyZ` is the explicit factory form.
// See libs/lazy-zod/README.md for the rationale and POC numbers.
// Also mirror zod's `export default z` so `import z from '@frontmcp/lazy-zod'`
// (the namespace-default form) keeps working after migration.
export { default } from '@frontmcp/lazy-zod';
export {
  z,
  eagerZ,
  lazyZ,
  isLazy,
  forceMaterialize,
  LazyZodSchema,
  type InferLazy,
  // JSON-Schema helpers re-exported through the single zod boundary.
  toJSONSchema,
  type JSONSchema,
  // Zod v4 class values + type aliases, re-exported so consumers never
  // import from `zod` directly (per project convention).
  NEVER,
  ZodAny,
  ZodArray,
  ZodBigInt,
  ZodBoolean,
  ZodDate,
  ZodDefault,
  ZodDiscriminatedUnion,
  ZodEnum,
  ZodError,
  ZodIntersection,
  ZodLiteral,
  ZodNever,
  ZodNull,
  ZodNullable,
  ZodNumber,
  ZodObject,
  ZodOptional,
  ZodRecord,
  ZodString,
  ZodSymbol,
  ZodTuple,
  ZodType,
  ZodUndefined,
  ZodUnion,
  ZodUnknown,
  ZodVoid,
  type ZodTypeAny,
  type ZodRawShape,
  // Utility type aliases (z.infer / z.input / z.output)
  type infer,
  type input,
  type output,
} from '@frontmcp/lazy-zod';

// Schemas from any library: Zod, any Standard Schema (Valibot, ArkType, ...), TypeBox or a plain JSON Schema object
export {
  jsonSchema,
  type EntrySchema,
  type InferEntrySchema,
  type JsonSchemaObject,
  type StandardSchemaV1,
  type TypeBoxSchema,
  type TypedJsonSchema,
} from './schema';

// Re-export MCP types commonly needed by consumers
export type {
  // Result types (used as return type annotations in execute() methods)
  GetPromptResult,
  ReadResourceResult,
  CallToolResult,
  ListToolsResult,
  ListResourcesResult,
  ListResourceTemplatesResult,
  ListPromptsResult,
  CompleteResult,
  // Server/Client metadata (used by DirectClient interface)
  ServerCapabilities,
  Implementation,
  ClientCapabilities,
  // Content types (used in tool/prompt results)
  TextContent,
  ImageContent,
  PromptMessage,
} from '@frontmcp/protocol';

// Unified context for production-ready request handling
export {
  // Primary exports (new unified context)
  FrontMcpContext,
  Context,
  FrontMcpContextStorage,
  FRONTMCP_CONTEXT,
  FrontMcpContextProvider,
  // Trace context
  parseTraceContext,
  generateTraceContext,
  createChildSpanContext,
  // The tool whose execute() the calling code runs in, and the surface of the call it serves
  getRunningTool,
  getCallSurface,
  // The scope the running code's requests for client input are keyed in (protocol 2026-07-28)
  runInInputScope,
  getInputScope,
} from './context';
export type {
  FrontMcpContextArgs,
  FrontMcpContextConfig,
  RequestMetadata,
  RunningTool,
  TransportAccessor,
  TraceContext,
} from './context';
export type { CallSurface } from './common/availability';

// Tool change events for subscription
export type { ToolChangeEvent, ToolChangeKind, ToolChangeScope } from './tool/tool.events';

// Tool registry / instance / provider registry — exposed so plugins can
// register synthetic tools at runtime (e.g. plugin-skilled-openapi's
// internal-tool adapter for OpenAPI operations).
export { default as ToolRegistry } from './tool/tool.registry';
export { ToolInstance } from './tool/tool.instance';
export { default as ProviderRegistry } from './provider/provider.registry';
export { createContainer } from './provider/create-container';
export { storeProvider } from './provider/store.provider';
export type { CreateContainerOptions, FrontMcpContainer } from './provider/create-container';
export { sqliteStorageProvider, SqliteStorageToken } from './storage/sqlite-storage.provider';
export type { SqliteStorageProviderOptions } from './storage/sqlite-storage.provider';
export type { OffloadCallOptions, OffloadFunction, OffloadModuleRef } from './offload/offload.types';

// Job exports - saved, discoverable, triggerable executions
export {
  JobRegistry,
  JobInstance,
  JobPermissionGuard,
  JobExecutionManager,
  JobAdmission,
  JobEmitter,
  JobRunResource,
  jobRunUri,
  mayAccessRun,
} from './subsystems';
export type {
  JobRegistryInterface,
  IndexedJob,
  JobChangeEvent,
  JobChangeKind,
  JobChangeScope,
  ExecuteJobOptions,
  ExecuteWorkflowOptions,
  InlineJobResult,
  BackgroundJobResult,
  JobExecutionManagerOptions,
  JobAdmissionGate,
  JobAdmissionOptions,
  JobAdmissionScope,
  JobAdmissionSlot,
  JobsConfig,
  JobsStoreConfig,
  JobsDetachedConfig,
} from './job';
export type {
  JobStateStore,
  JobRunRecord,
  JobRunnerInfo,
  JobRunRunner,
  WorkflowRunRecord,
  JobExecutionState,
  JobRunProgress,
  JobDefinitionStore,
} from './job';
export { JOB_WORKER_MARKER } from './front-mcp/detached-job.flag';

// Job-management tool classes (issue #408 — opt-in manual registration via
// @App({ tools: [...] }) when finer-grained control than auto-registration
// is needed, e.g. to omit cancel_job in production).
export { ExecuteJobTool, GetJobStatusTool, CancelJobTool, ListJobsTool, RegisterJobTool } from './subsystems';

// Workflow exports - managed multi-step job pipelines
export {
  WorkflowRegistry,
  WorkflowInstance,
  WorkflowEngine,
  WorkflowStepExecutor,
  WorkflowEmitter,
} from './subsystems';
export type {
  WorkflowRegistryInterface,
  IndexedWorkflow,
  WorkflowChangeEvent,
  WorkflowChangeKind,
  WorkflowChangeScope,
} from './workflow';

// Workflow-management tool classes (issue #408)
export {
  ExecuteWorkflowTool,
  GetWorkflowStatusTool,
  ListWorkflowsTool,
  RegisterWorkflowTool,
  RemoveWorkflowTool,
  UpdateWorkflowTool,
} from './subsystems';

// Channel exports - push-based notification channels for Claude Code
export {
  ChannelInstance,
  ChannelRegistry,
  ChannelEmitter,
  ChannelNotificationService,
  ChannelEventBus,
  ChannelReplyTool,
} from './subsystems';
export type {
  ChannelRegistryInterface,
  IndexedChannel,
  ChannelChangeEvent,
  ChannelChangeKind,
  ChannelChangeScope,
  ChannelReplyInput,
  RegisterChannelCapabilitiesArgs,
  ChannelCapabilitiesResult,
} from './channel';

// Event exports - MCP Events (SEP-3415): event types clients list and subscribe to
export {
  EventInstance,
  EventRegistry,
  // The limits of subscriptions: how long a poll lease lasts, how often lapsed ones are swept, how many are held
  MAX_OPEN_STREAMS,
  MAX_POLL_LEASES,
  POLL_LEASE_INTERVALS,
  POLL_LEASE_MIN_MS,
  POLL_LEASE_SWEEP_INTERVAL_MS,
  SUBSCRIPTION_SWEEP_INTERVAL_MS,
  SUSPEND_AFTER_FAILURES,
  SUSPEND_AFTER_MS,
  SUSPEND_AFTER_WAITING,
  pollLeaseMs,
} from './subsystems';
export type {
  EventCapabilities,
  EventRegistryInterface,
  ServedEvent,
  RegisterEventCapabilitiesArgs,
  EventCapabilitiesResult,
  EventDialect,
  EventSubscriberIdentity,
  EventOwnerIdentity,
  EventSubscriptionEnding,
  EventSubscriptionRecord,
  EventSubscriptionStatus,
  EventSubscriptionStore,
  EventSubscriptionWithoutSecrets,
  EventSubscriptions,
  EventWebhookDelivery,
  EventDeliveryOutcome,
  EventDeliveryPlan,
  EventDeliveryRecord,
  EventMetrics,
  EventOutbox,
  EventPublishEndpoint,
  EventBuffer,
  EventPollLeases,
  EventReader,
  EventStream,
  EventStreamNotification,
  EventStreams,
  EventReplays,
  EventReplayState,
  EventTerminationError,
  EventPollSubscriptionInfo,
  EventStreamSubscriptionInfo,
  EventSubscriberSummary,
  EventSubscriptionInfo,
  EventSubscriptionInfoBase,
  EventWebhookSubscriptionDelivery,
  EventWebhookSubscriptionInfo,
} from './event';
export { EVENTS_EXTENSION_ID } from '@frontmcp/protocol';
export type { EventDefinition, EventDeliveryMode, EventOccurrence } from '@frontmcp/protocol';
// The MCP files extension (experimental): file arguments, their checked bytes, downloads, and where bytes are kept
export { fileInput } from './files/file-input';
export { fileInputJsonSchema, type FileInputOptions } from './files/file-schema';
export { MemoryFileStorage } from './subsystems';
export type { MemoryFileStorageOptions } from './files/memory-file-storage';
export type {
  DownloadTargetRequest,
  FileRouteRequest,
  FileStorage,
  FileTargetLocation,
  IssuedDownloadTarget,
  IssuedUploadTarget,
  StagedUpload,
  UploadTargetRequest,
} from './files/file-storage.types';
export type { FileHandle, FileOffer, OfferedFile, ToolFiles } from './files/tool-files.types';
export { FILES_EXTENSION_ID } from '@frontmcp/protocol';
export type {
  DownloadTarget,
  FileDigest,
  FileInput,
  FileInputDescriptor,
  FilesExtensionSettings,
  UploadRequiredResult,
  UploadTarget,
} from '@frontmcp/protocol';
// The client side of the MCP Skills extension (SEP-2640): list, get and read skills, each file checked
export { SkillsExtensionClient, SkillVerificationError, skillEntryProblems } from './subsystems';
export type {
  InvalidSkillEntry,
  SkillDirectoryResource,
  SkillFile,
  SkillsClientOptions,
  SkillsClientTransport,
  SkillsPage,
  SkillsServerCapabilities,
  SkillVerificationReason,
} from './skill-client';
// The client side of MCP Events: subscribe as a client, and receive webhook deliveries
export {
  EventsClient,
  createEventWebhookReceiver,
  EventRequestError,
  EventsNotSupportedError,
  httpEventsTransport,
  EventSubscriptionTerminatedError,
  DuplicateEventSubscriptionError,
  NoCompatibleDeliveryModeError,
} from './subsystems';
export type {
  EventCursorStore,
  EventsServerSettings,
  EventsClientOptions,
  EventsClientTransport,
  EventSubscribeOptions,
  EventSubscription,
  EventsStreamNotification,
  EventsWebhookConfig,
  EventWebhookDeliveryInfo,
  EventWebhookListener,
  EventWebhookReceiver,
  EventWebhookReceiverOptions,
  EventWebhookRegistration,
  EventWebhookRegistrationOptions,
  EventWebhookRequest,
  EventWebhookResponse,
} from './event-client';

// Skill exports - skills are knowledge/workflow packages for multi-step tasks
export {
  // Registry
  SkillRegistry,
  // Instance
  SkillInstance,
  createSkillInstance,
  // Events
  SkillEmitter,
  // Providers
  MemorySkillProvider,
  // Base class for skill storage outside the server, installed with SkillRegistry.setExternalProvider()
  ExternalSkillProviderBase,
  // Validator
  SkillToolValidator,
  // Factory
  createSkillStorageProvider,
  createMemorySkillProvider,
  // Utilities
  normalizeSkill,
  isSkillRecord,
  formatSkillForLLM,
  // Directory loader (used by user-defined directory-based skills)
  loadSkillDirectory,
  scanSkillResources,
  skillDir,
  // Initialize-instructions composition
  buildSkillsCatalogSummary,
  composeInitializeInstructions,
  composeCallerInstructions,
  buildChannelInstructions,
  // A plugin's runtime skills, which the initialize instructions wait for and point to
  SkillCatalogSourceToken,
  // A decision model for skill search (skillsConfig.decision), such as OpenAI's Decisions API or Jev
  decisionsApiDecider,
  // Skill audit log helper (Edge-runtime-safe factory injection)
  setSkillAuditFactory,
  hasSkillAuditFactory,
  // Runs skills through the hookable `skills:filter` flow before a surface serves them
  filterServableSkills,
  // Skills HTTP endpoint auth
  authorizeSkillHttpRequest,
  createSkillHttpAuthValidator,
  SkillHttpAuthValidator,
  // Thrown by validateAllTools() when a 'strict' skill references a missing tool
  SkillValidationError,
  // A plugin's runtime skills aren't loaded yet: the skill surfaces answer with it, retryable
  SkillBundleNotLoadedError,
  // A skill:// URI that serves nothing the caller may read: -32602 on every protocol revision
  SkillResourceNotFoundError,
  // The per-skill limits of the MCP Skills extension (SEP-2640)
  SKILL_LIMITS,
} from './skill';
export type {
  SkillAuditFactory,
  AuditModuleShape,
  SkillHttpAccess,
  SkillHttpAuthContext,
  SkillHttpAuthResult,
  SkillHttpAuthValidatorOptions,
} from './skill';
export type {
  SkillRegistryInterface,
  RegisterSkillContentOptions,
  RegisteredSkillContent,
  IndexedSkill,
  SkillChangeEvent,
  SkillChangeKind,
  SkillChangeScope,
  SkillStorageProvider,
  SkillStorageProviderType,
  ExternalSkillMode,
  ExternalSkillProviderOptions,
  ExternalSkillSearchOptions,
  ExternalSkillListOptions,
  SkillSyncStateStore,
  SkillSyncState,
  SkillSyncEntry,
  SkillSyncStatus,
  SkillSearchOptions,
  SkillSearchResult,
  SkillLoadResult,
  SkillListOptions,
  SkillListResult,
  ToolValidationResult,
  SkillStorageFactoryOptions,
  SkillStorageFactoryResult,
  InjectInstructionsPolicy,
  CallerInstructionsOptions,
  InstructionsScope,
  SkillCatalogSource,
  SkillCatalogPointers,
  DecisionsApiDeciderOptions,
  SkillDecider,
  SkillDecision,
  SkillDecisionCandidate,
  SkillDecisionOptions,
  SkillDecisionRequest,
  SkillEmbeddingOptions,
  SkillIndexCache,
  SkillIndexScoring,
  SkillValidationReport,
  SkillValidationResult,
  SyncResult,
  SkillSessionManager,
  SkillsExtensionEntry,
  SkillFileEntry,
} from './skill';

// Agent exports - only user-facing APIs
export {
  // Decorator and builder
  Agent,
  FrontMcpAgent,
  agent,
  frontMcpAgent,
  // Context class
  AgentContext,
  withConfig,
} from './agent';
export type {
  AgentMetadata,
  AgentLlmConfig,
  AgentLlmBuiltinConfig,
  AgentSwarmConfig,
  AgentExecutionConfig,
  AgentType,
  WithConfig,
  AgentLlmAdapter,
  AgentPrompt,
  AgentMessage,
  AgentCompletion,
  AgentThinkingBlock,
  AgentToolCall,
  AgentToolDefinition,
} from './agent';

// LLM Adapters (direct SDK wrappers)
export { OpenAIAdapter, AnthropicAdapter } from './agent/adapters';
export type {
  OpenAIAdapterConfig,
  OpenAIApiMode,
  AnthropicAdapterConfig,
  AnthropicAdapterOptions,
} from './agent/adapters';

export const ToolHook = /* @__PURE__ */ FlowHooksOf('tools:call-tool');
export const ListToolsHook = /* @__PURE__ */ FlowHooksOf('tools:list-tools');
// Exported so that its flow lands in the public type graph and `FlowHooksOf('tools:filter')` typechecks
export type { default as FilterToolsFlow } from './tool/flows/filter-tools.flow';
export const HttpHook = /* @__PURE__ */ FlowHooksOf('http:request');
// `@HttpRoute` requests: the stages of `http:route`, from checkIpFilter through checkAppGrant to handle
export const HttpRouteHook = /* @__PURE__ */ FlowHooksOf('http:route');
export type { default as HttpRouteFlow } from './http-route/flows/http.route.flow';
// People sign-in for `@HttpRoute` pages: a tool hands a person a sign-in link with `this.get(LoopbackTokenAuth).createCode()`
export { LoopbackTokenAuth, PEOPLE_SESSION_COOKIE } from '@frontmcp/auth';
export type { PeopleAuthOption, PeopleSession } from '@frontmcp/auth';

// Custom authorization-UI primitives (#469) are configured via the `auth.ui`
// slot→file map + `auth.extras` name→handler map on the auth config — there is
// no decorator and no class. The `AuthSlot` / `AuthUiMap` / `AuthExtraHandler` /
// `AuthExtraContext` / `AuthExtraResult` types are surfaced via the auth options
// re-export (`@frontmcp/auth` → `./common`), and the SSR machinery (registry,
// page assembly) is internal.

// OAuth flow hooks (local-mode authorization server). Exported so the OAuth AS
// flow augmentations land in the public type graph and `FlowHooksOf('oauth:*')`
// typechecks for consumers — no more `as any` to hook login/callback/token (#460).
export const OAuthAuthorizeHook = /* @__PURE__ */ FlowHooksOf('oauth:authorize');
export const OAuthCallbackHook = /* @__PURE__ */ FlowHooksOf('oauth:callback');
export const OAuthTokenHook = /* @__PURE__ */ FlowHooksOf('oauth:token');
export const OAuthRegisterHook = /* @__PURE__ */ FlowHooksOf('oauth:register');

// Resource hooks
export const ResourceHook = /* @__PURE__ */ FlowHooksOf('resources:read-resource');
export const ListResourcesHook = /* @__PURE__ */ FlowHooksOf('resources:list-resources');
export const ListResourceTemplatesHook = /* @__PURE__ */ FlowHooksOf('resources:list-resource-templates');

// Prompt and completion hooks. Exported so their flow augmentations land in the public type graph
// and `FlowHooksOf('prompts:get-prompt' | 'prompts:list-prompts' | 'completion:complete')` typechecks
// for consumers (#678).
export const PromptHook = /* @__PURE__ */ FlowHooksOf('prompts:get-prompt');
export const ListPromptsHook = /* @__PURE__ */ FlowHooksOf('prompts:list-prompts');
export const CompletionHook = /* @__PURE__ */ FlowHooksOf('completion:complete');

// Agent hooks
export const AgentCallHook = /* @__PURE__ */ FlowHooksOf('agents:call-agent');

// Job hooks: every attempt of a job runs `jobs:execute-job`, inline or in the background, each retry
// and each workflow step (#700)
export const JobHook = /* @__PURE__ */ FlowHooksOf('jobs:execute-job');

// Channel hooks
export const ChannelSendHook = /* @__PURE__ */ FlowHooksOf('channels:send-notification');
export const ChannelListHook = /* @__PURE__ */ FlowHooksOf('channels:list');

// Event hooks
export const ListEventsHook = /* @__PURE__ */ FlowHooksOf('events:list');
export type { default as ListEventsFlow } from './event/flows/list-events.flow';
export const EventSubscribeHook = /* @__PURE__ */ FlowHooksOf('events:subscribe');
export type { default as EventSubscribeFlow } from './event/flows/event-subscribe.flow';
export const EventUnsubscribeHook = /* @__PURE__ */ FlowHooksOf('events:unsubscribe');
export type { default as EventUnsubscribeFlow } from './event/flows/event-unsubscribe.flow';
export const EventPublishHook = /* @__PURE__ */ FlowHooksOf('events:publish');
export type { default as EventPublishFlow } from './event/flows/event-publish.flow';
export const EventDeliverHook = /* @__PURE__ */ FlowHooksOf('events:deliver');
export type { default as EventDeliverFlow } from './event/flows/event-deliver.flow';
// Every end of a webhook subscription: unsubscribed, expired or terminated, once across every process (#1489)
export const EventEndedHook = /* @__PURE__ */ FlowHooksOf('events:ended');
export type { default as EventEndedFlow } from './event/flows/event-ended.flow';
export const EventPublishHttpHook = /* @__PURE__ */ FlowHooksOf('events:publish-http');
export type { default as EventPublishHttpFlow } from './event/flows/event-publish-http.flow';
export const EventPollHook = /* @__PURE__ */ FlowHooksOf('events:poll');
export type { default as EventPollFlow } from './event/flows/event-poll.flow';
export const EventStreamHook = /* @__PURE__ */ FlowHooksOf('events:stream');
export type { default as EventStreamFlow } from './event/flows/event-stream.flow';

// Built-in flows no other export reaches. Exporting them puts their `ExtendFlows` entries in the published type graph,
// so `FlowHooksOf()`, `FlowCtxOf` and `@Flow` accept every flow name FrontMCP runs.
export type { default as AuthVerifyFlow } from './auth/flows/auth.verify.flow';
export type { default as SessionVerifyFlow } from './auth/flows/session.verify.flow';
export type { default as OauthAuthUiExtraFlow } from './auth/flows/oauth.auth-ui.flow';
export type { default as OauthConnectFlow } from './auth/flows/oauth.connect.flow';
export type { default as OauthProviderCallbackFlow } from './auth/flows/oauth.provider-callback.flow';
export type { default as OauthUserInfoFlow } from './auth/flows/oauth.userinfo.flow';
export type { default as WellKnownJwksFlow } from './auth/flows/well-known.jwks.flow';
export type { default as WellKnownAsFlow } from './auth/flows/well-known.oauth-authorization-server.flow';
export type { default as WellKnownPrmFlow } from './auth/flows/well-known.prm.flow';
export type { default as WellKnownMcpRegistryAuthFlow } from './mcp-registry/flows/well-known.mcp-registry-auth.flow';
export type { default as WellKnownAiCatalogFlow } from './mcp-registry/flows/well-known.ai-catalog.flow';
export type { default as ServerCardFlow } from './mcp-registry/flows/server-card.flow';
export type { default as ElicitationRequestFlow } from './elicitation/flows/elicitation-request.flow';
export type { default as ElicitationResultFlow } from './elicitation/flows/elicitation-result.flow';
export type { default as SetLevelFlow } from './logging/flows/set-level.flow';
export type { default as SharedIdentifyFlow } from './shared/flows/shared.identify.flow';
export type { default as SharedDrainFlow } from './shared/flows/shared.drain.flow';
export type { default as SubscribeResourceFlow } from './resource/flows/subscribe-resource.flow';
export type { default as UnsubscribeResourceFlow } from './resource/flows/unsubscribe-resource.flow';
export type { default as HttpIpFilterFlow } from './scope/flows/http.ip-filter.flow';
export type { default as ChannelWebhookQuotaFlow } from './channel/flows/channel-webhook-quota.flow';
export type { default as HandleMcp20260728Flow } from './transport/flows/handle.mcp-20260728.flow';

// `this.wagRegistry` (`auth.assertionGrants.registry`): a type export, so its augmentation is public and its code stays lazy
export type { ContextWagRegistry } from './auth/wag/wag-registry.context';
// The same for `this.orchestration`, `this.secureStore` and `this.credentials`
export type {} from './auth/authorization/orchestrated.context-extension';
export type {} from './auth/secure-store/secure-store.context-extension';
export type {} from './auth/credentials/credentials.context-extension';
export type { default as HandleSseFlow } from './transport/flows/handle.sse.flow';
export type { default as HandleStatelessHttpFlow } from './transport/flows/handle.stateless-http.flow';
export type { default as HandleStreamableHttpFlow } from './transport/flows/handle.streamable-http.flow';
export type { default as ExecuteJobFlow } from './job/flows/execute-job.flow';
export type { default as ListSkillsFlow } from './skill/flows/list-skills.flow';
export type { default as GetSkillFlow } from './skill/flows/get-skill.flow';
export type { default as ReadSkillDirectoryFlow } from './skill/flows/read-skill-directory.flow';
export type { JobAttemptOutcome, JobAttemptWorkflowStep, JobRunRecorder } from './job';

// Whether a plugin's hooks judge an entry, so its list hooks follow its own gate
export { isEntryGatedBy } from './hooks/hook-coverage';
export type { HookGatedEntry } from './hooks/hook-coverage';

// The tool a name reaches, as tools/call finds it, and whether a tool is for its MCP Apps page only
export { lookupTool } from './common/utils/tool-lookup.utils';
export { serverKeyPart } from './common/utils/server-keys.utils';
export { isAppOnlyTool } from './tool/ui/app-only-tools';
// For FrontMCP's own plugins, as the tools/call gate judges it: why a tool's `authorities` hide it from a caller, and
// whether they refuse the caller, for one call or whatever its arguments are
export { authoritiesHiding, isToolRefusedTo } from './tool/tool-call-gate';
// For FrontMCP's own plugins, as every list judges it: whether an entry's `authorities` let the caller see it
export { isListedByAuthorities } from './surface/entry-authorized';
// For FrontMCP's own plugins, as `skills/list` and `skills/load` judge it: which skills the server serves a caller, by the
// apps their token was granted and the skills' `authorities`
export { skillsServedTo } from './skill';
// For FrontMCP's own adapters: whether a header or a field is named as one that carries a credential
export { isCredentialName } from './scope/flows/request-log.redaction';
// For FrontMCP's own plugins: the apps the caller's token was granted; undefined when nothing limits them
export { appGrantOf } from './auth/authorized-apps.utils';
// For own code that signs an "authorize this app" ticket with `signIncrementalAuthTicket()` of `@frontmcp/auth`
export { incrementalTicketAudience } from './auth/authorized-apps.utils';

// ─────────────────────────────────────────────────────────────────────────────
// Built-in Plugins
// ─────────────────────────────────────────────────────────────────────────────

// ConfigPlugin - Environment variable management (built-in, no separate install required)
export {
  ConfigPlugin,
  ConfigService,
  ConfigMissingError,
  ConfigValidationError,
  ConfigPluginConfigToken,
  getConfig,
  tryGetConfig,
  // Env loader utilities
  loadEnvFiles,
  parseEnvContent,
  parseEnvContentSync,
  populateProcessEnv,
  // Schema-based env mapping utilities
  pathToEnvKey,
  setNestedValue,
  getNestedValue,
  extractSchemaPaths,
  mapEnvToNestedConfig,
  // Config loader
  loadConfig,
  deepMerge,
} from './builtin/config';
export type {
  ConfigPluginOptions,
  ConfigPluginOptionsInput,
  ParsedEnvConfig,
  ConfigLoaderOptions,
  // Config resolver types
  ConfigEntityType,
  ConfigResolutionContext,
  ConfigResolver,
} from './builtin/config';

// CallRecorderPlugin - records client calls as redacted JSONL for replaySession() (built-in)
export { CallRecorderPlugin } from './builtin/call-recorder';
export type {
  CallRecorderPluginOptions,
  CallRecorderPluginOptionsInput,
  CallRecord,
  CallRecordError,
  RecordedMethod,
} from './builtin/call-recorder';

// Config resolver functions
export {
  normalizeNameForEnv,
  normalizePathSegment,
  generateFallbacks,
  generateEnvFallbacks,
  resolveWithFallbacks,
  createContextResolver,
  createDirectResolver,
} from './builtin/config';

// ─────────────────────────────────────────────────────────────────────────────
// Direct Server Access (Programmatic / In-Memory / Stdio)
// ─────────────────────────────────────────────────────────────────────────────

// Connect utilities - create DirectClient connections with LLM-aware formatting
export { connect, connectOpenAI, connectClaude, connectLangChain, connectVercelAI } from './direct';
export type {
  DirectClient,
  ConnectOptions,
  LLMConnectOptions,
  SessionOptions,
  CallToolOptions,
  ClientInfo,
  LLMPlatform,
  SearchSkillsOptions,
  SearchSkillsResult,
  SkillSearchResultItem,
  LoadSkillsFormat,
  LoadSkillsOptions,
  LoadSkillsResult,
  LoadedSkillItem,
  LoadedSkillMarkdownItem,
  ListSkillsOptions,
  ListSkillsResult,
  ElicitationRequest,
  ElicitationResponse,
  ElicitationHandler,
  CompleteOptions,
  McpLogLevel,
  SkillAssetEntry,
  SkillAssetManifest,
} from './direct';

// LLM platform utilities (for advanced use)
export {
  detectPlatform,
  formatToolsForPlatform,
  formatResultForPlatform,
  providerToolNamesFor,
  PLATFORM_CLIENT_INFO,
} from './direct';
export type {
  OpenAITool,
  ClaudeTool,
  LangChainTool,
  VercelAITool,
  VercelAITools,
  FormattedToolResult,
  JsonToolResult,
  FormattedTools,
} from './direct';

// DirectClient Job/Workflow types (for client-side operations)
export type {
  ListJobsOptions,
  ListJobsResult,
  JobExecutionResult,
  JobStatusResult,
  ListWorkflowsOptions,
  ListWorkflowsResult,
  WorkflowExecutionResult,
  WorkflowStatusResult,
} from './direct';

// Direct MCP Server - legacy programmatic access without HTTP transport
export type {
  DirectMcpServer,
  DirectAuthContext,
  DirectCallOptions,
  DirectListOptions,
  DirectRequestMetadata,
  DirectServerOptions,
  DirectWorkerEnv,
  RuntimeToolDefinition,
  RuntimeToolExecuteContext,
} from './direct';

// create() factory — flat-config direct server creation
export { create, clearCreateCache } from './direct';
export type { CreateConfig } from './direct';

// Build manifest: the server's entries with their schemas (`frontmcp.manifest.json`), and its lint
export {
  buildManifest,
  findBudgetOverruns,
  lintServerManifest,
  serverManifestSchema,
  SERVER_MANIFEST_FILE,
  SERVER_MANIFEST_VERSION,
} from './manifest';
export type {
  BudgetedSurface,
  ManifestApp,
  ManifestEntryKind,
  ManifestFinding,
  ManifestFindingRule,
  ManifestPrompt,
  ManifestResource,
  ManifestResourceTemplate,
  ManifestSkill,
  ManifestTool,
  ServerManifest,
} from './manifest';

// What `frontmcp build --target cloudflare` finds and hands over a server's widget and skill files with
export { declaredIn } from './common/utils/caller-dir.utils';
export { readSkillFilesWith, type SkillFileReader, type SkillFileStats } from './skill/skill-files';
export { listServerFiles } from './manifest';
export { registerBundledFiles } from './subsystems';
export type { BundledFiles, BundledSkillFile, ServerFiles, ServerSkill, ServerWidget } from './manifest';

// A custom HTTP host (`http.hostFactory`) extends HostServerAdapter; the web-fetch helpers take a Scope
export { HostServerAdapter, hostKit, type HostKit } from './server/adapters/base.host.adapter';
export type {
  DeriveHostValidation,
  ExpressHostAdapterOptions as HostAdapterOptions,
  HostValidation,
  RequestTimeouts,
} from './server/adapters/host-adapter.shared';
export type { UserContentServer } from './server/adapters/host-kit';
export type { BodyReader } from './server/adapters/utf8-json.body';
export type { Scope } from './scope/scope.instance';

// In-memory server for MCP SDK Client integration
// HTTP refusals on the MCP endpoint: JSON-RPC error envelopes built by the error contract
export { mcpRefusal } from './transport/mcp-refusal';
export type { JsonRpcId, McpRefusalBody, McpRefusalOptions, McpRefusalOutput } from './transport/mcp-refusal';
export { createInMemoryServer } from './transport/in-memory-server';
export type { CreateInMemoryServerOptions, InMemoryServerResult } from './transport/in-memory-server';

export { ServerClock } from './subsystems';
export type { ServerClockOptions } from './clock/server-clock';
export type { GraphHostOptions } from './front-mcp/front-mcp';

// Web-standard fetch handler (Cloudflare Workers / Deno / Bun) — no Express/Node shim
export {
  createDeferredServerBuild,
  createServerFetchHandler,
  createWebFetchHandler,
  runHttpRequestFlowWeb,
  startupFailureResponse,
  type DeferredServerBuild,
} from './transport/web-fetch-handler';
export type {
  WebFetchHandler,
  CreateWebFetchHandlerOptions,
  WebFetchCorsOptions,
  WebFetchSessionRouter,
  FetchHandlerCtx,
} from './transport/web-fetch-handler';

// MCP protocol 2026-07-28 — client + protocol helpers.
//
// Exported for consumers building a 2026 client (remote proxies, tests, tooling):
// FrontMCP's implementation, which also speaks FrontMCP's tasks and events
// extensions.
export {
  McpStatelessClient,
  McpStatelessError,
  RemoteTask,
  RemoteTaskCancelledError,
  RemoteTaskFailedError,
  RemoteTaskProtocolError,
  RemoteTaskWaitError,
  TASKS_CLIENT_CAPABILITY,
} from './transport/mcp-20260728';
export type {
  McpStatelessCallOptions,
  McpStatelessClientOptions,
  McpStatelessInputHandlers,
  McpStatelessToolStart,
  RemoteTaskReference,
  RemoteTaskState,
  RemoteTaskStatus,
  RemoteTaskWaitOptions,
} from './transport/mcp-20260728';
export { validateHeaderParams, buildParamHeaders, buildMcpRequestHeaders } from './transport/mcp-20260728';
export { FRONTMCP_SUPPORTED_PROTOCOL_VERSIONS, TASKS_EXTENSION_ID } from './transport/mcp-20260728';
// Remote-proxy adapter so a FrontMCP server can proxy a 2026-07-28 remote.
export { McpStatelessClientAdapter, negotiateRemoteProtocol } from './subsystems';
export { PROTOCOL_2026_07_28 } from '@frontmcp/protocol';

// Web-standard MCP transport helpers — stateless runner + persistent (Durable
// Object) session builder, for the Cloudflare DO session host.
export { runWebStandardMcp, buildPersistentWebStandardMcp } from './transport/web-standard-mcp';
export { forwardToHostedSession, isHostedSessionId, openHostedSession } from './transport/hosted-session';
// Background runs handed over to a place of their own, for the Cloudflare Durable Object that runs them.
export { handedOverWork, isSealedRun } from './subsystems';
export type { HandedOverRunServer, HandedOverWork } from './background-run/handed-over-run';
export type {
  BackgroundRunAddress,
  BackgroundRunHost,
  BackgroundRunKind,
  HandedOverRun,
} from './background-run/background-run.types';
// What changes in one place of a server, for the streams that are open in others.
export type { ChangeHubHost } from './notification/change-hub';
export { NotificationHubUnavailableError } from './errors/notification-hub.errors';
// What a background run tells the client of a session that another Durable Object holds.
export { SessionMessageReader, SessionMessageSender } from './subsystems';
export type { SessionMessageHost } from './notification/session-messages';
export type { WebStandardMcpPair, RunWebStandardMcpOptions } from './transport/web-standard-mcp';
export type { PersistentSessionOwnerStore } from './transport/persistent-session-owner';

// Transport types
export type { TransportType, TransportKey } from './transport/transport.types';
export { STATELESS_SESSION_ID } from './transport/transport.types';
export { buildScopedServerOptions } from './transport/build-scoped-server-options';

// The transports and SSE event stores `@frontmcp/sdk/transport` also exports, which the CommonJS build loads on first use
export {
  RecreateableStreamableHTTPServerTransport,
  RecreateableSSEServerTransport,
  SSEServerTransport,
  createEventStore,
  MemoryEventStore,
  RedisEventStore,
} from './subsystems';

// ─────────────────────────────────────────────────────────────────────────────
// MCP Apps (ext-apps) Support
// ─────────────────────────────────────────────────────────────────────────────

// ext-apps message handler for bidirectional widget communication
export {
  ExtAppsMessageHandler,
  createExtAppsMessageHandler,
  EXT_APPS_ERROR_CODES,
  ExtAppsError,
  ExtAppsMethodNotFoundError,
  ExtAppsInvalidParamsError,
  ExtAppsNotSupportedError,
  ExtAppsToolNotFoundError,
} from './ext-apps';

export type {
  // Core message params
  ExtAppsCallServerToolParams,
  ExtAppsUpdateModelContextParams,
  ExtAppsSpecUpdateModelContextParams,
  ExtAppsOpenLinkParams,
  // Display and lifecycle
  ExtAppsDisplayMode,
  ExtAppsSetDisplayModeParams,
  ExtAppsCloseParams,
  // Logging
  ExtAppsLogLevel,
  ExtAppsLogParams,
  ExtAppsMcpLogLevel,
  ExtAppsLogMessageParams,
  // Widget-defined tools
  ExtAppsRegisterToolParams,
  ExtAppsUnregisterToolParams,
  // Capabilities
  ExtAppsHostCapabilities,
  ExtAppsWidgetCapabilities,
  // Initialization
  ExtAppsInitializeParams,
  ExtAppsInitializeResult,
  // Handler context
  ExtAppsHandlerContext,
  ExtAppsMessageHandlerOptions,
  // JSON-RPC types
  ExtAppsJsonRpcRequest,
  ExtAppsJsonRpcResponse,
  ExtAppsJsonRpcNotification,
} from './ext-apps';

// The `/metrics` endpoint (`metrics.enabled`): its service and routes, for a host that registers them itself
export {
  MetricsService,
  registerMetricsRoutes,
  MetricsObservabilityMissingError,
  MetricsPathConflictError,
  MetricsTokenNotConfiguredError,
  BUILTIN_COUNTERS,
  type MetricsResponse,
  type MetricsRouteServer,
} from './metrics';

// ─────────────────────────────────────────────────────────────────────────────
// Auth Session Stores
// ─────────────────────────────────────────────────────────────────────────────

// Orchestrated token store for upstream provider tokens
export { InMemoryOrchestratedTokenStore, type InMemoryOrchestratedTokenStoreOptions } from '@frontmcp/auth';

// Whether a subject names no signed-in caller (missing, empty, or an `anon:…` placeholder), for
// plugins that key state by the caller the way the SDK does
export { isAnonymousSubject } from '@frontmcp/auth';

// The caller's tenant (`auth.tenant`), which every per-user store adds to its key when the server sets it
export { tenantOf } from '@frontmcp/auth';

// The signed-in caller with its issuer and tenant, for plugins that keep state per caller
export { principalScopeIdentity } from './auth/session-scope-identity';
export { callerOf, keptIssuerOf, type CallerName } from './common/utils/issuer-subject.utils';
export { isPrincipalIdentity, principalIssuerOf, qualifiedSubject } from '@frontmcp/auth';

// The auth info of a caller a host names in process, for the official plugins that run flows for one. No API to build
// on, but it has to stay in the types, which these plugins compile with
export { withHostIssuer } from './auth/session-scope-identity';

// Whether two auth infos name two different callers, for plugins that keep state per caller
export { isOtherCaller } from './context/request-owner';

// The changes to callers' kept authProviders credentials, which a plugin can listen to
export { CREDENTIAL_CHANGES, CredentialChanges } from './auth/vault/credential-changes';
export type {
  CredentialChangeEvent,
  CredentialChangeListener,
  CredentialChangeType,
  CredentialPrincipal,
  CredentialUseEvent,
  CredentialUseListener,
  CredentialUseType,
  ConnectRefusalReason,
  CredentialAuditOptions,
  CredentialRevokeContext,
  CredentialRevokeFn,
  CredentialRevokeReason,
  CredentialConnectionOptions,
} from '@frontmcp/auth';
// What a credential connection id is (#1678), for a tool's input that names one of the caller's connections
export { CREDENTIAL_CONNECTION_PATTERN } from '@frontmcp/auth/schemas';
// The `credential.audit` log lines of authProvidersVault.audit, and the hash they log for an id
export { credentialAuditId, type CredentialAuditRecord } from './auth/vault/credential-audit';
