import { trace } from '@opentelemetry/api';

import {
  AgentCallHook,
  DynamicPlugin,
  EventDeliverHook,
  EventPollHook,
  EventPublishHook,
  EventPublishHttpHook,
  EventStreamHook,
  EventSubscribeHook,
  EventUnsubscribeHook,
  FlowHooksOf,
  FRONTMCP_CONTEXT,
  FRONTMCP_LOGGER,
  HttpHook,
  ListEventsHook,
  ListResourcesHook,
  ListResourceTemplatesHook,
  ListToolsHook,
  Plugin,
  ProviderScope,
  ResourceHook,
  ToolHook,
  type FrontMcpLogger,
  type ProviderType,
} from '@frontmcp/sdk';

import { createSinks } from '../logging/sink.factory';
import { StructuredLogTransport } from '../logging/structured-log-transport';
import { OTEL_CONFIG, OTEL_TRACER } from '../otel/otel.tokens';
import type { TracingOptions } from '../otel/otel.types';
import type { StartupTelemetryData } from '../otel/spans/startup.span';
import { RequestLogCollector } from '../request-log/request-log.collector';
import {
  completeRequestLog,
  currentRequestLog,
  recordRequestLogAuth,
  recordRequestLogFailure,
  recordRequestLogOutput,
  startRequestLog,
} from '../request-log/request-log.hooks';
import { REQUEST_LOG_COLLECTOR } from '../request-log/request-log.tokens';
import type { RequestLogCollectorOptions } from '../request-log/request-log.types';
import { CallMonitor } from '../stalls/call-monitor';
import { TelemetryAccessor } from '../telemetry/telemetry.accessor';
import { TelemetryFactory } from '../telemetry/telemetry.factory';
import { TELEMETRY_ACCESSOR, TELEMETRY_FACTORY } from '../telemetry/telemetry.tokens';
import {
  // Hook observation
  installHookObserver,
  onAgentDidExecute,
  onAgentDidExecuteEnrich,
  onAgentDidFinalize,
  onAgentWillExecute,
  onAgentWillFind,
  // Agent flow
  onAgentWillParse,
  // Auth flows
  onEntryDidCheckAuthorities,
  onEntryWillCheckAuthorities,
  onGenericFlowDidFinalize,
  onGenericFlowStage,
  // Generic flow helpers
  onGenericFlowWillStart,
  onHttpDidAcquireQuota,
  onHttpDidAuthenticate,
  onHttpDidCheckAuth,
  onHttpDidFinalize,
  onHttpDidRoute,
  onHttpWillAcquireQuota,
  onHttpWillAuthenticate,
  onHttpWillCheckAuth,
  onHttpWillRoute,
  // HTTP flow
  onHttpWillTrace,
  onPromptDidExecute,
  onPromptDidFinalize,
  onPromptWillExecute,
  onPromptWillFind,
  // Prompt flow
  onPromptWillParse,
  onResourceDidExecute,
  onResourceDidFinalize,
  onResourceWillExecute,
  onResourceWillFind,
  // Resource flow
  onResourceWillParse,
  onToolWillCheckAuth as onToolCheckAuth,
  onToolDidExecute,
  onToolDidFinalize,
  onToolWillApplyUI,
  onToolWillCreateContext,
  onToolWillExecute,
  onToolWillFindTool,
  // Tool flow
  onToolWillParse,
  onToolWillValidateInput,
  onToolWillValidateOutput,
  onTransportDidFinalize,
  onTransportDidRoute,
  onTransportStage,
  // Transport flows
  onTransportWillStart,
  // Startup report
  reportStartup,
  runInHookSpan,
  // Session tracing ID
  sessionTracingId,
  // Fetch wrapping
  wrapContextFetch,
  type FlowContextLike,
  type HookObserver,
} from './observability.hooks';
import { resolveDevEventsOptions, resolveStallOptions } from './observability.options';
import type {
  ObservabilityLoggingOptions,
  ObservabilityPluginOptions,
  ObservabilityPluginOptionsInput,
} from './observability.plugin.types';

// Hook decorators for flows without SDK-exported constants
const PromptHook = FlowHooksOf('prompts:get-prompt' as any);
const ListPromptsHook = FlowHooksOf('prompts:list-prompts' as any);
const SkillSearchHook = FlowHooksOf('skills:search' as any);
const SkillLoadHook = FlowHooksOf('skills:load' as any);
const CompletionHook = FlowHooksOf('completion:complete' as any);

// Transport flow hooks
const LegacySseHook = FlowHooksOf('handle:legacy-sse' as any);
const StreamableHttpHook = FlowHooksOf('handle:streamable-http' as any);
const StatelessHttpHook = FlowHooksOf('handle:stateless-http' as any);

// OAuth flow hooks
const OAuthTokenHook = FlowHooksOf('oauth:token' as any);
const OAuthAuthorizeHook = FlowHooksOf('oauth:authorize' as any);
const OAuthCallbackHook = FlowHooksOf('oauth:callback' as any);
const OAuthProviderCallbackHook = FlowHooksOf('oauth:provider-callback' as any);
const OAuthRegisterHook = FlowHooksOf('oauth:register' as any);

// Elicitation flow hooks
const ElicitRequestHook = FlowHooksOf('elicitation:request' as any);
const ElicitResultHook = FlowHooksOf('elicitation:result' as any);

// Resource subscription hooks
const SubscribeResourceHook = FlowHooksOf('resources:subscribe' as any);
const UnsubscribeResourceHook = FlowHooksOf('resources:unsubscribe' as any);

// Skills HTTP hooks
const SkillsHttpLlmTxtHook = FlowHooksOf('skills-http:llm-txt' as any);
const SkillsHttpLlmFullTxtHook = FlowHooksOf('skills-http:llm-full-txt' as any);
const SkillsHttpApiHook = FlowHooksOf('skills-http:api' as any);

// Well-known hooks
const WellKnownJwksHook = FlowHooksOf('well-known.jwks' as any);
const WellKnownOAuthServerHook = FlowHooksOf('well-known.oauth-authorization-server' as any);
const WellKnownPrmHook = FlowHooksOf('well-known.prm' as any);

// Logging hooks
const LoggingSetLevelHook = FlowHooksOf('logging:set-level' as any);

// The typed hooks name only a flow's own stages, and these flows have no finalize stage: their Finally('finalize')
// hooks still run when the flow ends, however it ended.
const ListToolsEndHook = FlowHooksOf('tools:list-tools' as any);
const ListResourcesEndHook = FlowHooksOf('resources:list-resources' as any);
const ListResourceTemplatesEndHook = FlowHooksOf('resources:list-resource-templates' as any);
const EventPublishEndHook = FlowHooksOf('events:publish' as any);
const EventDeliverEndHook = FlowHooksOf('events:deliver' as any);

const DEFAULT_TRACING: TracingOptions = {
  httpSpans: true,
  executionSpans: true,
  hookSpans: false,
  fetchSpans: true,
  flowStageEvents: true,
  transportSpans: true,
  authSpans: true,
  oauthSpans: true,
  elicitationSpans: true,
  startupReport: true,
};

/**
 * ObservabilityPlugin — comprehensive, zero-config OpenTelemetry instrumentation
 * for the entire FrontMCP system.
 *
 * When installed, spans are created automatically for:
 * - HTTP requests (every stage: trace → auth → route → transport → finalize)
 * - Tool calls (parseInput → findTool → auth → validate → execute → UI → finalize)
 * - Resource reads (parseInput → find → execute → validate → finalize)
 * - Prompt invocations (parseInput → find → execute → validate → finalize)
 * - Agent calls (parseInput → find → auth → validate → execute → finalize)
 * - Skills (search, load)
 * - List operations (tools, resources, prompts, resource templates, events)
 * - Completions
 * - Session lifecycle (creation, auth verification)
 *
 * Single trace ID per request. Privacy-safe session tracing ID.
 * Every flow stage recorded as a timed span event.
 */
@Plugin({
  name: 'observability',
  description: 'Full-system OpenTelemetry instrumentation, structured logging, and request logs',
  providers: [],
  contextExtensions: [
    {
      property: 'telemetry',
      token: TELEMETRY_ACCESSOR,
      errorMessage:
        'ObservabilityPlugin is not installed or tracing is disabled. ' +
        'Add ObservabilityPlugin.init() to your plugins array.',
    },
  ],
})
export default class ObservabilityPlugin extends DynamicPlugin<
  ObservabilityPluginOptions,
  ObservabilityPluginOptionsInput
> {
  static defaultOptions: ObservabilityPluginOptions = {
    tracing: DEFAULT_TRACING,
    logging: false,
    requestLogs: false,
    stalls: false,
    devEvents: false,
  };

  options: ObservabilityPluginOptions;
  private tracingOpts: TracingOptions;

  constructor(options: ObservabilityPluginOptionsInput = {}) {
    super();
    this.options = resolveOptions(options);
    this.tracingOpts = this.options.tracing !== false ? this.options.tracing : DEFAULT_TRACING;
  }

  private get tracingEnabled(): boolean {
    return this.options.tracing !== false;
  }

  private get requestLogsEnabled(): boolean {
    return this.options.requestLogs !== false;
  }

  /** Whether tracing is on and its `kind` option isn't off. */
  private traces(kind: keyof TracingOptions): boolean {
    return this.tracingEnabled && this.tracingOpts[kind] !== false;
  }

  /** Wraps each other hook the request runs: names it on the request's log, and gives it a span with `hookSpans`. */
  private readonly observeHook: HookObserver = async ({ flowName, stage, target, flowContext }, run) => {
    if (target === this) return run();
    if (this.requestLogsEnabled) currentRequestLog(flowContext as never)?.addHook(`${flowName}:${stage}`);
    if (!this.traces('hookSpans')) return run();
    const owner = (target as { constructor?: { name?: string } } | undefined)?.constructor?.name;
    return runInHookSpan(flowContext, { flowName, stage, owner }, run);
  };

  /** Watches the hooks of the request `ctx` serves, from the first flow of it that this plugin sees. */
  private watchHooks(ctx: unknown): void {
    if (this.requestLogsEnabled || this.traces('hookSpans'))
      installHookObserver(ctx as FlowContextLike, this.observeHook);
  }

  /** Names the entry a request serves on its request log, and records the entry flow's failure. */
  private annotateRequestLog(ctx: unknown, set: (log: RequestLogCollector, input: Record<string, unknown>) => void) {
    if (!this.requestLogsEnabled) return;
    const flowCtx = ctx as { state?: { input?: Record<string, unknown> } };
    const log = currentRequestLog(ctx as never);
    if (log && flowCtx.state?.input) set(log, flowCtx.state.input);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // HTTP Request Flow — scope:http-request
  // Every stage: traceRequest → acquireQuota → acquireSemaphore →
  //   checkAuthorization → router → handle* → audit → metrics → finalize
  // ═══════════════════════════════════════════════════════════════════════════

  @HttpHook.Will('traceRequest', { priority: -1000 })
  _httpWillTrace(ctx: unknown): void {
    if (this.tracingEnabled) onHttpWillTrace(this.tracingOpts, ctx);
    if (this.options.requestLogs !== false) startRequestLog(ctx as never, this.options.requestLogs);
    this.watchHooks(ctx);
  }

  @HttpHook.Will('acquireQuota', { priority: -1000 })
  _httpWillQuota(ctx: unknown): void {
    if (this.tracingEnabled) onHttpWillAcquireQuota(ctx);
  }

  @HttpHook.Did('acquireSemaphore', { priority: 1000 })
  _httpDidSemaphore(ctx: unknown): void {
    if (this.tracingEnabled) onHttpDidAcquireQuota(ctx);
  }

  @HttpHook.Will('checkAuthorization', { priority: -1000 })
  _httpWillAuth(ctx: unknown): void {
    if (!this.tracingEnabled) return;
    onHttpWillCheckAuth(ctx);
    onHttpWillAuthenticate(this.tracingOpts, ctx);
  }

  @HttpHook.Did('checkAuthorization', { priority: 1000 })
  _httpDidAuth(ctx: unknown): void {
    if (this.tracingEnabled) onHttpDidCheckAuth(ctx);
    if (this.requestLogsEnabled) recordRequestLogAuth(ctx as never);
  }

  @HttpHook.Finally('checkAuthorization', { priority: 1000 })
  _httpFinallyAuth(ctx: unknown): void {
    if (this.tracingEnabled) onHttpDidAuthenticate(ctx);
  }

  @HttpHook.Will('router', { priority: -1000 })
  _httpWillRoute(ctx: unknown): void {
    if (this.tracingEnabled) onHttpWillRoute(ctx);
  }

  @HttpHook.Did('router', { priority: 1000 })
  _httpDidRoute(ctx: unknown): void {
    if (this.tracingEnabled) onHttpDidRoute(ctx);
  }

  @HttpHook.Finally('finalize', { priority: 1000 })
  _httpFinallyFinalize(ctx: unknown): void {
    if (this.tracingEnabled) onHttpDidFinalize(ctx);
    // Delivered off the response path: a slow onRequestComplete must not hold the response
    if (this.requestLogsEnabled) void completeRequestLog(ctx as never);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Tool Call Flow — tools:call-tool
  // Every stage: parseInput → findTool → checkToolAuthorization →
  //   createToolCallContext → acquireQuota → acquireSemaphore →
  //   validateInput → execute → validateOutput → applyUI → finalize
  // ═══════════════════════════════════════════════════════════════════════════

  @ToolHook.Will('parseInput', { priority: -1000 })
  _toolWillParse(ctx: unknown): void {
    this.watchHooks(ctx);
    if (this.tracingEnabled) onToolWillParse(this.tracingOpts, ctx);
  }

  @ToolHook.Will('findTool', { priority: -1000 })
  _toolWillFind(ctx: unknown): void {
    if (this.tracingEnabled) onToolWillFindTool(ctx);
    this.annotateRequestLog(ctx, (log, input) => {
      log.setToolName(String(input['name']));
      log.setInput(input['arguments']);
    });
  }

  @ToolHook.Will('checkToolAuthorization', { priority: -1000 })
  _toolWillCheckAuth(ctx: unknown): void {
    if (this.tracingEnabled) onToolCheckAuth(ctx);
  }

  @ToolHook.Will('checkEntryAuthorities', { priority: -1000 })
  _toolWillCheckAuthorities(ctx: unknown): void {
    if (this.tracingEnabled) onEntryWillCheckAuthorities(ctx);
  }

  @ToolHook.Did('checkEntryAuthorities', { priority: 1000 })
  _toolDidCheckAuthorities(ctx: unknown): void {
    if (this.tracingEnabled) onEntryDidCheckAuthorities(ctx);
  }

  @ToolHook.Will('createToolCallContext', { priority: -1000 })
  _toolWillCreateCtx(ctx: unknown): void {
    if (this.tracingEnabled) onToolWillCreateContext(ctx);
  }

  @ToolHook.Will('validateInput', { priority: -1000 })
  _toolWillValidate(ctx: unknown): void {
    if (this.tracingEnabled) onToolWillValidateInput(ctx);
  }

  @ToolHook.Will('execute', { priority: -1000 })
  _toolWillExecute(ctx: unknown): void {
    if (this.tracingEnabled) onToolWillExecute(this.tracingOpts, ctx);
  }

  @ToolHook.Did('execute', { priority: 1000 })
  _toolDidExecute(ctx: unknown): void {
    if (this.tracingEnabled) onToolDidExecute(this.tracingOpts, ctx);
  }

  @ToolHook.Will('validateOutput', { priority: -1000 })
  _toolWillValidateOut(ctx: unknown): void {
    if (this.tracingEnabled) onToolWillValidateOutput(ctx);
  }

  @ToolHook.Will('applyUI', { priority: -1000 })
  _toolWillApplyUI(ctx: unknown): void {
    if (this.tracingEnabled) onToolWillApplyUI(ctx);
  }

  @ToolHook.Finally('finalize', { priority: 1000 })
  _toolFinallyFinalize(ctx: unknown): void {
    if (this.tracingEnabled) onToolDidFinalize(ctx);
    if (!this.requestLogsEnabled) return;
    recordRequestLogFailure(ctx as never);
    recordRequestLogOutput(ctx as never);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Resource Read Flow — resources:read-resource
  // ═══════════════════════════════════════════════════════════════════════════

  @ResourceHook.Will('parseInput', { priority: -1000 })
  _resourceWillParse(ctx: unknown): void {
    this.watchHooks(ctx);
    if (this.tracingEnabled) onResourceWillParse(this.tracingOpts, ctx);
  }

  @ResourceHook.Will('findResource', { priority: -1000 })
  _resourceWillFind(ctx: unknown): void {
    if (this.tracingEnabled) onResourceWillFind(ctx);
    this.annotateRequestLog(ctx, (log, input) => log.setResourceUri(String(input['uri'])));
  }

  @ResourceHook.Will('checkEntryAuthorities', { priority: -1000 })
  _resourceWillCheckAuthorities(ctx: unknown): void {
    if (this.tracingEnabled) onEntryWillCheckAuthorities(ctx);
  }

  @ResourceHook.Did('checkEntryAuthorities', { priority: 1000 })
  _resourceDidCheckAuthorities(ctx: unknown): void {
    if (this.tracingEnabled) onEntryDidCheckAuthorities(ctx);
  }

  @ResourceHook.Will('execute', { priority: -1000 })
  _resourceWillExecute(ctx: unknown): void {
    if (this.tracingEnabled) onResourceWillExecute(this.tracingOpts, ctx);
  }

  @ResourceHook.Did('execute', { priority: 1000 })
  _resourceDidExecute(ctx: unknown): void {
    if (this.tracingEnabled) onResourceDidExecute(ctx);
  }

  @ResourceHook.Finally('finalize', { priority: 1000 })
  _resourceFinallyFinalize(ctx: unknown): void {
    if (this.tracingEnabled) onResourceDidFinalize(ctx);
    if (!this.requestLogsEnabled) return;
    recordRequestLogFailure(ctx as never);
    recordRequestLogOutput(ctx as never);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Prompt Flow — prompts:get-prompt
  // ═══════════════════════════════════════════════════════════════════════════

  @PromptHook.Will('parseInput', { priority: -1000 })
  _promptWillParse(ctx: unknown): void {
    this.watchHooks(ctx);
    if (this.tracingEnabled) onPromptWillParse(this.tracingOpts, ctx);
  }

  @PromptHook.Will('findPrompt', { priority: -1000 })
  _promptWillFind(ctx: unknown): void {
    if (this.tracingEnabled) onPromptWillFind(ctx);
    this.annotateRequestLog(ctx, (log, input) => {
      log.setPromptName(String(input['name']));
      log.setInput(input['arguments']);
    });
  }

  @PromptHook.Will('checkEntryAuthorities', { priority: -1000 })
  _promptWillCheckAuthorities(ctx: unknown): void {
    if (this.tracingEnabled) onEntryWillCheckAuthorities(ctx);
  }

  @PromptHook.Did('checkEntryAuthorities', { priority: 1000 })
  _promptDidCheckAuthorities(ctx: unknown): void {
    if (this.tracingEnabled) onEntryDidCheckAuthorities(ctx);
  }

  @PromptHook.Will('execute', { priority: -1000 })
  _promptWillExecute(ctx: unknown): void {
    if (this.tracingEnabled) onPromptWillExecute(this.tracingOpts, ctx);
  }

  @PromptHook.Did('execute', { priority: 1000 })
  _promptDidExecute(ctx: unknown): void {
    if (this.tracingEnabled) onPromptDidExecute(ctx);
  }

  @PromptHook.Finally('finalize', { priority: 1000 })
  _promptFinallyFinalize(ctx: unknown): void {
    if (this.tracingEnabled) onPromptDidFinalize(ctx);
    if (!this.requestLogsEnabled) return;
    recordRequestLogFailure(ctx as never);
    recordRequestLogOutput(ctx as never);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Agent Call Flow — agents:call-agent
  // ═══════════════════════════════════════════════════════════════════════════

  @AgentCallHook.Will('parseInput', { priority: -1000 })
  _agentWillParse(ctx: unknown): void {
    this.watchHooks(ctx);
    if (this.tracingEnabled) onAgentWillParse(this.tracingOpts, ctx);
  }

  @AgentCallHook.Will('findAgent', { priority: -1000 })
  _agentWillFind(ctx: unknown): void {
    if (this.tracingEnabled) onAgentWillFind(ctx);
  }

  @AgentCallHook.Will('checkEntryAuthorities', { priority: -1000 })
  _agentWillCheckAuthorities(ctx: unknown): void {
    if (this.tracingEnabled) onEntryWillCheckAuthorities(ctx);
  }

  @AgentCallHook.Did('checkEntryAuthorities', { priority: 1000 })
  _agentDidCheckAuthorities(ctx: unknown): void {
    if (this.tracingEnabled) onEntryDidCheckAuthorities(ctx);
  }

  @AgentCallHook.Will('execute', { priority: -1000 })
  _agentWillExecute(ctx: unknown): void {
    if (this.tracingEnabled) onAgentWillExecute(this.tracingOpts, ctx);
  }

  @AgentCallHook.Did('execute', { priority: 1000 })
  _agentDidExecute(ctx: unknown): void {
    if (this.tracingEnabled) onAgentDidExecute(ctx);
  }

  @AgentCallHook.Finally('finalize', { priority: 1000 })
  _agentFinallyFinalize(ctx: unknown): void {
    if (this.tracingEnabled) onAgentDidFinalize(ctx);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // List Operations — tools:list-tools, resources:list-resources, etc.
  // These flows, like the OAuth, skills-HTTP and well-known ones below, have no finalize stage: their
  // Finally('finalize') hooks run when the flow ends, so a failed run ends its span too.
  // ═══════════════════════════════════════════════════════════════════════════

  @ListToolsHook.Will('parseInput', { priority: -1000 })
  _listToolsWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('tools/list', this.tracingOpts, ctx);
  }

  @ListToolsHook.Did('findTools', { priority: 1000 })
  _listToolsDidFind(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowStage('findTools', ctx);
  }

  @ListToolsHook.Did('filterByAuthorities', { priority: 1000 })
  _listToolsDidFilter(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowStage('filterByAuthorities', ctx);
  }

  @ListToolsEndHook.Finally('finalize', { priority: 1000 })
  _listToolsDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  @ListResourcesHook.Will('parseInput', { priority: -1000 })
  _listResourcesWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('resources/list', this.tracingOpts, ctx);
  }

  @ListResourcesHook.Did('filterByAuthorities', { priority: 1000 })
  _listResourcesDidFilter(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowStage('filterByAuthorities', ctx);
  }

  @ListResourcesEndHook.Finally('finalize', { priority: 1000 })
  _listResourcesDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  @ListResourceTemplatesHook.Will('parseInput', { priority: -1000 })
  _listTemplatesWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('resources/listTemplates', this.tracingOpts, ctx);
  }

  @ListResourceTemplatesHook.Did('filterByAuthorities', { priority: 1000 })
  _listTemplatesDidFilter(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowStage('filterByAuthorities', ctx);
  }

  @ListResourceTemplatesEndHook.Finally('finalize', { priority: 1000 })
  _listTemplatesDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  @ListPromptsHook.Will('parseInput', { priority: -1000 })
  _listPromptsWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('prompts/list', this.tracingOpts, ctx);
  }

  @ListPromptsHook.Did('filterByAuthorities', { priority: 1000 })
  _listPromptsDidFilter(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowStage('filterByAuthorities', ctx);
  }

  @ListPromptsHook.Finally('finalize', { priority: 1000 })
  _listPromptsDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  /** Start the events/list span. */
  @ListEventsHook.Will('parseInput', { priority: -1000 })
  _listEventsWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('events/list', this.tracingOpts, ctx);
  }

  /** Record the filterByAuthorities stage on the events/list span. */
  @ListEventsHook.Did('filterByAuthorities', { priority: 1000 })
  _listEventsDidFilter(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowStage('filterByAuthorities', ctx);
  }

  /** End the events/list span, however the listing ended. */
  @ListEventsHook.Finally('finalize', { priority: 1000 })
  _listEventsDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  /** Start the events/subscribe span. */
  @EventSubscribeHook.Will('parseInput', { priority: -1000 })
  _eventSubscribeWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('events/subscribe', this.tracingOpts, ctx);
  }

  /** Record the verifyCallback stage on the events/subscribe span. */
  @EventSubscribeHook.Did('verifyCallback', { priority: 1000 })
  _eventSubscribeDidVerify(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowStage('verifyCallback', ctx);
  }

  /** End the events/subscribe span, however the subscribe ended. */
  @EventSubscribeHook.Finally('finalize', { priority: 1000 })
  _eventSubscribeDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  /** Start the events/unsubscribe span. */
  @EventUnsubscribeHook.Will('parseInput', { priority: -1000 })
  _eventUnsubscribeWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('events/unsubscribe', this.tracingOpts, ctx);
  }

  /** End the events/unsubscribe span, however the unsubscribe ended. */
  @EventUnsubscribeHook.Finally('finalize', { priority: 1000 })
  _eventUnsubscribeDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  /** Start the events/publish span. */
  @EventPublishHook.Will('validate', { priority: -1000 })
  _eventPublishWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('events/publish', this.tracingOpts, ctx);
  }

  /** Record the match stage on the events/publish span. */
  @EventPublishHook.Did('match', { priority: 1000 })
  _eventPublishDidMatch(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowStage('match', ctx);
  }

  /** End the events/publish span, however the publish ended. */
  @EventPublishEndHook.Finally('finalize', { priority: 1000 })
  _eventPublishDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  /** Starts the span of a request to the HTTP publish endpoint. */
  @EventPublishHttpHook.Will('checkIpFilter', { priority: -1000 })
  _eventPublishHttpWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('events/publish-http', this.tracingOpts, ctx);
  }

  /** Marks on the span that the endpoint knows its caller. */
  @EventPublishHttpHook.Did('authenticate', { priority: 1000 })
  _eventPublishHttpDidAuthenticate(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowStage('authenticate', ctx);
  }

  /** Ends the span, however the request ended. */
  @EventPublishHttpHook.Finally('finalize', { priority: 1000 })
  _eventPublishHttpDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  /** Start the events/deliver span. */
  @EventDeliverHook.Will('loadSubscription', { priority: -1000 })
  _eventDeliverWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('events/deliver', this.tracingOpts, ctx);
  }

  /** Record the send stage on the events/deliver span. */
  @EventDeliverHook.Did('send', { priority: 1000 })
  _eventDeliverDidSend(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowStage('send', ctx);
  }

  /** End the events/deliver span, however the delivery ended. */
  @EventDeliverEndHook.Finally('finalize', { priority: 1000 })
  _eventDeliverDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  /** Start the events/poll span. */
  @EventPollHook.Will('parseInput', { priority: -1000 })
  _eventPollWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('events/poll', this.tracingOpts, ctx);
  }

  /** Record the readEvents stage on the events/poll span. */
  @EventPollHook.Did('readEvents', { priority: 1000 })
  _eventPollDidRead(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowStage('readEvents', ctx);
  }

  /** End the events/poll span, however the poll ended. */
  @EventPollHook.Finally('finalize', { priority: 1000 })
  _eventPollDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  /** Start the events/stream span. */
  @EventStreamHook.Will('parseInput', { priority: -1000 })
  _eventStreamWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('events/stream', this.tracingOpts, ctx);
  }

  /** Record the openStream stage on the events/stream span. */
  @EventStreamHook.Did('openStream', { priority: 1000 })
  _eventStreamDidOpen(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowStage('openStream', ctx);
  }

  /** End the events/stream span, however the stream ended. */
  @EventStreamHook.Finally('finalize', { priority: 1000 })
  _eventStreamDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Skills — skills:search, skills:load
  // ═══════════════════════════════════════════════════════════════════════════

  @SkillSearchHook.Will('parseInput', { priority: -1000 })
  _skillSearchWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('skills/search', this.tracingOpts, ctx);
  }

  @SkillSearchHook.Finally('finalize', { priority: 1000 })
  _skillSearchDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  @SkillLoadHook.Will('parseInput', { priority: -1000 })
  _skillLoadWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('skills/load', this.tracingOpts, ctx);
  }

  @SkillLoadHook.Will('loadSkills', { priority: -1000 })
  _skillLoadStage(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowStage('loadSkills', ctx);
  }

  @SkillLoadHook.Finally('finalize', { priority: 1000 })
  _skillLoadDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Completion — completion:complete
  // ═══════════════════════════════════════════════════════════════════════════

  @CompletionHook.Will('parseInput', { priority: -1000 })
  _completionWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('completion/complete', this.tracingOpts, ctx);
  }

  @CompletionHook.Finally('finalize', { priority: 1000 })
  _completionDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Transport: Legacy SSE — handle:legacy-sse
  // ═══════════════════════════════════════════════════════════════════════════

  @LegacySseHook.Will('parseInput', { priority: -1000 })
  _sseWillParse(ctx: unknown): void {
    if (this.tracingEnabled) onTransportWillStart('legacy-sse', this.tracingOpts, ctx);
  }

  @LegacySseHook.Did('router', { priority: 1000 })
  _sseDidRoute(ctx: unknown): void {
    if (this.tracingEnabled) onTransportDidRoute(ctx);
  }

  @LegacySseHook.Did('onInitialize', { priority: 1000 })
  _sseDidInit(ctx: unknown): void {
    if (this.tracingEnabled) onTransportStage('onInitialize', ctx);
  }

  @LegacySseHook.Did('onMessage', { priority: 1000 })
  _sseDidMsg(ctx: unknown): void {
    if (this.tracingEnabled) onTransportStage('onMessage', ctx);
  }

  @LegacySseHook.Did('onElicitResult', { priority: 1000 })
  _sseDidElicit(ctx: unknown): void {
    if (this.tracingEnabled) onTransportStage('onElicitResult', ctx);
  }

  @LegacySseHook.Finally('cleanup', { priority: 1000 })
  _sseFinallyCleanup(ctx: unknown): void {
    if (this.tracingEnabled) onTransportDidFinalize(ctx);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Transport: Streamable HTTP — handle:streamable-http
  // ═══════════════════════════════════════════════════════════════════════════

  @StreamableHttpHook.Will('parseInput', { priority: -1000 })
  _shttpWillParse(ctx: unknown): void {
    if (this.tracingEnabled) onTransportWillStart('streamable-http', this.tracingOpts, ctx);
  }

  @StreamableHttpHook.Did('router', { priority: 1000 })
  _shttpDidRoute(ctx: unknown): void {
    if (this.tracingEnabled) onTransportDidRoute(ctx);
  }

  @StreamableHttpHook.Did('onInitialize', { priority: 1000 })
  _shttpDidInit(ctx: unknown): void {
    if (this.tracingEnabled) onTransportStage('onInitialize', ctx);
  }

  @StreamableHttpHook.Did('onMessage', { priority: 1000 })
  _shttpDidMsg(ctx: unknown): void {
    if (this.tracingEnabled) onTransportStage('onMessage', ctx);
  }

  @StreamableHttpHook.Did('onElicitResult', { priority: 1000 })
  _shttpDidElicit(ctx: unknown): void {
    if (this.tracingEnabled) onTransportStage('onElicitResult', ctx);
  }

  @StreamableHttpHook.Did('onSseListener', { priority: 1000 })
  _shttpDidSse(ctx: unknown): void {
    if (this.tracingEnabled) onTransportStage('onSseListener', ctx);
  }

  @StreamableHttpHook.Did('onExtApps', { priority: 1000 })
  _shttpDidExtApps(ctx: unknown): void {
    if (this.tracingEnabled) onTransportStage('onExtApps', ctx);
  }

  @StreamableHttpHook.Finally('cleanup', { priority: 1000 })
  _shttpFinallyCleanup(ctx: unknown): void {
    if (this.tracingEnabled) onTransportDidFinalize(ctx);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Transport: Stateless HTTP — handle:stateless-http
  // ═══════════════════════════════════════════════════════════════════════════

  @StatelessHttpHook.Will('parseInput', { priority: -1000 })
  _slhttpWillParse(ctx: unknown): void {
    if (this.tracingEnabled) onTransportWillStart('stateless-http', this.tracingOpts, ctx);
  }

  @StatelessHttpHook.Did('handleRequest', { priority: 1000 })
  _slhttpDidHandle(ctx: unknown): void {
    if (this.tracingEnabled) onTransportStage('handleRequest', ctx);
  }

  @StatelessHttpHook.Finally('cleanup', { priority: 1000 })
  _slhttpFinallyCleanup(ctx: unknown): void {
    if (this.tracingEnabled) onTransportDidFinalize(ctx);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // OAuth Flows
  // ═══════════════════════════════════════════════════════════════════════════

  @OAuthTokenHook.Will('parseInput', { priority: -1000 })
  _oauthTokenWill(ctx: unknown): void {
    if (this.traces('oauthSpans')) onGenericFlowWillStart('oauth/token', this.tracingOpts, ctx);
  }

  @OAuthTokenHook.Finally('finalize', { priority: 1000 })
  _oauthTokenDone(ctx: unknown): void {
    if (this.traces('oauthSpans')) onGenericFlowDidFinalize(ctx);
  }

  @OAuthAuthorizeHook.Will('parseInput', { priority: -1000 })
  _oauthAuthzWill(ctx: unknown): void {
    if (this.traces('oauthSpans')) onGenericFlowWillStart('oauth/authorize', this.tracingOpts, ctx);
  }

  @OAuthAuthorizeHook.Finally('finalize', { priority: 1000 })
  _oauthAuthzDone(ctx: unknown): void {
    if (this.traces('oauthSpans')) onGenericFlowDidFinalize(ctx);
  }

  @OAuthCallbackHook.Will('parseInput', { priority: -1000 })
  _oauthCallbackWill(ctx: unknown): void {
    if (this.traces('oauthSpans')) onGenericFlowWillStart('oauth/callback', this.tracingOpts, ctx);
  }

  @OAuthCallbackHook.Finally('finalize', { priority: 1000 })
  _oauthCallbackDone(ctx: unknown): void {
    if (this.traces('oauthSpans')) onGenericFlowDidFinalize(ctx);
  }

  @OAuthProviderCallbackHook.Will('parseInput', { priority: -1000 })
  _oauthProviderWill(ctx: unknown): void {
    if (this.traces('oauthSpans')) onGenericFlowWillStart('oauth/provider-callback', this.tracingOpts, ctx);
  }

  @OAuthProviderCallbackHook.Finally('finalize', { priority: 1000 })
  _oauthProviderDone(ctx: unknown): void {
    if (this.traces('oauthSpans')) onGenericFlowDidFinalize(ctx);
  }

  @OAuthRegisterHook.Will('parseInput', { priority: -1000 })
  _oauthRegisterWill(ctx: unknown): void {
    if (this.traces('oauthSpans')) onGenericFlowWillStart('oauth/register', this.tracingOpts, ctx);
  }

  @OAuthRegisterHook.Finally('finalize', { priority: 1000 })
  _oauthRegisterDone(ctx: unknown): void {
    if (this.traces('oauthSpans')) onGenericFlowDidFinalize(ctx);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Elicitation Flows
  // ═══════════════════════════════════════════════════════════════════════════

  @ElicitRequestHook.Will('parseInput', { priority: -1000 })
  _elicitReqWill(ctx: unknown): void {
    if (this.traces('elicitationSpans')) onGenericFlowWillStart('elicitation/request', this.tracingOpts, ctx);
  }

  @ElicitRequestHook.Finally('finalize', { priority: 1000 })
  _elicitReqDone(ctx: unknown): void {
    if (this.traces('elicitationSpans')) onGenericFlowDidFinalize(ctx);
  }

  @ElicitResultHook.Will('parseInput', { priority: -1000 })
  _elicitResWill(ctx: unknown): void {
    if (this.traces('elicitationSpans')) onGenericFlowWillStart('elicitation/result', this.tracingOpts, ctx);
  }

  @ElicitResultHook.Finally('finalize', { priority: 1000 })
  _elicitResDone(ctx: unknown): void {
    if (this.traces('elicitationSpans')) onGenericFlowDidFinalize(ctx);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Resource Subscriptions
  // ═══════════════════════════════════════════════════════════════════════════

  @SubscribeResourceHook.Will('parseInput', { priority: -1000 })
  _subscribeWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('resources/subscribe', this.tracingOpts, ctx);
  }

  @SubscribeResourceHook.Finally('finalize', { priority: 1000 })
  _subscribeDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  @UnsubscribeResourceHook.Will('parseInput', { priority: -1000 })
  _unsubscribeWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('resources/unsubscribe', this.tracingOpts, ctx);
  }

  @UnsubscribeResourceHook.Finally('finalize', { priority: 1000 })
  _unsubscribeDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Skills HTTP — llm.txt, llm-full.txt, API
  // ═══════════════════════════════════════════════════════════════════════════

  @SkillsHttpLlmTxtHook.Will('checkEnabled', { priority: -1000 })
  _skillsLlmTxtWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('skills-http/llm-txt', this.tracingOpts, ctx);
  }

  @SkillsHttpLlmTxtHook.Finally('finalize', { priority: 1000 })
  _skillsLlmTxtDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  @SkillsHttpLlmFullTxtHook.Will('checkEnabled', { priority: -1000 })
  _skillsLlmFullTxtWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('skills-http/llm-full-txt', this.tracingOpts, ctx);
  }

  @SkillsHttpLlmFullTxtHook.Finally('finalize', { priority: 1000 })
  _skillsLlmFullTxtDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  @SkillsHttpApiHook.Will('checkEnabled', { priority: -1000 })
  _skillsApiWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('skills-http/api', this.tracingOpts, ctx);
  }

  @SkillsHttpApiHook.Finally('finalize', { priority: 1000 })
  _skillsApiDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Well-Known Endpoints — JWKS, OAuth Server, PRM
  // ═══════════════════════════════════════════════════════════════════════════

  @WellKnownJwksHook.Will('parseInput', { priority: -1000 })
  _jwksWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('well-known/jwks', this.tracingOpts, ctx);
  }

  @WellKnownJwksHook.Finally('finalize', { priority: 1000 })
  _jwksDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  @WellKnownOAuthServerHook.Will('parseInput', { priority: -1000 })
  _oauthServerWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('well-known/oauth-server', this.tracingOpts, ctx);
  }

  @WellKnownOAuthServerHook.Finally('finalize', { priority: 1000 })
  _oauthServerDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  @WellKnownPrmHook.Will('parseInput', { priority: -1000 })
  _prmWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('well-known/prm', this.tracingOpts, ctx);
  }

  @WellKnownPrmHook.Finally('finalize', { priority: 1000 })
  _prmDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Logging — set-level
  // ═══════════════════════════════════════════════════════════════════════════

  @LoggingSetLevelHook.Will('parseInput', { priority: -1000 })
  _setLevelWill(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowWillStart('logging/set-level', this.tracingOpts, ctx);
  }

  @LoggingSetLevelHook.Finally('finalize', { priority: 1000 })
  _setLevelDone(ctx: unknown): void {
    if (this.tracingEnabled) onGenericFlowDidFinalize(ctx);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Fetch Instrumentation (wraps ctx.fetch with OTel client spans)
  // ═══════════════════════════════════════════════════════════════════════════

  @ToolHook.Did('createToolCallContext', { priority: 999 })
  _toolDidCreateCtxFetch(ctx: unknown): void {
    if (this.tracingEnabled) wrapContextFetch(this.tracingOpts, ctx);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Agent Metadata Enrichment (iterations, duration on span)
  // ═══════════════════════════════════════════════════════════════════════════

  @AgentCallHook.Did('execute', { priority: 999 })
  _agentDidExecuteMeta(ctx: unknown): void {
    if (this.tracingEnabled) onAgentDidExecuteEnrich(ctx);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Startup Report (public method)
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Emit the `frontmcp.startup` span (`tracing.startupReport`). The scope calls it once it is ready.
   */
  reportStartupTelemetry(data: StartupTelemetryData): void {
    if (this.traces('startupReport')) reportStartup(data);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Dynamic Providers
  // ═══════════════════════════════════════════════════════════════════════════

  static override dynamicProviders = (input: ObservabilityPluginOptionsInput): ProviderType[] => {
    const options = resolveOptions(input);
    const providers: ProviderType[] = [];

    if (options.tracing !== false) {
      providers.push({
        name: 'observability:tracer',
        provide: OTEL_TRACER,
        useValue: trace.getTracer('@frontmcp/observability'),
      });
      providers.push({
        name: 'observability:config',
        provide: OTEL_CONFIG,
        useValue: options.tracing,
      });

      // TelemetryAccessor — CONTEXT-scoped, provides `this.telemetry` to tools.
      // Receives the full FrontMcpContext so it can read the active span
      // via ctx.get(ACTIVE_SPAN_KEY) for addEvent/setAttributes.
      providers.push({
        name: 'observability:telemetry-accessor',
        provide: TELEMETRY_ACCESSOR,
        scope: ProviderScope.CONTEXT,
        inject: () => [FRONTMCP_CONTEXT] as const,
        useFactory: (ctx: any) => new TelemetryAccessor(ctx),
      });

      // TelemetryFactory — GLOBAL/scope-resolvable. Lets scope-lifetime
      // singletons (BundleStore, security guards) create counters and spans
      // before any request arrives. Process-global counters and tracers; no
      // active context required.
      providers.push({
        name: 'observability:telemetry-factory',
        provide: TELEMETRY_FACTORY,
        useValue: new TelemetryFactory(),
      });
    }

    if (options.logging !== false) {
      const loggingOpts = options.logging as ObservabilityLoggingOptions;
      const sinks = createSinks(loggingOpts.sinks);
      const transport = new StructuredLogTransport(
        sinks,
        {
          redactFields: loggingOpts.redactFields,
          includeStacks: loggingOpts.includeStacks,
          staticFields: loggingOpts.staticFields,
        },
        undefined,
      );
      providers.push({
        name: 'observability:structured-log-transport',
        provide: StructuredLogTransport,
        useValue: transport,
      });
    }

    if (options.requestLogs !== false) {
      const requestLogOpts = options.requestLogs as RequestLogCollectorOptions;
      providers.push({
        name: 'observability:request-log-collector',
        provide: REQUEST_LOG_COLLECTOR,
        scope: ProviderScope.CONTEXT,
        inject: () => [FRONTMCP_CONTEXT] as const,
        useFactory: (ctx: {
          requestId: string;
          traceContext: { traceId: string };
          scopeId: string;
          sessionId: string;
        }) => {
          return new RequestLogCollector(
            {
              requestId: ctx.requestId,
              traceId: ctx.traceContext.traceId,
              sessionIdHash: sessionTracingId(ctx.sessionId).slice(0, 12),
              scopeId: ctx.scopeId,
            },
            requestLogOpts,
          );
        },
      });
    }

    if (options.stalls !== false || options.devEvents !== false) {
      const { stalls, devEvents } = options;
      providers.push({
        name: 'observability:call-monitor',
        provide: CallMonitor,
        inject: () => [FRONTMCP_LOGGER] as const,
        useFactory: (logger: FrontMcpLogger) => new CallMonitor(stalls, devEvents, logger.child('CallMonitor')),
      });
    }

    return providers;
  };
}

function resolveOptions(input: ObservabilityPluginOptionsInput): ObservabilityPluginOptions {
  return {
    tracing: resolveTracingOptions(input.tracing),
    logging: resolveLoggingOptions(input.logging),
    requestLogs: resolveRequestLogOptions(input.requestLogs),
    stalls: resolveStallOptions(input.stalls),
    devEvents: resolveDevEventsOptions(input.devEvents),
  };
}

function resolveTracingOptions(input?: boolean | TracingOptions): TracingOptions | false {
  if (input === false) return false;
  if (input === true || input === undefined) return DEFAULT_TRACING;
  return { ...DEFAULT_TRACING, ...input };
}

function resolveLoggingOptions(input?: boolean | ObservabilityLoggingOptions): ObservabilityLoggingOptions | false {
  if (input === false || input === undefined) return false;
  if (input === true) return {};
  return input;
}

function resolveRequestLogOptions(input?: boolean | RequestLogCollectorOptions): RequestLogCollectorOptions | false {
  if (input === false || input === undefined) return false;
  if (input === true) return {};
  return input;
}
