// tools/flows/call-tool.flow.ts
import { AuthorityDeniedError, resolveRequiredScopes } from '@frontmcp/auth';
import {
  ExecutionTimeoutError,
  resolvePartitionKey,
  withTimeout,
  type GuardManager,
  type SemaphoreTicket,
} from '@frontmcp/guard';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { CallToolRequestSchema, CallToolResultSchema, frameworkMcpError, type AuthInfo } from '@frontmcp/protocol';
import type { ToolResponseContent } from '@frontmcp/uipack/adapters';
import {
  awaitOutsideRequest,
  escapeControlCharacters,
  findNonFiniteNumber,
  getRuntimeContext,
  isDebug,
  isDevelopment,
  randomUUID,
  sha256Hex,
} from '@frontmcp/utils';

import {
  callerClientProfile,
  fitToolAnswer,
  measureAnswer,
  meteringEnabled,
  outputSchemaMismatch,
  recordAnswerCost,
  shapeToolAnswer,
} from '../../answer';
import { assertAppLoaded, loadAppOfPlaceholder } from '../../app/lazy/lazy-placeholders';
import { callerOfInput, findPersonTool } from '../../app/person-entries.utils';
import { loadRemoteAppCapabilities } from '../../app/remote-capabilities.utils';
import { appIdOfEntry, appNotGrantedError } from '../../auth/app-grant';
import { getAuthorizedAppIds } from '../../auth/authorized-apps.utils';
import { getConsentedToolIds, isToolConsented } from '../../auth/consent.utils';
import { enforcePublicAccess, publicAccessFor } from '../../auth/public-access.utils';
import { connectCodePromptOf } from '../../auth/vault/auth-providers.connect';
import { redactHandedOutCredentials, redactHandedOutCredentialsInError } from '../../auth/vault/credential-exposure';
import {
  argumentsOf,
  authorizedParseOf,
  isStillAuthorized,
  settledParse,
  type AuthorizedParse,
} from '../../builtin/authorities/authorities-input';
import { AUTHORITIES_NOT_CONFIGURED } from '../../builtin/authorities/authorities-not-configured';
import {
  acquireConcurrencySlots,
  buildPartitionContext,
  Flow,
  FlowBase,
  FlowControl,
  FlowHooksOf,
  IDEMPOTENCY_REPLAY_META,
  isOrchestratedMode,
  resolveAllowNonFinite,
  resolveOutputBudget,
  resolveOutputSchemaMode,
  resolveUndeclaredKeysPolicy,
  ToolContext,
  ToolEntry,
  type AIPlatformType,
  type ClientProfile,
  type FlowPlan,
  type FlowRunOptions,
  type ScopeEntry,
  type Token,
} from '../../common';
import { callSurfaceOf, entryUnavailableError, isOfferedOnSurface } from '../../common/availability';
import { resolveInputUndeclaredKeysPolicy } from '../../common/metadata/input-policy';
import { normalizeToolAuthProviders, resolveToolVisibility } from '../../common/metadata/tool.metadata';
import { countBuiltin, errorCodeLabel } from '../../common/utils/builtin-counters';
import { lookupTool, toolAliasesOf, toolNameCandidates } from '../../common/utils/tool-lookup.utils';
import { machineClientRefOf, workloadEntryOf } from '../../common/utils/workload-owner.utils';
import { runOnSurface } from '../../context/call-surface';
import { getRunningTool, runAsTool, runningToolOf } from '../../context/running-tool';
import { canDeliverNotifications, handleWaitingFallback, type FallbackHandlerDeps } from '../../elicitation/helpers';
import { resolveElicitationOwner } from '../../elicitation/helpers/fallback.helper';
import {
  ElicitationFallbackRequired,
  ElicitationNotSupportedError,
  FileRefusedError,
  IdempotencyOutcomeUnknownError,
  IdempotencyResultNotKeptError,
  InputRequiredSignal,
  InternalMcpError,
  InvalidInputError,
  InvalidMethodError,
  InvalidOutputError,
  InvalidRequestParamsError,
  isClientFacingError,
  MissingClientCapabilityError,
  StaleToolListError,
  TaskAugmentationNotSupportedError,
  TaskAugmentationRequiredError,
  TaskConcurrencyLimitError,
  TaskStoreNotInitializedError,
  ToolCredentialsRequiredError,
  ToolExecutionError,
  ToolNotConsentedError,
  ToolNotFoundError,
} from '../../errors';
import { answeringErrorOf, entryFailure, failureOf, isInterimSignal } from '../../errors/mcp-answer';
import { TaskCallerRequiredError } from '../../errors/task.error';
import { shortenZodMessage } from '../../errors/validation-issues';
import type { CallFiles, FilesExchange } from '../../files/file-transfers';
import { ResolvedEntries } from '../../flows/resolved-entries';
import { entryClassHooksJoin } from '../../hooks/entry-class-hooks';
import { UNKNOWN_ENTRY_OWNER } from '../../hooks/hook.registry';
import { hooksBoundTo } from '../../hooks/hooks.utils';
import { requestTextForLog } from '../../logger/request-text';
import { FlowContextProviders } from '../../provider/flow-context-providers';
import { declaredShapeOf, isZodRawShape, isZodSchema } from '../../schema/entry-schema';
import { type Scope } from '../../scope';
import { isSkillsOnlyRequest } from '../../skill/skill-mode.utils';
import { assertEntryEnabled, isEntryEnabled, SURFACE_META_KEY, switchesOf } from '../../surface';
import { generateTaskId } from '../../task/helpers/task-id';
import { keptWhileRunning } from '../../task/helpers/task-keeping';
import { TaskNotifier } from '../../task/helpers/task-notifier';
import {
  isAdmittedTaskRun,
  isCountedTaskRun,
  isTaskRunContext,
  taskProgressOf,
} from '../../task/helpers/task-run-context';
import { taskOwnerOf } from '../../task/task-owner';
import { TASK_DEFAULTS, toWireShape, type TaskRecord } from '../../task/task.types';
import type { LateHeaderCheck } from '../../transport/mcp-20260728/dispatcher';
import { linkedAbortController } from '../../utils/abort.utils';
import { hookOwnerIdOf } from '../../utils/lineage.utils';
import { idempotencyCaller, resolveIdempotencyKey } from '../idempotency/idempotency-key';
import { type IdempotencyClaim } from '../idempotency/idempotency-ledger';
import {
  claimIdempotentCall,
  idempotentRefusalError,
  idempotentRefusalOf,
  isFailedResult,
  type IdempotentAnswer,
  type IdempotentCheckpoint,
  type IdempotentExecution,
  type IdempotentRecord,
  type IdempotentRefusal,
  type UiData,
} from '../idempotency/idempotent-call';
import { hiddenToolReason, listedSurfaceOf } from '../tool-call-gate';
import { takeRateLimits } from '../tool-limits.utils';
import { resolveStructuredContentValidation, toolInputPolicies, toolOutputPolicies } from '../tool-output-policy';
import { asElicitationFallback, isReturnedCallToolResultAsync } from '../tool.utils';
import { isAppOnlyTool, isModelOnlyTool, knownPlatformOf, rendersAppPages } from '../ui/app-only-tools';
import { toolServingMode } from '../ui/serving-mode-default';
import { hasUIConfig, isWidgetCall, widgetToolOf } from '../ui/ui-shared';
import {
  findUndeclaredArguments,
  formatKeyPath,
  jsonSchemaDeclaresKeyPath,
  shortenedKeyPath,
  type ArgumentKeyPath,
} from '../undeclared-arguments';
import {
  answeredRefusalOf,
  credentialsRequiredErrorOf,
  evaluateToolCredentialGate,
  withCodesShown,
} from './tool-credentials.gate';

/**
 * Type for transport extension on AuthInfo.
 *
 * The MCP SDK's AuthInfo type doesn't include transport natively.
 * The LocalTransportAdapter adds a `transport` property with:
 * - sendElicitRequest: method to send elicitation requests to the client
 * - type: transport type string (e.g., 'sse', 'streamable-http')
 *
 * We use a separate type instead of extending AuthInfo because the MCP SDK's
 * AuthInfo type has strict constraints that conflict with interface extension.
 */
type TransportExtension = {
  transport?: {
    sendElicitRequest: <S extends z.ZodType>(
      relatedRequestId: number | string,
      message: string,
      requestedSchema: S,
      options?: import('../../elicitation').ElicitOptions,
    ) => Promise<import('../../elicitation').ElicitResult<S extends z.ZodType<infer O> ? O : unknown>>;
    type: string;
  };
};

/**
 * Fallback response structure for elicitation.
 * Returned when elicitation is not supported by the client and requires
 * the LLM to collect user input via sendElicitationResult tool.
 */
interface ElicitationFallbackResponse {
  content: Array<{ type: 'text'; text: string }>;
  _meta: {
    elicitationPending: {
      elicitId: string;
      message: string;
      schema: Record<string, unknown>;
      instructions: string;
    };
  };
}

/**
 * The `ui.htmlResponsePrefix` of a call that gets the dual payload: from a client detected as
 * `'claude'` (a Claude client that declares no MCP Apps support, so it renders no widget).
 */
function htmlResponsePrefixFor(ui: { htmlResponsePrefix?: string } | undefined, platformType: AIPlatformType) {
  const prefix = ui?.htmlResponsePrefix;
  return typeof prefix === 'string' && platformType === 'claude' ? prefix : undefined;
}

const inputSchema = z.object({
  request: CallToolRequestSchema,
  // z.any() used because ctx is the MCP SDK's ToolCallExtra type which varies by SDK version
  ctx: z.any(),
});

const outputSchema = CallToolResultSchema;

const stateSchema = z.object({
  input: z.looseObject({
    name: z.string().min(1).max(64),
    arguments: z.looseObject({}).optional(),
  }),
  authInfo: z.any().optional() as z.ZodType<AuthInfo>,
  tool: z.instanceof(ToolEntry),
  toolContext: z.instanceof(ToolContext),
  // Store the raw executed output for plugins to see
  rawOutput: z.any().optional(),
  output: outputSchema,
  // The run's first failure, set by the flow runner for the stages and Finally hooks after it
  flowError: z.instanceof(Error).optional(),
  // UI result from applyUI stage (if UI config exists)
  uiResult: z.any().optional() as z.ZodType<ToolResponseContent | undefined>,
  // UI metadata from rendering (merged into _meta)
  uiMeta: z.record(z.string(), z.unknown()).optional(),
  // Under input.undeclaredKeys 'warn': the line the answer ends with, naming the arguments that were ignored
  undeclaredArgumentsNote: z.string().optional(),
  // Metadata hooks add to the result (e.g. the cache plugin's `cache: 'hit'`), merged into the
  // result's _meta; never merged into rawOutput, which is the tool's data
  resultMeta: z.record(z.string(), z.unknown()).optional(),
  // Progress token from request's _meta (for progress notifications)
  progressToken: z.union([z.string(), z.number()]).optional(),
  // JSON-RPC request ID (for elicitation routing)
  jsonRpcRequestId: z.union([z.string(), z.number()]).optional(),
  // The call's idempotency key: a dispatcher's, the client's `_meta['frontmcp/idempotency-key']`, or its task's
  idempotencyKey: z.string().optional(),
  // The call's files (the files extension), as `resolveFiles` checked them; the tool reads them as `this.files`
  toolFiles: z.custom<CallFiles>().optional(),
  // Whether `resolveFiles` counted the call against its rate limits, which it does for a call with out-of-band files
  rateLimitsChecked: z.boolean().optional(),
  // Semaphore ticket for concurrency control (set by acquireSemaphore, used by releaseSemaphore)
  semaphoreTicket: z.any().optional(),
  // Aborts the tool's this.signal: linked to the request's signal, and fired on an execution timeout
  executionAbort: z.instanceof(AbortController).optional(),
  // A timed-out execute() that is still running; its concurrency slot is released when it settles
  abandonedExecution: z.instanceof(Promise).optional(),
  // Task augmentation request (MCP 2025-11-25 tasks spec). Present when the
  // client sent `params.task`. `ttl` MUST be positive — 0 or negative values
  // create a task that expires the instant it's persisted, which looks to the
  // client like a silent drop. Reject them at the validation boundary so the
  // client gets an InvalidInputError instead.
  taskRequest: z
    .object({
      ttl: z.number().int().positive().nullish(),
    })
    .passthrough()
    .optional(),
});

type CallToolEntry = z.infer<typeof stateSchema>['tool'];

const plan = {
  pre: [
    'parseInput',
    // `?mode=skills_only`: a client's call is answered as for an unknown tool
    'checkSkillsOnlyMode',
    'ensureRemoteCapabilities',
    // A session that listed an older tool list is told so before a tool it may no longer have is looked up
    'checkSurface',
    'findTool',
    // A hook that switched the tool hands the run over to the hooks of the tool that runs
    'useToolHooks',
    'checkEnabled',
    // A lazy app's entry that is on and still a placeholder: its app failed to load before this run
    'checkAppLoaded',
    'checkPublicAccess',
    // Auth checks run BEFORE task creation so unauthorized callers cannot
    // materialize a task record (which would leak tool existence + hand back a
    // valid taskId). Quota/semaphore are NOT acquired here; the background
    // re-dispatch pays that cost once, not twice.
    'checkToolAuthorization',
    'checkEntryAuthorities',
    // The files extension: checks the call's files, answers `upload_required` before any task is created, and
    // confirms uploaded bytes on the retry; a Will hook here can refuse a file before targets are issued
    'resolveFiles',
    'createTaskIfRequested',
    'createToolCallContext',
    // Credential gate runs AFTER the tool context is built (so the
    // CONTEXT-scoped credential accessors — this.authProviders /
    // this.credentials — are resolvable) but BEFORE quota/semaphore and the
    // execute stage, so a missing required credential aborts before execute().
    'checkToolCredentials',
    'acquireQuota',
    'acquireSemaphore',
  ],
  execute: ['validateInput', 'execute', 'validateOutput'],
  // After 'finalize' answers: hooks on these stages read and replace `state.output`
  finalize: [
    'releaseSemaphore',
    'releaseQuota',
    'applyUI',
    'finalize',
    // Before fitAnswer, so a cut never leaves part of a credential behind
    'redactCredentials',
    'fitAnswer',
    'shapeAnswer',
    'meterAnswer',
    'countCall',
  ],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'tools:call-tool': FlowRunOptions<
      CallToolFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'tools:call-tool' as const;

/** Where the hooks a tool class declares join a run: they run on the instance 'createToolCallContext' builds. */
export const toolClassHooksJoin = entryClassHooksJoin({ flow: name, plan, contextStage: 'createToolCallContext' });
const { Stage } = FlowHooksOf<'tools:call-tool'>(name);

/** A copy of an output the hooks after execute() may edit in place; one `structuredClone` cannot copy is kept as is. */
function outputSnapshot(output: unknown): unknown {
  try {
    return structuredClone(output);
  } catch {
    return output;
  }
}

/** What `resolveHookOwnerId` found for the name of the call, also none: the tool the same run's stages serve. */
const resolvedTools = new ResolvedEntries<ToolEntry>();

/** The undeclared key paths already reported per tool, so the 'warn' policy names each one once. */
const reportedUndeclaredKeyPaths = new WeakMap<CallToolEntry, Set<string>>();

/** Tools that returned a structuredContent off their outputSchema and had it sent, so it is logged once. */
const reportedInvalidStructuredContent = new WeakSet<CallToolEntry>();

/** The undeclared argument key paths already reported per tool, so `input.undeclaredKeys: 'warn'` logs each once. */
const reportedUndeclaredArguments = new WeakMap<CallToolEntry, Set<string>>();

/** Tools whose answer the budget left whole because a cut broke the outputSchema, so it is logged once. */
const reportedUnfittedTools = new WeakSet<CallToolEntry>();

/** The aliases each tool was already called by, so a call by an alias is logged once. */
const loggedAliasCalls = new WeakMap<ToolEntry, Set<string>>();

/** Answers keyed by ids yield new key paths forever, so a tool stops reporting after this many. */
const MAX_REPORTED_UNDECLARED_KEY_PATHS = 100;

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
})
export default class CallToolFlow extends FlowBase<typeof name> {
  static override readonly tracesHooksInAnswer = true;

  static override async resolveHookOwnerId(rawInput: unknown, scope: ScopeEntry): Promise<string | undefined> {
    const toolName = (rawInput as { request?: { params?: { name?: unknown } } } | undefined)?.request?.params?.name;
    if (typeof toolName !== 'string') return undefined;
    let tool = lookupTool(scope, toolName);
    if (!tool) {
      await loadRemoteAppCapabilities(scope);
      tool = lookupTool(scope, toolName);
    }
    // A failed sign-in at the remote is answered by `findTool`
    tool ??= await findPersonTool(scope, toolName, callerOfInput(rawInput)).catch(() => undefined);
    if (tool && (await loadAppOfPlaceholder(scope, tool, 'tools'))) tool = lookupTool(scope, toolName);
    resolvedTools.remember(rawInput, toolName, tool);
    // A name no app has reaches the server's hooks only, never those of a plugin installed on an app (BC2-042)
    if (!tool) return UNKNOWN_ENTRY_OWNER;
    return hookOwnerIdOf(scope.tools.lineageOf(tool) ?? [], tool.owner);
  }

  /** The class of the tool the call names, whose `static` hooks run from `parseInput` on (#701). */
  static override resolveHookEntryClass(rawInput: unknown, scope: ScopeEntry): Token | undefined {
    const toolName = (rawInput as { request?: { params?: { name?: unknown } } } | undefined)?.request?.params?.name;
    if (typeof toolName !== 'string') return undefined;
    return resolvedTools.find(rawInput, toolName, () => lookupTool(scope, toolName))?.record.provide;
  }

  logger = this.scopeLogger.child('CallToolFlow');

  /** What the UI renders, parsed once per output (see {@link uiDataOf}). */
  private declaredUiOutput?: { output: unknown; ui: UiData };
  /** Whether the answer's `content` is the tool's own, which its UI leaves as it is. */
  private hasOwnContent = false;
  /** The key this call claimed and holds from execute() until the run ends (see {@link afterFinalizeStages}). */
  private idempotentClaim?: Extract<IdempotencyClaim, { replay: false }>;
  /** Whether the tool's execute() returned (or responded): from then on the call is never run again for its key. */
  private toolRan = false;
  /** The output execute() returned, before any hook edited it, which a call waiting for input keeps as its checkpoint. */
  private executed?: IdempotentExecution['executed'];
  /** The answer finalize sent, which an idempotent call keeps for its key unless the run fails after it. */
  private keptAnswer?: IdempotentAnswer;
  /** An idempotent call's stored answer this call replays, as `execute` set it, with the data its UI rendered. */
  private replay?: { output: unknown; ui?: IdempotentAnswer['ui'] };
  /** The arguments `checkEntryAuthorities` parsed and decided on, which `validateInput` hands the tool. */
  private authorizedParse?: AuthorizedParse;
  /** Whether `countCallOnce` counted this call. */
  private callCounted = false;

  /** The tool's name (its `id`, else its `name`) once `findTool` resolved it, else the name the call asks for. */
  get toolName(): string {
    return this.state.tool?.name ?? (this.state.input ?? this.input.request.params).name;
  }

  /** The arguments the call passes to the tool, as `Will` hooks left them. */
  get toolInput(): Record<string, unknown> | undefined {
    return (this.state.input ?? this.input.request.params).arguments;
  }

  @Stage('parseInput')
  async parseInput() {
    this.logger.verbose('parseInput:start');

    let method!: string;
    // NOTE: `any` is intentional - Zod parsing validates these values
    // Using unknown would require redundant type guards after schema validation
    let params: any;
    let ctx: any;
    try {
      const inputData = inputSchema.parse(this.rawInput);
      method = inputData.request.method;
      params = inputData.request.params;
      ctx = inputData.ctx;
    } catch (e) {
      // A malformed tools/call is a protocol error (-32602), not a tool execution error
      throw new InvalidRequestParamsError(
        'Invalid tools/call request',
        e instanceof z.ZodError ? (e.issues as ReadonlyArray<{ path?: PropertyKey[]; message?: string }>) : undefined,
      );
    }

    if (method !== 'tools/call') {
      this.logger.warn(`parseInput: invalid method "${method}"`);
      throw new InvalidMethodError(method, 'tools/call');
    }

    // Extract progressToken from request's _meta (for progress notifications)
    const progressToken = params._meta?.progressToken;

    // Extract JSON-RPC request ID for elicitation routing
    const jsonRpcRequestId = ctx.requestId;

    // MCP 2025-11-25 tasks spec: capture `params.task` if present. The tool-level
    // taskSupport check happens in `createTaskIfRequested` after the tool is found.
    const taskRequest =
      params.task && typeof params.task === 'object' ? (params.task as Record<string, unknown>) : undefined;

    const taskId = isTaskRunContext(ctx) ? (ctx as { taskId?: string }).taskId : undefined;
    const idempotencyKey = resolveIdempotencyKey(ctx, params._meta, taskId);

    this.state.set({
      input: params,
      authInfo: ctx.authInfo,
      progressToken,
      jsonRpcRequestId,
      taskRequest,
      idempotencyKey,
    });
    this.logger.verbose('parseInput:done');
  }

  /**
   * A skills-only request (`?mode=skills_only`, or a session opened with it) lists no tools, so a call a
   * client makes is answered as for an unknown tool, whether or not the tool exists. Calls a tool,
   * agent or job dispatches in process (`this.callTool()`) still run.
   */
  @Stage('checkSkillsOnlyMode')
  async checkSkillsOnlyMode() {
    if (!this.isClientCall()) return;
    if (!isSkillsOnlyRequest(this.state.authInfo, this.tryGetContext())) return;
    const { name } = this.state.required.input;
    this.logger.verbose(
      `checkSkillsOnlyMode: refusing tool "${escapeControlCharacters(requestTextForLog(name))}" in skills-only mode`,
    );
    throw new ToolNotFoundError(name);
  }

  /**
   * Ensure remote app capabilities are loaded before looking up tools.
   * Remote apps use lazy capability discovery - this triggers the loading.
   * Uses provider registry to find all remote apps across all app registries.
   */
  @Stage('ensureRemoteCapabilities')
  async ensureRemoteCapabilities() {
    this.logger.verbose('ensureRemoteCapabilities:start');
    const remoteAppCount = await loadRemoteAppCapabilities(this.scope, (appId, error) =>
      this.logger.warn(`Failed to load capabilities for remote app ${appId}: ${error.message}`),
    );
    this.logger.verbose(`ensureRemoteCapabilities:done (${remoteAppCount} remote app(s))`);
  }

  /**
   * A client call to a tool that is not in the current list (unknown, or `enabled` off), made from an older list:
   * answered `STALE_TOOL_LIST`, and the session is sent `tools/list_changed`. The call is from an older list when it
   * carries the surface hash of the list it was made from (`_meta['frontmcp/surface']`) and the caller's list now
   * has another, which any server process can tell; without one, when this process remembers that the session's
   * tool list changed since it last listed. The task runner's run of a task-augmented call is not checked: the call
   * that created the task was.
   */
  @Stage('checkSurface')
  async checkSurface() {
    const sessionId = this.state.authInfo?.sessionId;
    const surface = this.scope.surface;
    if (this.isTaskRun() || !this.isClientCall()) return;
    const listedSurface = listedSurfaceOf(this.input.request.params._meta);
    const staleHere = Boolean(surface && sessionId && surface.isStale(sessionId));
    if (listedSurface === undefined && !staleHere) return;
    const { name } = this.state.required.input;
    // Stale only for a tool the list the caller used named; a name it never saw is answered as unknown (#1704)
    const listedName =
      listedSurface !== undefined ? surface?.wasListedIn(listedSurface, name) : surface?.wasListed(sessionId, name);
    const tool = resolvedTools.find(this.rawInput, name, () => lookupTool(this.scope, name));
    // A tool the client is never listed is answered as one that does not exist, whatever list the call names
    const hidden =
      tool && (await hiddenToolReason(this.scope as Scope, tool, { ctx: this.input.ctx, args: this.toolInput }));
    if (listedName === false) {
      if (hidden !== undefined) throw new ToolNotFoundError(name, hidden);
      return;
    }
    if (tool && hidden === undefined) {
      const switches = switchesOf(this.scope, 'tools', tool);
      if (await isEntryEnabled(switches, this.tryGetContext(), this.logger)) return;
    }
    const currentSurface = listedSurface === undefined ? undefined : await this.currentToolSurface();
    if (currentSurface !== undefined ? currentSurface === listedSurface : !staleHere) {
      if (hidden !== undefined) throw new ToolNotFoundError(name, hidden);
      return;
    }
    this.logger.verbose(
      `checkSurface: "${escapeControlCharacters(requestTextForLog(name))}" is not in the tool list that replaced the caller's`,
    );
    if (sessionId) surface?.refreshSession(sessionId);
    throw new StaleToolListError(name);
  }

  /** The surface hash of the tool list `tools/list` gives this caller now; undefined when listing fails. */
  private async currentToolSurface(): Promise<string | undefined> {
    try {
      const listing = await this.scope.runFlowForOutput('tools:list-tools', {
        request: { method: 'tools/list', params: {} },
        ctx: { ...(this.input.ctx as object), internalCall: true },
      });
      const current = listing._meta?.[SURFACE_META_KEY];
      return typeof current === 'string' ? current : undefined;
    } catch (error) {
      this.logger.verbose(`checkSurface: the tool list could not be read to compare surfaces: ${String(error)}`);
      return undefined;
    }
  }

  @Stage('findTool')
  async findTool() {
    this.logger.verbose('findTool:start');
    // TODO: add support for session based tools
    const { name } = this.state.required.input;
    // Agent invocations (use-agent:*) are routed to agents:call-agent flow
    // by the call-tool-request handler, so they won't reach here
    const tool = resolvedTools.find(this.rawInput, name, () => lookupTool(this.scope, name));

    // When the resolution came through the alias rather than the original
    // request name, log a one-time deprecation hint so callers can migrate
    // off the legacy spelling.
    const exactNames = [name];
    if (tool && toolAliasesOf(tool).includes(name)) {
      this.logAliasCall(tool, name);
    } else if (tool && !exactNames.includes(tool.fullName) && !exactNames.includes(tool.name)) {
      const [, alias] = toolNameCandidates(name);
      this.logger.warn(
        `findTool: tool "${name}" resolved via legacy name alias to "${alias}". ` +
          `Update callers to use "${alias}" — the alias will be removed in a future release.`,
      );
    }

    // The surface this call came from (`'mcp'` from an MCP client); untagged for in-process dispatch.
    const callSurface = callSurfaceOf(this.input.ctx);

    if (!tool) {
      // Check if tool exists but is unavailable in current environment.
      // This is a REGISTRY-LEVEL constraint (availableWhen), not HTTP/flow-level auth.
      // A tool the caller's surface isn't offered is never reported as existing (see below).
      const allUnfiltered = this.scope.tools.listAllInstances();
      const unavailable = allUnfiltered.find(
        (t) => exactNames.includes(t.fullName) || exactNames.includes(t.name) || toolAliasesOf(t).includes(name),
      );
      // One that a lookup finds now was registered since this run started: it is available, and the next request finds it
      const isBlocked = unavailable !== undefined && !lookupTool(this.scope, name);
      // A client is answered as for an unknown tool, so a tool hidden from it does not leak (#1704)
      if (isBlocked && isOfferedOnSurface(unavailable.metadata.availableWhen, callSurface) && !this.isClientCall()) {
        // Issue #417 — the structured error names the axes that blocked the call, judged for the
        // call's own surface (none for in-process dispatch), as the prompt and resource flows do.
        const error = entryUnavailableError('Tool', name, unavailable.metadata.availableWhen, callSurface);
        const ctx = getRuntimeContext();
        this.logger.warn(
          `findTool: tool "${name}" exists but is unavailable — ` +
            `constraint=${JSON.stringify(unavailable.metadata.availableWhen)}, ` +
            `missingAxes=${JSON.stringify(error.missingAxes)}, ` +
            `current=[os=${ctx.os}, runtime=${ctx.runtime}, deployment=${ctx.deployment}, provider=${ctx.provider}, target=${ctx.target}, surface=${callSurface ?? 'none'}, env=${ctx.env}]`,
        );
        throw error;
      }
      // Throws when the tool is of a remote app this person could not be signed in at. One found only now is for the next
      // call: this one began without the hooks for its app, and some of their stages are over
      await findPersonTool(this.scope, name, this.state.authInfo);
      this.logger.warn(`findTool: tool "${escapeControlCharacters(requestTextForLog(name))}" not found`);
      throw new ToolNotFoundError(name);
    }

    // `availableWhen.surface` is per call: a tool offered only to agents or the CLI answers an MCP
    // client like an unknown tool, so that client cannot tell it exists (as for `internal` below).
    if (!isOfferedOnSurface(tool.metadata.availableWhen, callSurface)) {
      this.logger.warn(`findTool: tool "${name}" is not offered on surface "${callSurface}"`);
      throw new ToolNotFoundError(name);
    }

    // Internal tools are not callable from external MCP clients. The trusted
    // SDK-side helper (`ExecutionContextBase.callTool`) and other internal
    // dispatchers tag the request ctx with `internalCall: true` to bypass this
    // gate. External tools/call requests get the same response shape as a
    // missing tool — the existence of an internal tool is intentionally not
    // leaked to clients.
    const ctxObj = this.input.ctx as { internalCall?: boolean } | undefined;
    const visibility = resolveToolVisibility(tool.metadata);
    if (visibility === 'internal' && !ctxObj?.internalCall) {
      this.logger.warn(`findTool: rejecting external tools/call for internal tool "${name}"`);
      throw new ToolNotFoundError(name);
    }

    // A tool for the MCP Apps page only answers a client that renders no page like an unknown tool; a task's run
    // was checked as the call that created it
    if (
      isAppOnlyTool(tool.metadata) &&
      this.isClientCall() &&
      !this.isTaskRun() &&
      !rendersAppPages(this.appPagePlatform(), this.state.authInfo)
    ) {
      this.logger.warn(`findTool: rejecting tools/call of "${name}", a tool for the MCP Apps page only`);
      throw new ToolNotFoundError(name);
    }

    if (isModelOnlyTool(tool.metadata) && isWidgetCall(this.state.input?.['_meta'])) {
      this.logger.warn(`findTool: rejecting tools/call of "${name}" by a page, a tool that is not for pages`);
      throw new ToolNotFoundError(name);
    }

    await this.compareHeadersOf(tool);
    this.logger = this.logger.child(`CallToolFlow(${name})`);
    this.state.set('tool', tool);
    this.logger.verbose(`findTool: tool "${name}" found`);
    this.logger.verbose('findTool:done');
  }

  /** Refuses a call whose headers disagree with its arguments, when its tool was not known as the request arrived. */
  private async compareHeadersOf(tool: ToolEntry): Promise<void> {
    const { lateHeaderCheck } = this.input.ctx as { lateHeaderCheck?: LateHeaderCheck };
    const mismatch = lateHeaderCheck?.(tool.getInputJsonSchema());
    if (!mismatch) return;
    // The error tells of an argument of the tool
    const context = { ctx: this.input.ctx, args: this.toolInput };
    const hidden = await hiddenToolReason(this.scope as Scope, tool, context);
    if (hidden !== undefined) throw new ToolNotFoundError(this.state.required.input.name, hidden);
    throw frameworkMcpError(mismatch.code, mismatch.message);
  }

  /** The settled tool's hooks run from here on, in place of the requested one's when a hook switched it. */
  @Stage('useToolHooks')
  async useToolHooks() {
    const { tool } = this.state;
    if (!tool) return;
    await this.useEntryHooks(
      hookOwnerIdOf(this.scope.tools.lineageOf(tool as ToolEntry) ?? [], tool.owner),
      tool.record.provide,
    );
  }

  /** A tool whose `enabled` is off is refused with `FEATURE_OFF` and the remedy of its source. */
  @Stage('checkEnabled')
  async checkEnabled() {
    const { tool } = this.state.required;
    await assertEntryEnabled(
      'Tool',
      tool.name,
      switchesOf(this.scope, 'tools', tool),
      this.tryGetContext(),
      this.logger,
    );
  }

  /** A lazy app's tool that is on and still a placeholder is answered `LAZY_APP_LOAD_FAILED`: its app did not load. */
  @Stage('checkAppLoaded')
  async checkAppLoaded() {
    assertAppLoaded(this.state.required.tool);
  }

  private logAliasCall(tool: ToolEntry, alias: string): void {
    const loggedAliases = loggedAliasCalls.get(tool) ?? new Set<string>();
    if (loggedAliases.has(alias)) return;
    loggedAliases.add(alias);
    loggedAliasCalls.set(tool, loggedAliases);
    this.logger.info(`findTool: tool "${alias}" is an alias of "${tool.name}"; call "${tool.name}" instead.`);
  }

  /**
   * MCP 2025-11-25 tasks spec: handle `params.task` on `tools/call`.
   *
   * Enforces the tool-level `execution.taskSupport` contract:
   *  - `'required'` + no `task`  → -32601 (TaskAugmentationRequiredError)
   *  - (absent | `'forbidden'`) + `task` → -32601 (TaskAugmentationNotSupportedError)
   *  - otherwise pass through: task path creates a record and responds with
   *    `CreateTaskResult`, non-task path continues the existing flow.
   */
  @Stage('resolveFiles')
  async resolveFiles() {
    const transfers = this.scope.files;
    if (!transfers) return;
    const { tool, input } = this.state.required;
    const ctx = this.input.ctx as { mrtrExchange?: FilesExchange; viaStdio?: boolean } | undefined;
    const schema = tool.getInputJsonSchema();
    const [{ passesOutOfBandFiles }, { declaredFilesOf }] = await Promise.all([
      import('../../files/file-arguments.js'),
      import('../../files/files-declaration.js'),
    ]);
    const outOfBand = passesOutOfBandFiles(schema, input.arguments);
    if (this.state.taskRequest && outOfBand) {
      // A task's run re-dispatches the call without this request's exchange, so uploaded files stay with this request
      if (tool.metadata.execution?.taskSupport === 'required') {
        throw new FileRefusedError(`Tool "${tool.metadata.name}" runs as a task and can't take uploaded files yet`);
      }
      this.state.set('taskRequest', undefined);
    }
    const annotations = tool.metadata.annotations;
    const toolFiles = await transfers.resolve({
      schema,
      args: input.arguments,
      declared: declaredFilesOf(ctx),
      exchange: ctx?.mrtrExchange,
      stdio: ctx?.viaStdio === true,
      caller: sha256Hex(resolvePartitionKey('caller', buildPartitionContext(this.tryGetContext()))),
      countCall: () => this.checkRateLimits(),
      unsafeToRepeat: annotations?.idempotentHint !== true && annotations?.readOnlyHint !== true,
    });
    this.state.set('toolFiles', toolFiles);
    this.state.set('rateLimitsChecked', outOfBand);
  }

  @Stage('createTaskIfRequested')
  async createTaskIfRequested() {
    this.logger.verbose('createTaskIfRequested:start');
    const { tool } = this.state.required;
    const taskRequest = this.state.taskRequest;
    const taskSupport = tool.metadata.execution?.taskSupport;
    const toolName = tool.fullName || tool.metadata.name;

    // When the background task-runner re-dispatches the underlying tools/call,
    // it strips `params.task` and marks the call context it runs with. Treat that
    // re-dispatch as a trusted internal call: skip all tool-level taskSupport
    // enforcement so a `'required'` tool can actually execute.
    if (this.isTaskRun()) {
      this.logger.verbose('createTaskIfRequested:skip (internal task re-dispatch)');
      return;
    }

    if (taskRequest && (!taskSupport || taskSupport === 'forbidden')) {
      throw new TaskAugmentationNotSupportedError(toolName);
    }
    if (!taskRequest && taskSupport === 'required') {
      throw new TaskAugmentationRequiredError(toolName);
    }
    if (!taskRequest) {
      // Plain call — continue the existing pipeline.
      this.logger.verbose('createTaskIfRequested:skip (non-task call)');
      return;
    }

    const store = this.scope.taskStore;
    const registry = this.scope.tasks;
    if (!store || !registry) {
      throw new TaskStoreNotInitializedError();
    }

    const authInfo = this.state.authInfo;
    const taskOwner = (this.input.ctx as { taskOwner?: string } | undefined)?.taskOwner;
    const sessionId = taskOwner ?? taskOwnerOf(authInfo, this.scope.metadata.info.name);
    // Anonymous callers cannot be safely bound — task records must be session-scoped.
    if (!sessionId) throw new TaskCallerRequiredError();

    // Clamp the requested TTL against server policy. Spec §TTL: the server
    // MAY override any requested ttl, including `null` ("unlimited"). We do
    // clamp unlimited to `maxTtlMs` so a misbehaving client can't pin resources
    // forever — this is spec-compliant, and the wire shape reports the actual
    // clamped value so clients aren't lied to about when the task will expire.
    const config = registry.getConfig();
    const rawTtlValue = taskRequest['ttl'];
    // Preserve the explicit-null distinction from omitted/number values so the
    // three cases (number → clamp, null → use server cap, undefined → default)
    // are all handled cleanly.
    const rawTtl: number | null | undefined =
      rawTtlValue === null ? null : typeof rawTtlValue === 'number' ? rawTtlValue : undefined;
    const maxTtl = config.maxTtlMs ?? TASK_DEFAULTS.maxTtlMs;
    const defaultTtl = config.defaultTtlMs ?? TASK_DEFAULTS.defaultTtlMs;
    const requestedTtl =
      rawTtl === null
        ? maxTtl // client requested unlimited — server caps at maxTtl
        : rawTtl === undefined || !Number.isFinite(rawTtl)
          ? defaultTtl
          : rawTtl;
    // A task is stored for at least `minTtlMs`, and for as long as it runs
    const ttlMs = Math.min(Math.max(requestedTtl, TASK_DEFAULTS.minTtlMs), maxTtl);
    const pollIntervalMs = config.defaultPollIntervalMs ?? TASK_DEFAULTS.defaultPollIntervalMs;

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const taskId = generateTaskId();

    // Strip the `task` field before re-dispatching — the background flow must
    // execute the tool normally, not loop back into task creation.
    const cleanedParams: Record<string, unknown> = { ...this.state.required.input };
    delete cleanedParams['task'];

    const record: TaskRecord = {
      taskId,
      sessionId,
      status: 'working',
      statusMessage: 'The operation is now in progress.',
      createdAt: nowIso,
      lastUpdatedAt: nowIso,
      ttlMs,
      pollIntervalMs,
      // Until the run says that it goes on, however short the ttl is
      expiresAt: keptWhileRunning({ createdAt: nowIso, ttlMs }),
      request: { method: 'tools/call', params: cleanedParams },
      scopeId: this.scope.id,
    };
    // A run in another place re-runs the call on the surface it arrived on (see `TaskRecord.surface`).
    const callSurface = callSurfaceOf(this.input.ctx);
    if (callSurface !== undefined) record.surface = callSurface;
    const callSession = this.tryGetContext()?.verifiedSessionId;
    if (registry.runner && registry.runner.kind !== 'in-process' && callSession) {
      const activeSkills = await this.scope.skillSession?.exportSession(callSession);
      if (activeSkills) record.skillSession = activeSkills;
    }
    const workload = workloadEntryOf(authInfo as unknown as Partial<Record<string, unknown>>);
    if (workload) record.workload = workload;
    const client = machineClientRefOf(authInfo as unknown as Partial<Record<string, unknown>>);
    if (client) record.client = client;
    if (this.state.progressToken !== undefined) {
      record.progressToken = this.state.progressToken;
    }

    // In-process for long-lived Node servers, a CLI-spawned child for `__cliMode`, a Durable Object on a Worker. Asked
    // for before the task is stored: without one nothing would ever end it.
    const runner = registry.runner;
    if (!runner) {
      throw new InternalMcpError(
        'Task runner is not configured — scope initialization did not set one',
        'TASK_RUNNER_MISSING',
      );
    }

    // Handed over only once it is counted: a refused call leaves neither a task nor a Durable Object
    if (runner.prepare && !this.state.rateLimitsChecked) await this.checkRateLimits();
    const spawnContext = { cleanedRequestParams: cleanedParams, ctx: this.input.ctx, tool };
    const prepared = runner.prepare?.(record, spawnContext);

    const maxActive = config.maxConcurrentPerSession ?? TASK_DEFAULTS.maxConcurrentPerSession;
    if (!(await store.createWithinLimit(prepared?.record ?? record, maxActive))) {
      throw new TaskConcurrencyLimitError(maxActive);
    }

    const notifier = new TaskNotifier(this.scope.notifications, this.logger);
    // Emit the initial `working` status notification on the same SSE stream as
    // the CreateTaskResult response so clients that don't maintain a long-lived
    // GET stream still observe the task coming to life. Best-effort per spec.
    notifier.sendStatus(record, registry.connectionOf(record, authInfo));

    // Delegate execution to the configured runner. It persists
    // `executor.{host,pid,spawnedAt}` as part of scheduling.
    try {
      await (prepared ? prepared.start() : runner.run(record, spawnContext));
    } catch (err) {
      this.logger.error('createTaskIfRequested: runner.run threw', {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
      registry.forgetConnection(taskId);
      // Best-effort: mark the task failed so the client doesn't poll forever.
      // Wrap in its own try/catch so a bookkeeping write failure doesn't mask
      // the original runner error that caused us to get here in the first place.
      try {
        await store.update(taskId, sessionId, {
          status: 'failed',
          statusMessage: 'Task runner failed to schedule execution',
        });
      } catch (bookkeepingErr) {
        this.logger.warn('createTaskIfRequested: failed to mark task failed after runner error', {
          taskId,
          sessionId,
          error: bookkeepingErr instanceof Error ? bookkeepingErr.message : String(bookkeepingErr),
        });
      }
      throw err;
    }

    // Respond with a CreateTaskResult — a CallToolResult-shaped object carrying
    // a `task` field and the related-task _meta per spec.
    const createTaskResult = {
      task: toWireShape(record),
      _meta: {
        'io.modelcontextprotocol/related-task': { taskId },
      },
    };

    this.logger.info('createTaskIfRequested: task created, responding with CreateTaskResult', {
      taskId,
      tool: toolName,
    });
    this.answer(createTaskResult as unknown as Parameters<typeof this.answer>[0]);
  }

  /**
   * Check if the tool's parent app is authorized.
   * For progressive authorization, tools from unauthorized apps
   * return an AuthorizationRequiredError with an authUrl.
   */
  /** An anonymous caller may call only the tools `publicAccess` lists, within its rate limit. */
  @Stage('checkPublicAccess')
  async checkPublicAccess() {
    const { tool, authInfo } = this.state;
    const callerCtx = this.input.ctx as { internalCall?: boolean; agentPrivateCall?: boolean } | undefined;
    const publicAccess = publicAccessFor(this.scope.auth?.options, authInfo);
    if (!tool || !publicAccess || callerCtx?.internalCall || callerCtx?.agentPrivateCall) return;
    // The task runner's re-dispatch of a task-augmented call: the call that created the task was checked and counted.
    if (this.isTaskRun()) return;
    await enforcePublicAccess(
      publicAccess,
      { kind: 'tool', fullName: tool.fullName, name: tool.name },
      this.scope,
      buildPartitionContext(this.tryGetContext()),
    );
  }

  private isExcludedFromConsent(toolName: string): boolean {
    const { auth } = this.scope.metadata;
    return !!auth && isOrchestratedMode(auth) && !!auth.consent?.excludedTools?.includes(toolName);
  }

  @Stage('checkToolAuthorization')
  async checkToolAuthorization() {
    this.logger.verbose('checkToolAuthorization:start');
    const { tool, authInfo } = this.state;

    // ----- Consent enforcement (per-client tool selection) -----
    // When the verified token carries an ENABLED `consent` claim, the caller
    // may only invoke tools they selected on the consent screen. A token with
    // NO consent metadata (consent disabled) returns `undefined` here and the
    // check is skipped entirely — preserving the default allow-all behavior.
    //
    // Trusted internal dispatch (`internalCall: true`, e.g. a tool/agent
    // invoking another tool) bypasses consent: the user consented to the entry
    // tool, and inner composition is an implementation detail — mirroring the
    // internal-visibility bypass in `findTool`.
    const consentCtx = this.input.ctx as { internalCall?: boolean; agentPrivateCall?: boolean } | undefined;
    // An agent's own tools and nested agents are covered by the consent given to the agent.
    if (!consentCtx?.internalCall && !consentCtx?.agentPrivateCall) {
      const consentedToolIds = getConsentedToolIds(authInfo);
      if (consentedToolIds && tool) {
        // SECURITY: the consent claim keys tools by their bare effective id
        // (`metadata.id ?? name`), which is NOT unique across apps. Matching on
        // the bare name would let consent granted for AppA's `search` authorize
        // AppB's same-named `search`. When the bare name is AMBIGUOUS (more than
        // one app exposes it), require the app-qualified `fullName` instead —
        // which a bare-id claim never contains — so the ambiguous tool is denied
        // (fail closed) rather than cross-app authorized. Unambiguous tools keep
        // matching on either id (back-compat).
        // Count the ACTIVE callable set (getTools(true), incl. hidden/internal)
        // — the same set tool resolution uses — so a hidden same-named tool in
        // another app is still detected as an ambiguity and cannot be reached
        // via the lenient bare-name consent path.
        // A tool that a remote app lists for one person is not in that set, and no consent screen offers it: the bare
        // name in a claim then means another tool.
        const sameNamed = this.scope.tools.getTools(true).filter((t) => t.name === tool.name);
        // With no other tool of that name, `excludedTools` can mean this one: those are always allowed.
        const isBareNameOfTool =
          sameNamed.length === 0
            ? this.isExcludedFromConsent(tool.name)
            : sameNamed.length === 1 && sameNamed[0].fullName === tool.fullName;
        const consented = isBareNameOfTool
          ? isToolConsented(consentedToolIds, tool.name, tool.fullName)
          : isToolConsented(consentedToolIds, tool.fullName);
        if (!consented) {
          this.logger.info(
            `checkToolAuthorization: tool "${tool.fullName || tool.name}" not in consented set — rejecting`,
          );
          throw new ToolNotConsentedError(tool.fullName || tool.name);
        }
      }
    }

    // Resolve the authorized-app set this request may use. Two sources, both
    // optional — their ABSENCE means "no app-level gating" (default allow-all):
    //  1. Progressive/Incremental auth: the verified token's `authorized_apps`
    //     claim, surfaced by `getAuthorizedAppIds`. This claim is ONLY minted
    //     when `incrementalAuth` is enabled for the scope, so non-incremental
    //     setups never see it and behave exactly as before.
    //  2. Legacy `authInfo.extra.authorization` projection (e.g. direct mode or
    //     a host that pre-builds a session-shaped authorization). Preserved for
    //     back-compat.
    const claimAuthorizedApps = getAuthorizedAppIds(authInfo);
    const legacyAuthorization = authInfo?.extra?.['authorization'] as
      | {
          authorizedAppIds?: string[];
          authorizedApps?: Record<string, unknown>;
        }
      | undefined;

    // No app set from either source. Normally this means "no app-level gating"
    // (default allow-all). BUT if incremental/progressive authorization is
    // explicitly enabled for this scope, a verified token with NO
    // `authorized_apps` claim is anomalous (e.g. the claim was stripped by a
    // token refresh): fail CLOSED by falling through to the per-app check below
    // (which denies and returns an authUrl) instead of allowing every app.
    if (!claimAuthorizedApps && !legacyAuthorization) {
      const incrementalEnabled =
        !consentCtx?.internalCall &&
        !!authInfo?.token &&
        (this.scope.auth?.options as { incrementalAuth?: { enabled?: boolean } } | undefined)?.incrementalAuth
          ?.enabled === true;
      if (!incrementalEnabled) {
        this.logger.verbose('checkToolAuthorization:skip (no auth context)');
        return;
      }
      this.logger.warn(
        'checkToolAuthorization: incrementalAuth enabled but the verified token carries no authorized_apps claim — failing closed',
      );
      // Fall through: claimAuthorizedApps is empty, so isAppAuthorized will be
      // false and the request is denied with a progressive-auth challenge.
    }

    // The server's own tools (`@FrontMcp({ tools })`, the job tools) and an agent's private ones have no app to authorize
    const appId = tool && appIdOfEntry(this.scope, tool, this.scope.tools.lineageOf(tool));
    if (!appId) {
      this.logger.verbose('checkToolAuthorization:skip (no app owner)');
      return;
    }

    // Check if app is authorized in EITHER source (a grant in either suffices).
    const isAppAuthorized =
      (claimAuthorizedApps?.has(appId) ?? false) ||
      (legacyAuthorization?.authorizedAppIds?.includes(appId) ?? false) ||
      Object.hasOwn(legacyAuthorization?.authorizedApps ?? {}, appId);

    if (!isAppAuthorized) {
      // Get incremental auth configuration from scope's auth options
      const apps = this.scope.apps.getApps();
      const app = apps.find((a) => a.id === appId);
      const authOptions = this.scope.auth?.options;

      // Determine skippedAppBehavior:
      // 1. Only applies in orchestrated mode with incrementalAuth configured
      // 2. Default to 'anonymous' if not configured (allow anonymous fallback)
      let skippedBehavior: 'anonymous' | 'require-auth' = 'anonymous';

      if (authOptions && isOrchestratedMode(authOptions)) {
        // Orchestrated mode - check incrementalAuth config
        const incrementalConfig = authOptions.incrementalAuth;
        if (incrementalConfig) {
          // If incremental auth is disabled, always require auth
          if (incrementalConfig.enabled === false) {
            skippedBehavior = 'require-auth';
          } else {
            skippedBehavior = incrementalConfig.skippedAppBehavior || 'anonymous';
          }
        }
        // If incrementalAuth not configured, default is enabled with 'anonymous' behavior
      }
      // For public/transparent modes, default 'anonymous' behavior applies

      if (skippedBehavior === 'anonymous' && app?.metadata?.auth?.mode === 'public') {
        // App supports anonymous - continue with anonymous access
        this.logger.verbose(`checkToolAuthorization: using anonymous for ${appId}`);
        return;
      }

      // The scopes the tool asks of its auth providers, so the client knows what the authorization grants.
      const requiredScopes = normalizeToolAuthProviders(tool?.metadata?.authProviders).flatMap(
        (provider) => provider.scopes ?? [],
      );

      this.logger.info(`checkToolAuthorization: authorization required for app "${appId}"`);
      throw appNotGrantedError(
        this.scope,
        {
          appId,
          entryName: tool?.fullName || '',
          toolId: tool?.fullName || tool?.name || 'unknown',
          requiredScopes: requiredScopes.length > 0 ? [...new Set(requiredScopes)] : undefined,
        },
        authInfo,
      );
    }

    this.logger.verbose('checkToolAuthorization:done');
  }

  /**
   * Check entry-level authorities (RBAC/ABAC/ReBAC) declared in tool metadata.
   * Hookable: developers can use Will/Did/Around on 'checkEntryAuthorities'.
   * Skips a tool without authorities, and refuses one whose authorities no engine is configured to check.
   */
  @Stage('checkEntryAuthorities')
  async checkEntryAuthorities() {
    this.logger.verbose('checkEntryAuthorities:start');
    const tool = this.state.tool;
    if (!tool) return;

    const metadata = tool.metadata as unknown as Record<string, unknown>;
    if (!metadata['authorities']) {
      this.logger.verbose('checkEntryAuthorities:skip (no authorities on tool)');
      return;
    }

    const stateInput = this.state.input;
    // Rules on `input.*` decide on the arguments the tool receives: validateInput hands the tool this same parse, and
    // sent ones that do not parse fail it there
    const parsed = await settledParse(() => tool.parseInput(stateInput as never));
    this.authorizedParse = authorizedParseOf(stateInput, parsed);
    await this.enforceAuthorities(tool, argumentsOf(stateInput, parsed));
    this.logger.verbose('checkEntryAuthorities:done');
  }

  /** Evaluate the tool's `authorities` on `input` (the parsed arguments), and refuse the call when they deny it. */
  private async enforceAuthorities(tool: CallToolEntry, input: Record<string, unknown>): Promise<void> {
    const authorities = (tool.metadata as unknown as Record<string, unknown>)['authorities'];
    const engine = this.scope.authoritiesEngine;
    const ctxBuilder = this.scope.authoritiesContextBuilder;
    if (!authorities) return;
    if (!engine || !ctxBuilder) {
      throw new AuthorityDeniedError({
        entryType: 'Tool',
        entryName: tool.fullName || tool.name,
        deniedBy: AUTHORITIES_NOT_CONFIGURED,
      });
    }
    const authInfo = this.state.authInfo ?? {};
    const evalCtx = ctxBuilder.build(authInfo as Record<string, unknown>, input);
    const result = await engine.evaluate(authorities as import('@frontmcp/auth').AuthoritiesMetadata, evalCtx);

    if (!result.granted) {
      // Resolve required scopes from scopeMapping if available
      let requiredScopes: string[] | undefined;
      const scopeMapping = this.scope.authoritiesScopeMapping;
      if (scopeMapping && result.denial) {
        requiredScopes = resolveRequiredScopes(
          result.denial,
          scopeMapping,
          authorities as import('@frontmcp/auth').AuthoritiesMetadata,
        );
      }

      throw new AuthorityDeniedError({
        entryType: 'Tool',
        entryName: tool.fullName || tool.name,
        deniedBy: result.deniedBy ?? 'policy denied',
        denial: result.denial,
        requiredScopes,
      });
    }
  }

  /**
   * The arguments the tool runs with: the parse `checkEntryAuthorities` decided on, so a Standard Schema whose result
   * can change between parses never hands the tool a value its rules did not see. Arguments a hook changed since (the
   * input replaced, its `arguments` assigned or edited in place) are parsed again, and `recheck` says to decide on them
   * again.
   */
  private async parsedArgumentsFor(
    tool: CallToolEntry,
    input: Parameters<CallToolEntry['parseInput']>[0],
  ): Promise<{ parsed: unknown; recheck: boolean }> {
    const authorized = this.authorizedParse;
    this.authorizedParse = undefined;
    if (!isStillAuthorized(authorized, input)) {
      return { parsed: await tool.parseInput(input), recheck: authorized !== undefined };
    }
    if ('error' in authorized.parsed) throw authorized.parsed.error;
    return { parsed: authorized.parsed.value, recheck: false };
  }

  @Stage('createToolCallContext')
  async createToolCallContext() {
    this.logger.verbose('createToolCallContext:start');
    const { ctx } = this.input;
    const { tool, input } = this.state.required;
    // authInfo is optional - access separately to avoid "required" throwing
    const authInfo = this.state.authInfo;
    const progressToken = this.state.progressToken;
    // The tool that runs: no hook switches it from here on
    ctx.beforeCreate?.(tool);

    try {
      // The tool's own provider hierarchy wins over the scope-level instances in the flow deps.
      const sessionKey = authInfo?.sessionId ?? 'anonymous';
      const toolViews = await tool.providers.buildViews(sessionKey, new Map(this.deps), this.scope.providers);
      const contextProviders = new FlowContextProviders(tool.providers, toolViews.context);
      const executionAbort = linkedAbortController((ctx as { signal?: AbortSignal }).signal);
      this.state.set('executionAbort', executionAbort);
      // Built as the tool, so work its class starts during construction is attributed to it.
      const context = runAsTool(runningToolOf(tool), () =>
        tool.create(input.arguments, {
          ...ctx,
          progressToken,
          contextProviders,
          signal: executionAbort.signal,
        }),
      );
      // `authorities.pipes` may be async: run them before any hook or execute() reads `this.auth`.
      await context.loadAuthContext();
      this.appendContextHooks(hooksBoundTo(this.scope.hooks.getClsHooks(tool.record.provide, name), context));
      context.mark('createToolCallContext');

      // Set tool name and input for fallback elicitation support
      // These are used by the elicit() method when throwing ElicitationFallbackRequired
      context._toolNameInternal = tool.metadata.id ?? tool.metadata.name;
      context._toolInputInternal = input.arguments;
      context.idempotencyKey = this.state.idempotencyKey;
      if (this.state.toolFiles) context._filesInternal = this.state.toolFiles;
      context._jsonRpcRequestIdInternal = this.state.jsonRpcRequestId;
      // A hook that answers with `respond(value)` ends the call before validateOutput records the output
      context._onRespondInternal = (value) => this.state.set('rawOutput', value);
      context._onRecordsChangedInternal = ctx.onRecordsChanged;
      context._onTaskProgressInternal = taskProgressOf(ctx);

      // Wire transport to FrontMcpContext for elicitation support
      // The transport is stored in authInfo.transport by the local adapter
      // Cast with TransportExtension since MCP SDK's AuthInfo doesn't include transport
      const frontmcpContext = context.tryGetContext();
      const authInfoWithTransport = authInfo as (AuthInfo & TransportExtension) | undefined;
      const jsonRpcRequestId = this.state.jsonRpcRequestId;
      // A call dispatched in process has no request id of its own: it keeps the request's, so the caller can still elicit
      if (frontmcpContext && authInfoWithTransport?.transport?.sendElicitRequest && jsonRpcRequestId !== undefined) {
        const transport = authInfoWithTransport.transport;
        // Pass the JSON-RPC request ID for proper elicitation routing
        // The MCP SDK uses this to route messages through the correct SSE stream
        frontmcpContext.setTransport({
          sendElicitRequest: transport.sendElicitRequest.bind(transport),
          type: transport.type,
          jsonRpcRequestId,
        });
      }

      this.state.set('toolContext', context);
      this.logger.verbose('createToolCallContext:done');
    } catch (error) {
      if (error instanceof FlowControl || isClientFacingError(error)) throw error;
      shortenZodMessage(error);
      this.logger.error('createToolCallContext: failed to create context', error);
      throw new ToolExecutionError(tool.metadata.name, error instanceof Error ? error : undefined);
    }
  }

  /**
   * TOOL-LEVEL credential gate.
   *
   * Reads the tool's `authProviders` and, for every provider declared
   * `required: true` (the default per the metadata), verifies a credential is
   * available for the current session BEFORE `execute()` runs. A missing
   * required credential aborts the call with `ToolCredentialsRequiredError`
   * carrying the provider id(s) and their connect pages, or `signInRequired`
   * for a caller that isn't signed in. The error answers itself (`toMcpAnswer`):
   * a client that declared URL-mode elicitation is asked to open the connect
   * page(s) (`-32042` on 2025-11-25, `input_required` on 2026-07-28, whose retry
   * runs this check again), any other an `isError` result for the model.
   *
   * Runs after `createToolCallContext` so the CONTEXT-scoped credential
   * accessors (`this.authProviders` / `this.credentials`) are resolvable via the
   * built tool context, and before `acquireQuota`/`acquireSemaphore`/`execute`.
   *
   * Behavior is intentionally a no-op — preserving the pre-existing call-tool
   * path exactly — when:
   *  - the tool declares no `authProviders`, or
   *  - all declared providers are `required: false`, or
   *  - NO credential accessor is configured in the running scope (public mode,
   *    no auth, vault disabled), or
   *  - the call is trusted internal dispatch.
   * A task-augmented call is answered before this stage runs, so the task's background run is gated instead.
   *
   * Hookable: developers may use Will/Did/Around on 'checkToolCredentials'.
   */
  @Stage('checkToolCredentials')
  async checkToolCredentials() {
    this.logger.verbose('checkToolCredentials:start');
    const { tool } = this.state.required;

    // Trusted internal dispatch (tool/agent invoking another tool) is exempt — the entry tool already
    // passed its own gate and inner composition is an implementation detail. Mirrors the consent/
    // internal-visibility bypass in findTool/checkToolAuthorization.
    const ctxObj = this.input.ctx as { internalCall?: boolean } | undefined;
    if (ctxObj?.internalCall) {
      this.logger.verbose('checkToolCredentials:skip (internal call)');
      return;
    }

    const providers = normalizeToolAuthProviders(
      (tool.metadata as unknown as Record<string, unknown>)['authProviders'],
    );
    if (providers.length === 0) {
      this.logger.verbose('checkToolCredentials:skip (no authProviders)');
      return;
    }

    // Resolve credential availability through the built tool context so the
    // CONTEXT-scoped accessors are in scope. `tryGet` returns undefined (never
    // throws) when an accessor isn't wired, letting the gate skip cleanly.
    const toolContext = this.state.toolContext;
    if (!toolContext) {
      // Defensive: context build was skipped/failed — don't introduce gating.
      this.logger.verbose('checkToolCredentials:skip (no tool context)');
      return;
    }
    toolContext.mark('checkToolCredentials');

    const toolId = tool.fullName || tool.metadata.name;
    const showCode = isTaskRunContext(this.input.ctx)
      ? undefined
      : connectCodePromptOf(this.tryGetContext(), this.scope.notifications, toolId, this.logger);
    const result = await evaluateToolCredentialGate(providers, (token) => toolContext.tryGet(token), { showCode });

    if (!result.evaluated) {
      // No credential accessor wired — cannot gate. Preserve legacy behavior.
      this.logger.verbose('checkToolCredentials:skip (no credential accessor configured)');
      return;
    }

    if (result.missing.length === 0) {
      this.logger.verbose('checkToolCredentials:done (all required credentials present)');
      return;
    }

    const missingNames = result.missing.map((m) => m.name);
    this.logger.info(
      `checkToolCredentials: tool "${toolId}" missing required credential(s): ${missingNames.join(', ')}`,
    );

    throw credentialsRequiredErrorOf(toolId, result.missing);
  }

  @Stage('acquireQuota')
  async acquireQuota() {
    this.logger.verbose('acquireQuota:start');
    if (!this.state.rateLimitsChecked) await this.checkRateLimits();
    this.state.toolContext?.mark('acquireQuota');
    this.logger.verbose('acquireQuota:done');
  }

  /** Counts the call against the global and the tool's rate limit, and refuses it past one of them. */
  private async checkRateLimits(): Promise<void> {
    const manager = this.limitsOfRun();
    if (!manager || isCountedTaskRun(this.input.ctx)) return;

    const { name: toolName, rateLimit } = this.state.required.tool.metadata;
    await takeRateLimits(manager, toolName, rateLimit, this.tryGetContext(), this.logger);
  }

  @Stage('acquireSemaphore')
  async acquireSemaphore() {
    this.logger.verbose('acquireSemaphore:start');

    const manager = this.limitsOfRun();
    if (!manager) {
      this.state.toolContext?.mark('acquireSemaphore');
      this.logger.verbose('acquireSemaphore:done (no rate limit manager)');
      return;
    }

    const { tool } = this.state.required;
    const partitionCtx = buildPartitionContext(this.tryGetContext());
    // A call from another tool (`this.callTool()`) or from an agent during its run (the agent surface:
    // its model's tool calls, its nested and swarm agents) runs inside its caller's global slot.
    const isNestedCall =
      (this.input.ctx as { internalCall?: boolean } | undefined)?.internalCall === true ||
      callSurfaceOf(this.input.ctx) === 'agent';
    const ticket = await acquireConcurrencySlots(manager, tool.metadata.name, tool.metadata.concurrency, partitionCtx, {
      skipGlobal: isNestedCall,
    });

    this.state.set('semaphoreTicket', ticket);
    this.state.toolContext?.mark('acquireSemaphore');
    this.logger.verbose('acquireSemaphore:done');
  }

  @Stage('validateInput')
  async validateInput() {
    this.logger.verbose('validateInput:start');
    const { tool, input } = this.state.required;
    const { toolContext } = this.state;
    if (!toolContext) {
      return;
    }
    toolContext.mark('validateInput');

    let argumentsFor: { parsed: unknown; recheck: boolean };
    try {
      argumentsFor = await this.parsedArgumentsFor(tool, input);
      toolContext.input = argumentsFor.parsed;
    } catch (err) {
      if (err instanceof z.ZodError) {
        throw new InvalidInputError('Invalid tool input', err.issues);
      }

      this.logger.error('validateInput: failed to parse input', err);
      throw new InvalidInputError('Unknown error occurred when trying to parse input');
    }
    if (argumentsFor.recheck) await this.enforceAuthorities(tool, argumentsOf(input, { value: argumentsFor.parsed }));
    await this.applyInputPolicy(tool, input.arguments, toolContext.input);
    this.logger.verbose('validateInput:done');
  }

  /** `input.undeclaredKeys` for the arguments the `inputSchema` does not declare, which parsing dropped. */
  private async applyInputPolicy(tool: CallToolEntry, sent: unknown, parsed: unknown): Promise<void> {
    const policy = resolveInputUndeclaredKeysPolicy(...toolInputPolicies(tool, this.scope));
    if (policy === 'strip') return;
    const shape = declaredShapeOf(tool.inputSchema);
    const keyPaths = this.undeclaredOfJsonSchema(tool, findUndeclaredArguments(shape, sent, parsed));
    if (keyPaths.length === 0) return;
    const messages = await import('../undeclared-arguments-message.js');
    if (policy === 'fail') throw new InvalidInputError(messages.undeclaredArgumentsRefusal(keyPaths, shape));
    this.state.set('undeclaredArgumentsNote', messages.undeclaredArgumentsNote(keyPaths, shape));
    const newKeyPaths = unreportedKeyPaths(reportedUndeclaredArguments, tool, keyPaths.map(formatKeyPath));
    if (newKeyPaths.length > 0) this.logger.warn(messages.undeclaredArgumentsWarning(tool.metadata.name, newKeyPaths));
  }

  /** For a Standard Schema, the dropped key paths its JSON Schema does not declare: the rest a transform rewrote. */
  private undeclaredOfJsonSchema(tool: CallToolEntry, keyPaths: ArgumentKeyPath[]): ArgumentKeyPath[] {
    const schema: unknown = tool.inputSchema;
    if (keyPaths.length === 0 || !schema || isZodSchema(schema) || isZodRawShape(schema)) return keyPaths;
    const json = tool.getInputJsonSchema();
    return json ? keyPaths.filter((keyPath) => !jsonSchemaDeclaresKeyPath(json, keyPath)) : keyPaths;
  }

  @Stage('execute')
  async execute() {
    this.logger.verbose('execute:start');
    const toolContext = this.state.toolContext;
    if (!toolContext) {
      return;
    }
    toolContext.mark('execute');

    const { tool } = this.state.required;
    const timeoutMs =
      tool.metadata.timeout?.executeMs ?? this.scope.rateLimitManager?.config?.defaultTimeout?.executeMs;

    // Code in the tool (and whatever it awaits) sees this tool as `getRunningTool()`, including after
    // it calls other tools, which run as themselves; and the surface of this call as
    // `getCallSurface()`, so what it does for the caller (CodeCall, the skill tools) is judged for it.
    const idempotency = await claimIdempotentCall({
      tool,
      key: toolContext.idempotencyKey,
      caller: () => idempotencyCaller(toolContext.tryGetContext()),
      arguments: this.state.required.input.arguments,
      serverTtlSeconds: this.scope.metadata.idempotency?.ttl,
      timeoutMs,
      ledger: () => (this.scope as Scope).idempotencyLedger(),
    });
    if (idempotency?.replay) {
      const stored = idempotency.output as IdempotentAnswer | IdempotentRefusal;
      if ('refused' in stored) throw idempotentRefusalError(stored);
      // The stored answer was validated when the call ran; finalize sends it with the UI rendered from the stored data
      const { answer, ui } = stored;
      const _meta = { ...answer._meta, ...this.state.resultMeta, [IDEMPOTENCY_REPLAY_META]: { replayed: true } };
      const output = outputSchema.parse({ ...answer, _meta });
      this.replay = { output, ui };
      this.state.set('output', output);
      this.logger.verbose('execute:done (idempotent replay)');
      return;
    }
    this.idempotentClaim = idempotency;
    const progress: IdempotentExecution | undefined = idempotency?.takenOver
      ? (idempotency.takenOver.checkpoint as IdempotentExecution | undefined)
      : (idempotency?.resumed as IdempotentCheckpoint | undefined)?.awaitingInput;
    if (idempotency?.takenOver && !progress?.executed) {
      // The server holding the key stopped: the tool ran and its output was not kept, or may have run. It never runs again
      this.idempotentClaim = undefined;
      const refusal = idempotency.takenOver.notKept
        ? new IdempotencyResultNotKeptError(tool.fullName)
        : new IdempotencyOutcomeUnknownError(tool.fullName);
      await idempotency.complete(idempotentRefusalOf(refusal)).catch((error: unknown) => this.warnNotKept(error));
      throw refusal;
    }
    const { executed } = progress ?? {};
    if (executed) {
      // Resumed with its input, or taken over from a stopped server: the hooks go on from what execute() returned
      toolContext.output = outputSnapshot(executed.output);
      this.executed = executed;
      // The requests execute() asked keep their numbers, so the hooks' requests get the keys they had
      if (executed.inputCounts) this.mrtrExchange()?.restoreInputCounts?.(executed.inputCounts);
      this.toolRan = true;
      if (!idempotency?.takenOver) await this.checkpointIdempotentCall();
      this.logger.verbose('execute:done (resumed from its checkpoint)');
      return;
    }

    const refused = this.asksToShowCodes() ? answeredRefusalOf(this.mrtrExchange()) : undefined;
    const running = runOnSurface(callSurfaceOf(this.input.ctx), () =>
      runAsTool(runningToolOf(tool), async () => {
        await this.input.ctx.beforeExecute?.();
        if (toolContext.signal?.aborted) return;
        if (refused) throw refused;
        toolContext.output = await toolContext.execute(toolContext.input);
        this.toolRan = true;
      }),
    );

    try {
      await (timeoutMs ? withTimeout(() => running, timeoutMs, tool.metadata.name) : running);
      this.redactExecuteOutput(toolContext);
      this.executed = this.executedOf(toolContext.output);
      await this.checkpointIdempotentCall();
      this.logger.verbose('execute:done');
    } catch (thrown) {
      // `this.respond(value)` set the output and ends execute(), which validateOutput and finalize treat as returned
      if (thrown instanceof FlowControl && thrown.type === 'respond') {
        this.toolRan = true;
        this.redactExecuteOutput(toolContext);
        this.executed = this.executedOf(toolContext.output);
        await this.checkpointIdempotentCall();
        this.logger.verbose('execute:done (respond)');
        return;
      }
      const redaction = redactHandedOutCredentialsInError(this.credentialsRequest(), thrown);
      if (redaction?.firstInRequest) this.warnRedactedCredentials(redaction.providers, 'threw an error carrying');
      const error = await this.refusalWithCodesShown(thrown);
      // A call that asks for input keeps its key for the call that brings it (an elicitation fallback settles it below)
      const awaitsInput = error instanceof InputRequiredSignal || error instanceof ElicitationFallbackRequired;
      if (!(error instanceof InputRequiredSignal)) this.idempotentClaim = undefined;
      // A timed-out call may still run: its key stays held until it stops and its lease ends, so no repeat runs it
      if (error instanceof ExecutionTimeoutError) idempotency?.holdWhile(running);
      else if (!awaitsInput) await idempotency?.release();
      // FlowControl is a control-flow signal (this.fail / this.handled
      // from inside the tool). Re-throw without wrapping so callers (HTTP /
      // Direct / CLI) can extract the originating error from `originalError`
      // and surface its public message instead of a generic "Unknown error".
      // `this.fail(error)` stays a FlowControl failure: its error keeps its code when it is a FrontMCP error, and
      // anything else becomes TOOL_EXECUTION_ERROR, as when it is thrown (see entryFailure).
      if (error instanceof FlowControl) {
        throw entryFailure(error, (cause) => new ToolExecutionError(tool.metadata.name, cause));
      }
      // MRTR signals (protocol 2026-07-28) are control flow, not failures: the
      // tool is asking the client for input. Wrapping them in ToolExecutionError
      // would turn a legitimate `input_required` round trip into a tool crash.
      if (error instanceof InputRequiredSignal || error instanceof MissingClientCapabilityError) {
        throw error;
      }
      shortenZodMessage(error);
      // Re-throw timeout errors without wrapping, after telling the still-running execute() to stop
      if (error instanceof ExecutionTimeoutError) {
        this.logger.warn('execute: tool execution timed out', {
          tool: tool.metadata.name,
          timeoutMs,
        });
        this.state.executionAbort?.abort(error);
        this.state.set('abandonedExecution', running);
        throw error;
      }
      // Handle elicitation fallback for clients that don't support elicitation
      if (error instanceof ElicitationFallbackRequired) {
        this.logger.info('execute: elicitation fallback required', {
          elicitId: error.elicitId,
          toolName: error.toolName,
        });

        if (this.isTaskRun() && this.scope.tasks?.runner?.kind === 'durable-object') {
          await idempotency?.release();
          throw new ElicitationNotSupportedError(
            'A background task on this server can ask only clients on MCP 2026-07-28 or later for input',
          );
        }

        // Store pending fallback context in the elicitation store
        const authInfo = this.state.authInfo;
        const authInfoWithTransport = authInfo as (AuthInfo & TransportExtension) | undefined;
        const sessionId = authInfo?.sessionId ?? 'anonymous';
        const store = this.scope.elicitationStore;
        if (!store) {
          await idempotency?.release();
          throw new InternalMcpError('Elicitation store not initialized');
        }

        // Only this caller may answer (sendElicitationResult checks it). An anonymous caller without
        // a verified session has nothing a later request could be matched against, so it cannot use
        // the fallback at all rather than leaving an answer open to anyone.
        const owner = resolveElicitationOwner(this.tryGetContext());
        if (!owner) {
          await idempotency?.release();
          throw new ElicitationNotSupportedError(
            'This client does not support elicitation, and the elicitation fallback needs a verified session ' +
              'or an authenticated caller to know who may answer it',
          );
        }

        // The answer re-runs the call with this key, which it resumes from: the key is not free while it waits
        if (idempotency) await this.settleIdempotentClaim(idempotency, { awaitingInput: {} });
        const progress = this.tryGetContext()?.elicitProgress();
        const questionId = randomUUID();
        await store.setPendingFallback({
          elicitId: error.elicitId,
          questionId,
          sessionId,
          owner,
          // The answer re-runs the call this flow ran: this tool, with these arguments. What asked
          // may be an entry the tool runs, like the agent behind `invoke_<agent>`, whose own name
          // no `tools/call` resolves.
          toolName: tool.fullName,
          toolInput: this.state.required.input.arguments,
          idempotencyKey: toolContext.idempotencyKey,
          answers: progress?.answers,
          questionChanges: progress?.questionChanges,
          elicitMessage: error.elicitMessage,
          elicitSchema: error.schema,
          createdAt: Date.now(),
          expiresAt: Date.now() + error.ttl,
        });

        // Determine transport type to choose the fallback strategy
        const transportType = authInfoWithTransport?.transport?.type;

        // Use waiting pattern only if:
        // 1. Transport is streamable-http (supports keeping connection open)
        // 2. Notifications can be delivered (session is registered in NotificationService)
        // Some LLMs don't support MCP notifications, so we need to fall back to fire-and-forget
        if (transportType === 'streamable-http' && canDeliverNotifications(this.scope as Scope, sessionId, authInfo)) {
          // Waiting mode: Send notification + wait for pub/sub result
          // This keeps the request open and returns the actual tool result
          // when sendElicitationResult is called
          this.logger.info('execute: using waiting fallback for streamable-http', {
            elicitId: error.elicitId,
          });
          const deps: FallbackHandlerDeps = { scope: this.scope as Scope, sessionId, authInfo, logger: this.logger };
          // The answer arrives in another request (sendElicitationResult); in a browser build this one
          // steps aside so that request can run.
          const result = await awaitOutsideRequest(handleWaitingFallback(deps, error, questionId));
          toolContext.output = result;
          this.logger.verbose('execute:done (elicitation waiting fallback)');
          return;
        }

        // Fire-and-forget mode for SSE and other transports
        // Return fallback instructions immediately so the LLM can call sendElicitationResult
        // Set output to fallback response (not an error)
        // This structured response tells the LLM how to continue
        const fallbackResponse: ElicitationFallbackResponse = {
          content: [
            {
              type: 'text',
              text:
                `This tool requires user input to continue.\n\n` +
                `**Question:** ${error.elicitMessage}\n\n` +
                `After collecting the user's response, call the \`sendElicitationResult\` tool with:\n` +
                `- elicitId: "${error.elicitId}"\n` +
                `- action: "accept", "cancel", or "decline"\n` +
                `- content: (the user's response matching the schema below)\n\n` +
                `**Expected Response Schema:**\n\`\`\`json\n${JSON.stringify(error.schema, null, 2)}\n\`\`\``,
            },
          ],
          _meta: {
            elicitationPending: {
              elicitId: error.elicitId,
              message: error.elicitMessage,
              schema: error.schema,
              instructions: 'Call sendElicitationResult tool after collecting user input',
            },
          },
        };
        toolContext.output = asElicitationFallback(fallbackResponse);

        this.logger.verbose('execute:done (elicitation fire-and-forget fallback)');
        return;
      }

      // A public error (e.g. InvalidInputError) already says what the caller should see; so does an
      // InvalidOutputError from a flow the tool delegates to (an agent's `agents:call-agent`), which
      // must reach the client as INVALID_OUTPUT, not wrapped with its stack.
      // Any FrontMCP error (a guard's limit included) keeps its own code; anything else is TOOL_EXECUTION_ERROR.
      throw entryFailure(error, (cause) => new ToolExecutionError(tool.metadata.name, cause));
    }
  }

  /**
   * Settle the key this call holds once the run ended, however it ended: keep the answer finalize sent; once the tool
   * ran, keep the error the caller got when the run failed after it, so a repeat gets that refusal and never runs the
   * tool again; free the key when the tool did not run, or returned a failed (`isError`) result.
   */
  override async afterFinalizeStages(): Promise<void> {
    const claim = this.idempotentClaim;
    if (!claim) return;
    this.idempotentClaim = undefined;
    const { flowError, tool, rawOutput } = this.state;
    let record: IdempotentRecord | undefined;
    // An input request is no end: the retry that brings the input resumes from the output execute() returned
    if (flowError instanceof InputRequiredSignal)
      record = { awaitingInput: this.executed ? { executed: this.executed } : {} };
    else if (!this.toolRan || !tool || isFailedResult(rawOutput)) record = undefined;
    else if (flowError) record = idempotentRefusalOf(answeringErrorOf(flowError, { method: 'tools/call' }));
    else
      record =
        this.keptAnswer ??
        idempotentRefusalOf(new InternalMcpError(`The call of ${tool.fullName} ended without an answer`));
    await this.settleIdempotentClaim(claim, record);
  }

  /** What execute() left: a copy of its output and the input requests counted, for an idempotent call to resume from. */
  private executedOf(output: unknown): NonNullable<IdempotentExecution['executed']> {
    if (!this.idempotentClaim) return { output };
    const inputCounts = this.mrtrExchange()?.inputCounts?.();
    return {
      output: outputSnapshot(output),
      ...(inputCounts && Object.keys(inputCounts).length > 0 && { inputCounts }),
    };
  }

  /** The request's 2026-07-28 input exchange, if it runs under that protocol. */
  private mrtrExchange() {
    return (this.state.toolContext?.tryGetContext() ?? this.tryGetContext())?.getMrtrExchange?.();
  }

  /** Whether this call may ask its client to show the user the confirmation codes of a refusal the tool threw. */
  private asksToShowCodes(): boolean {
    return this.isClientCall() && !this.isTaskRun();
  }

  /**
   * What a call whose tool threw `thrown` fails with. For a refusal with a connect page that asks for a confirmation
   * code, the client shows the user the code before the model gets the link, as `checkToolCredentials` does it.
   */
  private async refusalWithCodesShown(thrown: unknown): Promise<unknown> {
    const refusal = failureOf(thrown);
    if (!(refusal instanceof ToolCredentialsRequiredError) || !this.asksToShowCodes()) return thrown;
    const showCode = connectCodePromptOf(this.tryGetContext(), this.scope.notifications, refusal.toolId, this.logger);
    if (!showCode || refusal.providersWithoutLink().length === 0) return thrown;
    try {
      return await withCodesShown(refusal, showCode, this.mrtrExchange());
    } catch (error) {
      return error;
    }
  }

  /** Keep the output execute() returned on the running call, so a server taking it over goes on from it. */
  private async checkpointIdempotentCall(): Promise<void> {
    const claim = this.idempotentClaim;
    if (!claim || !this.executed) return;
    const execution: IdempotentExecution = { executed: this.executed };
    try {
      if (!(await claim.checkpoint(execution))) this.warnNotKept(new Error('another call took the key over'));
    } catch (error) {
      this.warnNotKept(error);
    }
  }

  private warnNotKept(error: unknown): void {
    this.logger.warn('could not store the idempotent result', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  /**
   * Keep `record` for the key, without the credentials handed out during this request, which a replay to a request
   * that handed out none would not redact; free the key when there is nothing to keep.
   */
  private async settleIdempotentClaim(
    claim: Extract<IdempotencyClaim, { replay: false }>,
    record: IdempotentRecord | undefined,
  ): Promise<void> {
    try {
      if (!record) return await claim.release();
      const kept = await claim.complete(redactHandedOutCredentials(this.credentialsRequest(), record)?.value ?? record);
      if (!kept)
        this.warnNotKept(new Error('it is larger than idempotency.maxResultBytes, or newer keys took its place'));
    } catch (error) {
      this.warnNotKept(error);
      // A tool that ran keeps its key with a refusal, so a repeat never runs it again
      if (!record || !this.toolRan) await claim.release().catch(() => undefined);
      else {
        const refusal = idempotentRefusalOf(new InternalMcpError('The result of this call could not be kept'));
        await claim.complete(refusal).catch(() => undefined);
      }
    }
  }

  /** The answer finalize sent for the tool's output, which a replay sends again, with the data a UI tool's UI renders. */
  private async idempotentAnswerOf(
    output: unknown,
    parsed: z.infer<typeof outputSchema>,
  ): Promise<IdempotentAnswer | undefined> {
    if (!this.idempotentClaim || isFailedResult(output)) return undefined;
    const { tool } = this.state.required;
    const ownMeta = typeof output === 'object' && output !== null ? Reflect.get(output, '_meta') : undefined;
    const answer =
      typeof ownMeta === 'object' && ownMeta !== null ? { ...parsed, _meta: { ...parsed._meta, ...ownMeta } } : parsed;
    return hasUIConfig(tool.metadata) ? { answer, ui: await this.uiDataOf(output) } : { answer };
  }

  @Stage('validateOutput')
  async validateOutput() {
    this.logger.verbose('validateOutput:start');
    const { toolContext } = this.state;
    if (!toolContext) {
      return;
    }
    toolContext.mark('validateOutput');

    // Store the RAW output for plugins (cache, PII, etc.) to inspect
    this.state.set('rawOutput', toolContext.output);

    this.logger.verbose('validateOutput:done');
  }

  @Stage('releaseSemaphore')
  async releaseSemaphore() {
    this.logger.verbose('releaseSemaphore:start');
    const ticket = this.state.semaphoreTicket as SemaphoreTicket | undefined;
    if (ticket) {
      const release = async () => {
        try {
          await ticket.release();
          this.logger.verbose('releaseSemaphore: slot released');
        } catch (error) {
          this.logger.warn('releaseSemaphore: failed to release slot', error);
        }
      };
      // A timed-out execute() keeps its slot until it actually stops running
      const abandonedExecution = this.state.abandonedExecution;
      if (abandonedExecution) void abandonedExecution.then(release, release);
      else await release();
    }
    this.state.toolContext?.mark('releaseSemaphore');
    this.logger.verbose('releaseSemaphore:done');
  }

  @Stage('releaseQuota')
  async releaseQuota() {
    this.logger.verbose('releaseQuota:start');
    // release rate limiting
    this.state.toolContext?.mark('releaseQuota');
    this.logger.verbose('releaseQuota:done');
  }

  /**
   * Apply UI rendering to the tool response.
   * This stage handles all UI-related logic including platform detection,
   * serving mode resolution, and content formatting.
   */
  @Stage('applyUI')
  async applyUI() {
    this.logger.verbose('applyUI:start');
    const { tool, input } = this.state;

    // Skip UI for calls that want the data only: an agent's tool calls, and the calls a widget
    // makes back to the server, through `ui/callServerTool` or a `tools/call` its bridge marks
    const ctx = this.input.ctx;
    if (ctx?._skipUI || isWidgetCall(input?.['_meta'])) {
      this.logger.verbose('applyUI:skip (agent or widget call - structured data only)');
      return;
    }

    // Skip if no tool or no UI config
    if (!tool || !hasUIConfig(tool.metadata)) {
      this.logger.verbose('applyUI:skip (no UI config)');
      return;
    }
    if (this.replay && !this.replay.ui) {
      this.logger.verbose('applyUI:skip (a replay of an answer stored without UI data)');
      return;
    }
    const rawOutput = await this.uiOutput();

    try {
      const scope = this.scope;
      const { buildToolResponseContent, isUIRenderFailure, resolveServingMode } = await import('../ui/ui-render.js');

      const requestId: string = randomUUID();

      const platformType = this.callerPlatformType();
      const htmlResponsePrefix = htmlResponsePrefixFor(tool.metadata.ui, platformType);

      // Resolve the effective serving mode based on configuration and client capabilities.
      // The tool's own `ui.servingMode` wins, then its app's and the server's `ui.servingMode`
      // defaults (#720); unset everywhere it is 'auto', which selects the best mode for the platform
      const configuredMode = toolServingMode(tool, this.scope);
      const resolvedMode = resolveServingMode({
        configuredMode,
        platformType,
      });

      // If client doesn't support UI (e.g., Gemini, unknown, or forced mode not available)
      // skip UI rendering entirely
      if (!resolvedMode.supportsUI || resolvedMode.effectiveMode === null) {
        this.logger.verbose('applyUI: Skipping UI (client does not support it)', {
          tool: tool.metadata.name,
          platform: platformType,
          configuredMode,
          reason: resolvedMode.reason,
        });
        if (htmlResponsePrefix !== undefined) await this.applyHtmlResponse(htmlResponsePrefix, undefined, platformType);
        return;
      }

      const servingMode = resolvedMode.effectiveMode;
      const useStructuredContent = resolvedMode.useStructuredContent;
      let htmlContent: string | undefined;
      let uiMeta: Record<string, unknown> = {};

      if (!scope.toolUI) {
        this.logger.verbose('applyUI: toolUI not available, skipping UI rendering');
        return;
      }

      if (servingMode === 'static' || servingMode === 'direct-url' || servingMode === 'custom-url') {
        // The page is not rendered per call: the host loads it from the `ui://` resource, or from the
        // URL that resource frames, and gets this call's data from the result
        this.logger.verbose('applyUI: UI served from its resource (structured data only)', {
          tool: tool.metadata.name,
          platform: platformType,
          servingMode,
        });
      } else {
        // For inline mode (default): render HTML with data embedded
        const uiRenderResult = await scope.toolUI.renderAndRegisterAsync({
          toolName: scope.toolUI.registeredToolName(tool.fullName),
          ownsPage: widgetToolOf(scope.tools, tool.fullName) === tool,
          requestId,
          input:
            input?.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments)
              ? (input.arguments as Record<string, unknown>)
              : {},
          output: rawOutput,
          structuredContent: undefined,
          uiConfig: tool.metadata.ui,
          platformType,
        });

        // Handle graceful degradation: rendering failed in production
        if (isUIRenderFailure(uiRenderResult)) {
          this.logger.warn('applyUI: UI rendering failed (graceful degradation)', {
            tool: tool.metadata.name,
            reason: uiRenderResult.reason,
            platform: platformType,
          });
          // Proceed without UI - tool result will not have ui/html metadata
          htmlContent = undefined;
          uiMeta = {};
        } else {
          // Extract HTML from platform-specific meta key
          const htmlKey = 'ui/html';
          htmlContent = uiRenderResult?.meta?.[htmlKey] as string | undefined;
          // Fallback to ui/html for compatibility
          if (!htmlContent) {
            htmlContent = uiRenderResult?.meta?.['ui/html'] as string | undefined;
          }
          uiMeta = uiRenderResult.meta || {};
        }
      }

      // Build the response content using the extracted utility
      const uiResult = buildToolResponseContent({
        rawOutput,
        htmlContent,
        servingMode,
        useStructuredContent,
        platformType,
      });

      // Store UI result and metadata in state for finalize stage
      this.state.set('uiResult', uiResult);
      this.state.set('uiMeta', uiMeta);
      if (htmlResponsePrefix !== undefined) await this.applyHtmlResponse(htmlResponsePrefix, htmlContent, platformType);

      this.logger.verbose('applyUI: UI processed', {
        tool: tool.metadata.name,
        platform: platformType,
        servingMode,
        useStructuredContent,
        format: uiResult.format,
        contentCleared: uiResult.contentCleared,
      });
    } catch (error) {
      // UI rendering failure should not fail the tool call
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorStack = error instanceof Error ? error.stack : undefined;
      const uiConfig = tool.metadata.ui;

      this.logger.error('applyUI: UI rendering failed', {
        tool: tool.metadata.name,
        error: errorMessage,
        stack: errorStack,
        templateType: uiConfig?.template
          ? typeof uiConfig.template === 'function'
            ? 'react-component'
            : typeof uiConfig.template === 'string'
              ? uiConfig.template.endsWith('.tsx') || uiConfig.template.endsWith('.jsx')
                ? 'react-file'
                : 'html-file'
              : 'unknown'
          : 'none',
      });

      // In debug mode, also log to console for immediate visibility
      if (isDebug() || isDevelopment()) {
        console.error('[FrontMCP] UI Rendering Error:', {
          tool: tool.metadata.name,
          error: errorMessage,
          stack: errorStack,
        });
      }
    }

    this.logger.verbose('applyUI:done');
  }

  /**
   * Add the dual payload (`ui.htmlResponsePrefix`): a second text block holding this call's page in
   * an `html` code fence, after the JSON text, for a Claude client that renders no widget. The page
   * is rendered for this call when the serving mode didn't, and goes to this caller only.
   */
  private async applyHtmlResponse(prefix: string, renderedHtml: string | undefined, platformType: AIPlatformType) {
    const { tool, input } = this.state;
    if (!tool || !this.scope.toolUI) return;
    const rawOutput = await this.uiOutput();
    const { buildHtmlResponseText, buildToolResponseContent, isUIRenderFailure } = await import('../ui/ui-render.js');

    let html = renderedHtml;
    if (html === undefined) {
      const rendered = await this.scope.toolUI.renderAndRegisterAsync({
        toolName: this.scope.toolUI.registeredToolName(tool.fullName),
        ownsPage: widgetToolOf(this.scope.tools, tool.fullName) === tool,
        input:
          input?.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments)
            ? input.arguments
            : {},
        output: rawOutput,
        uiConfig: tool.metadata.ui,
        platformType,
      });
      html = isUIRenderFailure(rendered) ? undefined : (rendered.meta['ui/html'] as string | undefined);
    }
    if (!html) return;

    const uiResult =
      this.state.uiResult ??
      buildToolResponseContent({ rawOutput, servingMode: 'none', useStructuredContent: false, platformType });
    this.state.set('uiResult', {
      ...uiResult,
      content: [...uiResult.content, { type: 'text', text: buildHtmlResponseText(prefix, html) }],
    });
  }

  /**
   * Finalize the tool response.
   * Validates output, applies UI result from applyUI stage, and sends the response.
   *
   * Note: This stage runs even when execute fails (as part of cleanup).
   * If rawOutput is undefined, it means an error occurred during execution
   * and the error will be propagated by the flow framework - we should not
   * throw a new error here.
   */
  @Stage('finalize')
  async finalize() {
    try {
      await this.finalizeAnswer();
    } catch (error) {
      // A failed finalize (an output off its schema) stops the stages after it, `countCall` included
      const failure = error instanceof FlowControl ? (error.type === 'fail' ? failureOf(error) : undefined) : error;
      if (failure !== undefined)
        this.countCallOnce(failure instanceof Error ? failure : new InternalMcpError(String(failure)));
      throw error;
    }
  }

  private async finalizeAnswer() {
    this.logger.verbose('finalize:start');
    const { tool, rawOutput } = this.state;
    const filesMeta = this.state.toolFiles?.resultMeta();
    const resultMeta = filesMeta ? { ...this.state.resultMeta, ...filesMeta } : this.state.resultMeta;

    if (!tool) {
      // No tool found - this is an early failure, just skip finalization
      this.logger.verbose('finalize: skipping (no tool in state)');
      return;
    }

    if (rawOutput === undefined || this.state.flowError) {
      // A hook that skipped the tool (an Around hook that does not call next()) and set the typed
      // `output` answers with it, as `respond()` would have; a replay gets the UI rendered from its stored data
      const { output } = this.state;
      if (rawOutput === undefined && !this.state.flowError && output !== undefined) {
        this.logger.verbose('finalize: answering with the output a hook set');
        if (this.idempotentClaim) this.keptAnswer = { answer: output };
        this.answer(output === this.replay?.output ? this.withUI(tool, { ...output }) : output);
      }
      // No output, or a failed run (whatever output respond() recorded before the failure): skip finalization
      // The original error will be propagated by the flow framework
      this.logger.verbose('finalize: skipping (no output, or the call failed)');
      return;
    }

    // Parse and construct the MCP-compliant output
    const outputPolicies = toolOutputPolicies(tool, this.scope);
    const parseResult = await tool.safeParseOutputAsync(rawOutput, {
      undeclaredKeys: resolveUndeclaredKeysPolicy(...outputPolicies),
      onUndeclaredKeys: (keyPaths) => this.warnUndeclaredKeysOnce(tool, keyPaths),
      validateStructuredContent: resolveStructuredContentValidation(...outputPolicies),
      onInvalidStructuredContent: () => this.warnInvalidStructuredContentOnce(tool),
    });

    if (!parseResult.success) {
      this.logger.error('finalize: output validation failed', {
        tool: tool.metadata.name,
        errors: parseResult.error,
      });
      throw parseResult.error instanceof InvalidOutputError ? parseResult.error : new InvalidOutputError();
    }

    // Reject non-finite numbers (Infinity / -Infinity / NaN) — JSON.stringify
    // silently coerces them to `null`, which Zod's `z.number()` accepts as
    // valid input but produces corrupted output for downstream consumers.
    // Opt-out via `output: { allowNonFinite: true }` on the tool, its app or the server.
    if (!resolveAllowNonFinite(...outputPolicies)) {
      const found = findNonFiniteNumber(parseResult.data);
      if (found) {
        this.logger.error('finalize: non-finite number in tool output', {
          tool: tool.metadata.name,
          path: found.path,
          value: String(found.value),
        });
        throw new InvalidOutputError({
          reason: 'non-finite-number',
          path: found.path,
          value: String(found.value),
        });
      }
    }

    const parsed = parseResult.data;
    // A copy: the parsed answer can be the tool's own CallToolResult, which may be cached or frozen
    const result = { ...parsed };

    // Preserve any _meta the tool returned itself
    // Runtime type guard to safely extract _meta from rawOutput
    const rawMeta = (() => {
      if (typeof rawOutput !== 'object' || rawOutput === null) return undefined;
      const meta = (rawOutput as Record<string, unknown>)['_meta'];
      if (typeof meta !== 'object' || meta === null) return undefined;
      return meta as Record<string, unknown>;
    })();
    if (rawMeta) {
      result._meta = { ...result._meta, ...rawMeta };
    }

    // Metadata hooks recorded for the result (e.g. the cache plugin's cache: 'hit')
    if (resultMeta) {
      result._meta = { ...result._meta, ...resultMeta };
    }

    this.withUI(tool, result);

    // Log the final result being sent
    this.logger.verbose('finalize: sending response', {
      tool: tool.metadata.name,
      hasContent: Array.isArray(result.content) && result.content.length > 0,
      contentParts: Array.isArray(result.content) ? result.content.length : 0,
      contentBytes: Array.isArray(result.content)
        ? result.content.reduce((sum, part) => {
            const str = JSON.stringify(part);
            return (
              sum +
              (typeof Buffer !== 'undefined'
                ? Buffer.byteLength(str, 'utf8')
                : new TextEncoder().encode(str).byteLength)
            );
          }, 0)
        : 0,
      hasStructuredContent: result.structuredContent !== undefined,
      hasMeta: result._meta !== undefined,
      metaKeys: result._meta ? Object.keys(result._meta) : [],
      isError: result.isError,
    });

    // An idempotent call keeps the answer sent here for its key, which a repeat gets without running the tool
    this.keptAnswer = await this.idempotentAnswerOf(rawOutput, parsed);

    // Respond with the properly formatted MCP result; the stages after this one may replace it
    this.answer(result);
    this.logger.verbose('finalize:done');
  }

  /** `result` with the UI `applyUI` built for the call, and the note on the undeclared arguments parsing dropped. */
  private withUI(tool: CallToolEntry, result: z.infer<typeof outputSchema>): z.infer<typeof outputSchema> {
    const { uiResult, uiMeta, undeclaredArgumentsNote } = this.state;
    if (uiResult) {
      // The first block is the output as JSON, and the page of a dual payload may follow it
      result.content = this.hasOwnContent ? [...result.content, ...uiResult.content.slice(1)] : uiResult.content;
      // A listed outputSchema describes the parsed structuredContent, which a primitive output's UI result is not
      const keepsListedStructuredContent =
        this.hasOwnContent || (result.structuredContent !== undefined && this.listsOutputSchema(tool));
      if (
        uiResult.structuredContent !== undefined &&
        uiResult.structuredContent !== null &&
        !keepsListedStructuredContent
      ) {
        result.structuredContent = uiResult.structuredContent as Record<string, unknown>;
      }
      if (uiMeta) result._meta = { ...result._meta, ...uiMeta };
    }
    if (undeclaredArgumentsNote) result.content = [...result.content, { type: 'text', text: undeclaredArgumentsNote }];
    return result;
  }

  /** Replace in the answer each credential value `this.authProviders` handed out during the request (#1673). */
  @Stage('redactCredentials')
  async redactCredentials() {
    const { output } = this.state;
    if (!output) return;
    const redaction = redactHandedOutCredentials(this.credentialsRequest(), output);
    if (!redaction) return;
    if (redaction.firstInRequest) this.warnRedactedCredentials(redaction.providers, 'answered with');
    this.answer(redaction.value);
  }

  /**
   * Replace the handed-out credentials in the output execute() left, before the hooks after it read it: a cache or the
   * idempotency ledger keeps it, and replays it to a request that handed out none.
   */
  private redactExecuteOutput(toolContext: { output?: unknown }): void {
    const redaction = redactHandedOutCredentials(this.credentialsRequest(), toolContext.output);
    if (!redaction) return;
    if (redaction.firstInRequest) this.warnRedactedCredentials(redaction.providers, 'answered with');
    toolContext.output = redaction.value;
  }

  /** The request context `this.authProviders` noted its handed-out credentials on. */
  private credentialsRequest(): object | undefined {
    return this.state.toolContext?.tryGetContext() ?? this.tryGetContext();
  }

  private warnRedactedCredentials(providers: string[], what: string): void {
    const named = providers.map((provider) => `"${provider}"`).join(', ');
    this.logger.warn(
      `Tool "${this.toolName}" ${what} the credential of authProviders provider ${named}; it was replaced with ` +
        '[REDACTED]. Send credentials with this.fetch(url, { credentials: { provider } }) or this.authProviders.headers() ' +
        'and keep them out of results, or set authProvidersVault.redactToolResults: false ' +
        '(https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-072-credentials-stay-out-of-tool-results-and-serialize-redacted).',
    );
  }

  /**
   * Fit the answer to `output.budget` (Tool > App > server), unless the cut breaks the outputSchema
   * the client validates `structuredContent` against. A plugin can replace this stage.
   */
  @Stage('fitAnswer')
  async fitAnswer() {
    const { tool, output } = this.state;
    if (!tool || !output || !this.isClientCall()) return;
    const budget = resolveOutputBudget(...toolOutputPolicies(tool, this.scope));
    const fitted = budget && fitToolAnswer(output, budget);
    if (!fitted) return;
    const mismatch =
      fitted.structuredContent !== output.structuredContent && this.clientValidatesStructuredContent(tool)
        ? outputSchemaMismatch(tool.getRawOutputSchema() as Record<string, unknown>, fitted.structuredContent)
        : undefined;
    if (mismatch === undefined) {
      this.answer(fitted);
    } else if (!reportedUnfittedTools.has(tool)) {
      reportedUnfittedTools.add(tool);
      this.logger.warn(
        `Tool "${tool.metadata.name}" answered over its ${budget.maxBytes}-byte output.budget and was sent whole: ` +
          `the cut answer breaks its outputSchema (${mismatch}). Loosen the schema, or raise or turn off the budget.`,
      );
    }
  }

  /** Shape the answer for the caller's `clients` profile: text, `structuredContent` or both. */
  @Stage('shapeAnswer')
  async shapeAnswer() {
    const { tool, output, uiResult } = this.state;
    if (!tool || !output || uiResult || !this.isClientCall()) return;
    const mode = this.callerProfile()?.structured;
    const shaped = mode && shapeToolAnswer(output, mode, this.listsOutputSchema(tool));
    if (shaped) this.answer(shaped);
  }

  /** Count the call on `/metrics`, per tool, client platform and outcome, and a failure by its code. */
  @Stage('countCall')
  async countCall() {
    this.countCallOnce(this.error);
  }

  /**
   * Count the call once: from `countCall`, or from `finalize` when it fails, as `countCall` then never runs. A call
   * that asks the client for input (`input_required`) is not counted: the retry that carries the answer is.
   */
  private countCallOnce(failure: Error | undefined): void {
    const { tool, output } = this.state;
    if (this.callCounted || !tool || !this.isClientCall() || isInterimSignal(failure)) return;
    this.callCounted = true;
    const metrics = this.scope.metadata.metrics;
    const failed = failure !== undefined || output?.isError === true;
    countBuiltin(metrics, 'toolCalls', {
      tool: tool.fullName,
      client: this.callerPlatformType(),
      outcome: failed ? 'error' : 'ok',
    });
    if (!failed) return;
    const code = failure
      ? answeringErrorOf(failure, { method: 'tools/call', stage: 'execute', entryName: tool.fullName }).code
      : output?._meta?.['code'];
    countBuiltin(metrics, 'toolErrors', { tool: tool.fullName, code: errorCodeLabel(tool.fullName, code) });
  }

  /** Count what the answer costs on `/metrics`, per tool and per client platform. */
  @Stage('meterAnswer')
  async meterAnswer() {
    const { tool, output } = this.state;
    if (!tool || !output || !this.isClientCall() || !meteringEnabled(this.scope.metadata.metrics)) return;
    try {
      recordAnswerCost(measureAnswer(output), { tool: tool.fullName, client: this.callerPlatformType() });
    } catch (error) {
      this.logger.warn('meterAnswer: could not count the answer', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Answer the call. Each answer, a stage's or a hook's (an `Around('finalize')` that redacts it),
   * becomes `state.output`, which the stages after `finalize` fit, shape and count.
   *
   * A hook that answers before the call has an output (the tool did not run, or did not return) answers with the
   * tool's output instead, as `ctx.state.toolContext.respond()` does: `finalize` checks it against `outputSchema`
   * and builds `content` and `structuredContent` from it, and sends a result with a `content` array as it is
   * (BC2-011).
   */
  override respond(output: z.infer<typeof outputSchema>): never {
    if (this.answersAsToolOutput()) {
      this.state.set('rawOutput', output);
      throw FlowControl.respond(output);
    }
    return this.answer(output);
  }

  /** End the call with a complete result, which becomes `state.output`. */
  private answer(output: z.infer<typeof outputSchema>): never {
    const answer = outputSchema.parse(output);
    this.state.set('output', answer);
    throw FlowControl.respond(answer);
  }

  /** Whether a hook's `respond(value)` is the tool's output, to finalize as a returned value is. */
  private answersAsToolOutput(): boolean {
    const { tool, rawOutput, output: answered } = this.state;
    // Only before the call has an output: later answers (an Around('finalize') that redacts one) are whole results
    return !!tool && rawOutput === undefined && answered === undefined;
  }

  /** Whether this is the task runner's own run of a task-augmented call, which was checked when it created the task. */
  isTaskRun(): boolean {
    return isTaskRunContext(this.input.ctx);
  }

  /** The limits this run takes its place in: none in a task worker, whose server took the place of the task's call. */
  private limitsOfRun(): GuardManager | undefined {
    return isAdmittedTaskRun(this.input.ctx) ? undefined : this.scope.rateLimitManager;
  }

  /** Whether a client called the tool, rather than a tool, agent or job in process (`this.callTool()`). */
  isClientCall(): boolean {
    const callerCtx = this.input.ctx as { internalCall?: boolean; agentPrivateCall?: boolean } | undefined;
    return !(callerCtx?.internalCall || callerCtx?.agentPrivateCall || getRunningTool());
  }

  /**
   * The caller's platform: the session's (from its user agent, then `initialize`), else this
   * request's client info, else the notification service's; 'unknown' when none was recognized.
   */
  private callerPlatformType(): AIPlatformType {
    const { authInfo } = this.state;
    const sessionId = authInfo?.sessionId;
    return (
      authInfo?.sessionIdPayload?.platformType ??
      this.tryGetContext()?.platformType ??
      (sessionId ? this.scope.notifications.getPlatformType(sessionId, authInfo) : undefined) ??
      'unknown'
    );
  }

  /** The caller's platform for a tool meant for the MCP Apps page: what it negotiated before a user-agent guess. */
  private appPagePlatform(): string | undefined {
    const { authInfo } = this.state;
    const sessionId = authInfo?.sessionId;
    return knownPlatformOf(
      this.tryGetContext()?.platformType,
      sessionId ? this.scope.notifications.getPlatformType(sessionId, authInfo) : undefined,
      authInfo?.sessionIdPayload?.platformType,
    );
  }

  private callerProfile(): ClientProfile | undefined {
    return callerClientProfile(this.scope.metadata.clients, {
      context: this.tryGetContext(),
      authInfo: this.state.authInfo,
      notifications: this.scope.notifications,
    });
  }

  /** Whether the caller is listed the tool's `outputSchema` and gets `structuredContent`, so it may validate it. */
  private clientValidatesStructuredContent(tool: CallToolEntry): boolean {
    return this.listsOutputSchema(tool) && this.callerProfile()?.structured !== 'text';
  }

  /** Whether `tools/list` lists the tool's `outputSchema`, so a client can read `structuredContent` alone. */
  private listsOutputSchema(tool: CallToolEntry): boolean {
    const schemaMode = resolveOutputSchemaMode(...toolOutputPolicies(tool, this.scope));
    const schema = tool.getRawOutputSchema();
    const isObjectSchema = typeof schema === 'object' && schema !== null && Reflect.get(schema, 'type') === 'object';
    return (schemaMode === 'definition' || schemaMode === 'both') && isObjectSchema;
  }

  /** What the UI renders and echoes for the call: a replay's stored data, else {@link uiDataOf} the tool's output. */
  private async uiOutput(): Promise<unknown> {
    const { data, hasOwnContent } = this.replay ? (this.replay.ui ?? {}) : await this.uiDataOf(this.state.rawOutput);
    this.hasOwnContent = hasOwnContent === true;
    return data;
  }

  /**
   * What the UI renders and echoes: what the `outputSchema` declares, and undeclared keys under 'keep'; parsed once. Of a
   * CallToolResult the tool returned itself, it is the `structuredContent`.
   */
  private async uiDataOf(output: unknown): Promise<UiData> {
    const { tool } = this.state;
    if (!tool) return { data: output };
    if (this.declaredUiOutput && this.declaredUiOutput.output === output) return this.declaredUiOutput.ui;
    const keepsUndeclaredKeys = resolveUndeclaredKeysPolicy(...toolOutputPolicies(tool, this.scope)) === 'keep';
    const value = await declaredOutput(tool, output, keepsUndeclaredKeys ? 'keep' : 'strip');
    const { outputJsonSchema } = tool.metadata;
    const hasOwnContent = await isReturnedCallToolResultAsync(tool.outputSchema, output, { outputJsonSchema });
    const structured = hasOwnContent ? (value as { structuredContent?: unknown }).structuredContent : undefined;
    const ui: UiData = hasOwnContent ? { data: structured ?? value, hasOwnContent } : { data: value };
    this.declaredUiOutput = { output, ui };
    return ui;
  }

  private warnInvalidStructuredContentOnce(tool: CallToolEntry): void {
    if (reportedInvalidStructuredContent.has(tool)) return;
    reportedInvalidStructuredContent.add(tool);
    this.logger.warn(
      `Tool "${tool.metadata.name}" returned a CallToolResult whose structuredContent is missing or does not ` +
        "match its outputSchema, and output.validateStructuredContent: 'warn' sent it as returned. Without 'warn' " +
        'such an answer is refused with INVALID_OUTPUT.',
    );
  }

  private warnUndeclaredKeysOnce(tool: CallToolEntry, keyPaths: string[]): void {
    const newKeyPaths = unreportedKeyPaths(reportedUndeclaredKeyPaths, tool, keyPaths);
    if (newKeyPaths.length === 0) return;
    this.logger.warn(
      `Tool "${tool.metadata.name}" answered with keys its outputSchema does not declare, so they were stripped: ` +
        `${newKeyPaths.join(', ')}. Declare them, or set output.undeclaredKeys to 'strip', 'keep' or 'fail'.`,
    );
  }
}

/** The key paths not reported for `tool` yet, cut as a message shows them and recorded so, up to the most it reports. */
function unreportedKeyPaths(
  reported: WeakMap<CallToolEntry, Set<string>>,
  tool: CallToolEntry,
  keyPaths: readonly string[],
): string[] {
  const reportedKeyPaths = reported.get(tool) ?? new Set<string>();
  reported.set(tool, reportedKeyPaths);
  const roomLeft = MAX_REPORTED_UNDECLARED_KEY_PATHS - reportedKeyPaths.size;
  if (roomLeft <= 0) return [];
  const shown = [...new Set(keyPaths.map(shortenedKeyPath))];
  const newKeyPaths = shown.filter((keyPath) => !reportedKeyPaths.has(keyPath)).slice(0, roomLeft);
  newKeyPaths.forEach((keyPath) => reportedKeyPaths.add(keyPath));
  return newKeyPaths;
}

/**
 * The part of `execute()`'s output the tool declared in its `outputSchema`. Everything the UI
 * renders or echoes (widget data, text content, structuredContent) must be built from this, never
 * from the raw value, or fields the schema leaves out would reach the client through the UI path.
 */
async function declaredOutput(
  tool: Pick<ToolEntry, 'outputSchema' | 'safeParseOutputAsync' | 'metadata'> | undefined,
  output: unknown,
  undeclaredKeys: 'strip' | 'keep',
): Promise<unknown> {
  if (!tool?.outputSchema || typeof output !== 'object' || output === null || Array.isArray(output)) return output;
  const parsed = await tool.safeParseOutputAsync(output, { undeclaredKeys });
  if (!parsed.success) return output;
  const { outputJsonSchema } = tool.metadata;
  if (await isReturnedCallToolResultAsync(tool.outputSchema, output, { outputJsonSchema })) return parsed.data;
  const structured = parsed.data.structuredContent;
  return typeof structured === 'object' && structured !== null && !Array.isArray(structured) ? structured : output;
}
