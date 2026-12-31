// file: plugins/plugin-codecall/src/codecall.plugin.ts

import CachePlugin from '@frontmcp/plugin-cache';
import { ResultHandleStore } from '@frontmcp/plugin-result-handles';
import {
  DynamicPlugin,
  FrontMcpLogger,
  FrontMcpToolTokens,
  isEntryGatedBy,
  ListToolsHook,
  Plugin,
  ProviderScope,
  resolveToolVisibility,
  ScopeEntry,
  serverKeyPart,
  storeProvider,
  ToolHook,
  ToolNotFoundError,
  type FlowCtxOf,
  type HookGatedEntry,
  type PluginStoreInBrowser,
  type ProviderType,
  type ToolEntry,
  type ToolType,
} from '@frontmcp/sdk';
import { createStorage, MemoryStorageAdapter, type NamespacedStorage, type StorageConfig } from '@frontmcp/utils';

import { CodeCallBudgetStore, CodeCallBudgetStoreToken } from './budgets/budget-store';
import {
  codeCallPluginOptionsSchema,
  DEFAULT_RUNS_MEMORY_MAX_ENTRIES,
  type CodeCallBudgetsOptions,
  type CodeCallKeepOptions,
  type CodeCallMode,
  type CodeCallPluginOptions,
  type CodeCallPluginOptionsInput,
  type CodeCallReviewOptions,
  type CodeCallRunsOptions,
  type CodeCallToolMetadata,
} from './codecall.types';
import { KeptValueStore } from './kept-values/kept-value.store';
import { KeptValueStoreToken } from './kept-values/kept-value.types';
import CodeCallConfig from './providers/code-call.config';
import { CodeCallApprovalLedger, CodeCallApprovalLedgerToken } from './review/approval-ledger';
import CodeCallReviewService from './review/review.service';
import { markCallStage } from './runs/call-stage';
import { CodeCallRunStore } from './runs/run-record.store';
import { CodeCallRunStoreToken } from './runs/run-record.types';
import { storeSecretFromEnv } from './runs/stored-keys';
import { assertDispatchedFor, codeCallAppIdOf, isInProcessDispatch } from './security';
import { ToolSearchService } from './services';
import { AuditLoggerService, type AuditEvent } from './services/audit-logger.service';
import EnclaveService from './services/enclave.service';
import {
  CancelTool,
  DescribeTool,
  ExecuteTool,
  InvokeTool,
  ResumeTool,
  SearchKnowledgeTool,
  SearchSkillsTool,
  SearchTool,
  StatusTool,
} from './tools';
import { buildExecuteToolDescription } from './tools/execute.schema';
import { buildSearchToolDescription } from './tools/search.schema';

const CODECALL_META_TOOLS: readonly (abstract new (...args: never[]) => unknown)[] = [
  SearchTool,
  SearchSkillsTool,
  SearchKnowledgeTool,
  DescribeTool,
  ExecuteTool,
  InvokeTool,
  ResumeTool,
  StatusTool,
  CancelTool,
];

/** The meta-tools that search skills, which a server without skills neither lists nor answers. */
const SKILL_META_TOOLS: typeof CODECALL_META_TOOLS = [SearchSkillsTool, SearchKnowledgeTool];

/**
 * What a CodeCall audit event contributes to a log line.
 *
 * `type` is the message and the logger stamps its own time, so neither is repeated here. Nothing
 * is added to what the service built: it already reduces a script to a hash and a length and
 * accepts no tool arguments or results, and that is the whole reason these lines are safe to emit
 * at info by default.
 */
function auditLogFields(event: AuditEvent): Record<string, unknown> {
  const { executionId, durationMs, data } = event;
  return durationMs === undefined ? { executionId, ...data } : { executionId, durationMs, ...data };
}

/** The namespace of a store: the one its options set, else `name` with the part that names the server. */
function namespaceOf(chosen: string | undefined, name: string, scope: ScopeEntry): string {
  return chosen ?? `${name}:${serverKeyPart(scope.metadata.info.name)}`;
}

/**
 * Opens a store's storage: in memory, `memory.maxEntries` bounds what the store keeps rather than the adapter, so no
 * caller's entry is ever dropped to make room for another's.
 */
async function openStore(
  storage: StorageConfig,
  namespace: string,
  what: string,
  logger: FrontMcpLogger,
): Promise<{ records: NamespacedStorage; maxEntries: number }> {
  const { maxEntries = DEFAULT_RUNS_MEMORY_MAX_ENTRIES, ...memory } = storage.memory ?? {};
  const records = (await createStorage({ ...storage, memory })).namespace(namespace);
  warnWithoutSecret(records, what, logger);
  return { records, maxEntries };
}

/** Says so when a store instances may share encrypts what it holds under a secret of this process. */
function warnWithoutSecret(records: NamespacedStorage, what: string, logger: FrontMcpLogger): void {
  if (records.root instanceof MemoryStorageAdapter || storeSecretFromEnv()) return;
  logger.warn(
    `codecall: no MCP_CODECALL_SECRET (or MCP_SESSION_SECRET / MCP_SERVER_SECRET) is set, so ${what} are ` +
      'stored under a secret of this process: another instance, or this one after a restart, cannot read them. ' +
      'Set the same secret on every instance that shares the store.',
  );
}

/**
 * Opens the storage that counts what approvals let through, and says so when it cannot tell that an answer counts once.
 * In memory, `memory.maxEntries`, where it is set, bounds what the store takes, as {@link openStore} has it: every count
 * stays until it expires. `keepsAnswers` says whether the answers of approved calls are kept there too, which the
 * server's secret encrypts.
 */
async function openApprovalStorage(
  storage: StorageConfig,
  namespace: string,
  option: 'review' | 'budgets',
  logger: FrontMcpLogger,
  keepsAnswers = true,
): Promise<{ records: NamespacedStorage; maxEntries: number }> {
  if (storage.type === 'cloudflare-kv') {
    logger.warn(
      `codecall: ${option}.storage is Cloudflare KV, which has no conditional writes: a call that asks a client on ` +
        "protocol 2026-07-28 for a person's approval, or for input, is refused when the answer comes, unless its run is " +
        'kept paused (APPROVAL_STORAGE_UNSUPPORTED), and a grant of the Approval plugin lets no call run. ' +
        (option === 'budgets' ? 'Nor can it count, so budgets refuse every call. ' : '') +
        "Set another storage, such as { type: 'cloudflare-d1' }.",
    );
  }
  const { maxEntries = 0, ...memory } = storage.memory ?? {};
  const records = (await createStorage({ ...storage, memory })).namespace(namespace);
  if (keepsAnswers)
    warnWithoutSecret(records, `the answers ${option}.storage keeps of calls a person approved`, logger);
  return { records, maxEntries };
}

/** The store of run records, opened when the server starts and closed when it stops. */
function runStoreProvider(runs: CodeCallRunsOptions): ProviderType {
  const { storage, namespace, ttlSeconds, maxRecordBytes, resume, maxRecordsPerOwner } = runs;
  return storeProvider({
    name: 'codecall:runs',
    provide: CodeCallRunStoreToken,
    scope: ProviderScope.GLOBAL,
    inject: () => [FrontMcpLogger, ScopeEntry] as const,
    useFactory: async (logger: FrontMcpLogger, scope: ScopeEntry) => {
      const ownNamespace = namespaceOf(namespace, 'codecall-runs', scope);
      const { records, maxEntries } = await openStore(storage, ownNamespace, 'run records', logger);
      return new CodeCallRunStore(new ResultHandleStore(records, ttlSeconds), {
        maxRecordBytes,
        resume,
        claims: records.namespace('claims'),
        links: records.namespace('links'),
        perOwner: { counters: records.namespace('owners'), maxRecords: maxRecordsPerOwner, windowSeconds: ttlSeconds },
        capacity: { storage: records, maxEntries },
      });
    },
  });
}

/** A store of the plugin as a browser build reads it: one on Redis or SQLite is refused there. */
function browserStoreOf(option: 'runs' | 'keep' | 'budgets' | 'review', storage: StorageConfig): PluginStoreInBrowser {
  const opensServerStore = storage.type === 'redis' || storage.type === 'sqlite';
  return {
    plugin: 'CodeCallPlugin',
    option: opensServerStore ? `${option}.storage: { type: '${storage.type}' }` : undefined,
    memory: `${option}.storage: { type: 'memory' }`,
  };
}

/** The store of kept values, opened when the server starts and closed when it stops. */
function keptValueStoreProvider(keep: CodeCallKeepOptions): ProviderType {
  const { storage, namespace, ttlSeconds, maxBytes, maxValues } = keep;
  return storeProvider({
    name: 'codecall:kept-values',
    provide: KeptValueStoreToken,
    scope: ProviderScope.GLOBAL,
    inject: () => [FrontMcpLogger, ScopeEntry] as const,
    useFactory: async (logger: FrontMcpLogger, scope: ScopeEntry) => {
      const ownNamespace = namespaceOf(namespace, 'codecall-kept', scope);
      const { records, maxEntries } = await openStore(storage, ownNamespace, 'kept values', logger);
      return new KeptValueStore(records, { ttlSeconds, maxBytes, maxValues, maxMemoryEntries: maxEntries });
    },
  });
}

/** The store of budget counts, opened when the server starts and closed when it stops. */
function budgetStoreProvider(budgets: CodeCallBudgetsOptions, keepsAnswers: boolean): ProviderType {
  const { storage, namespace, limits } = budgets;
  return storeProvider({
    name: 'codecall:budgets',
    provide: CodeCallBudgetStoreToken,
    scope: ProviderScope.GLOBAL,
    inject: () => [FrontMcpLogger, ScopeEntry] as const,
    useFactory: async (logger: FrontMcpLogger, scope: ScopeEntry) => {
      const sharedNamespace = namespace ?? 'codecall-budgets';
      const opened = await openApprovalStorage(storage, sharedNamespace, 'budgets', logger, keepsAnswers);
      const canCount = storage.type !== 'cloudflare-kv';
      const countsPrefix = namespace === undefined ? `${serverKeyPart(scope.metadata.info.name)}:` : '';
      return new CodeCallBudgetStore(opened.records, limits, Date.now, opened.maxEntries, canCount, countsPrefix);
    },
  });
}

/** The review of scripts and calls, with the server's rules and reviewers. */
function reviewServiceProvider(review: CodeCallReviewOptions): ProviderType {
  return { name: 'codecall:review', provide: CodeCallReviewService, useValue: new CodeCallReviewService(review) };
}

/** The ledger of review approvals, opened when the server starts and closed when it stops. */
function approvalLedgerProvider(review: CodeCallReviewOptions): ProviderType {
  // Not named after the server: its marks have ids of their own, and one that moved would let an approved run start again
  const { storage, namespace } = review;
  return storeProvider({
    name: 'codecall:approvals',
    provide: CodeCallApprovalLedgerToken,
    scope: ProviderScope.GLOBAL,
    inject: () => [FrontMcpLogger] as const,
    useFactory: async (logger: FrontMcpLogger) => {
      const { records, maxEntries } = await openApprovalStorage(storage, namespace, 'review', logger);
      return new CodeCallApprovalLedger(records, Date.now, maxEntries);
    },
  });
}

/**
 * The call context a `tools:call-tool` run was started with: the MCP handler's request context for
 * a client's `tools/call`, the one an in-process dispatcher built otherwise. The flow's input
 * schema types it as `any`, since its shape is the dispatcher's.
 */
function callContextOf(flowCtx: FlowCtxOf<'tools:call-tool'>): unknown {
  const rawInput: unknown = flowCtx.rawInput;
  return typeof rawInput === 'object' && rawInput !== null ? (rawInput as { ctx?: unknown }).ctx : undefined;
}

@Plugin({
  name: 'codecall',
  description: 'CodeCall plugin: AgentScript-based meta-tools for orchestrating MCP tools',
  providers: [],
  plugins: [CachePlugin],
})
export default class CodeCallPlugin extends DynamicPlugin<CodeCallPluginOptions, CodeCallPluginOptionsInput> {
  options: CodeCallPluginOptions;
  private cachedLogger?: FrontMcpLogger;

  private getLogger(): FrontMcpLogger {
    if (!this.cachedLogger) {
      this.cachedLogger = this.get(FrontMcpLogger).child('CodeCall');
    }
    return this.cachedLogger;
  }

  constructor(options: CodeCallPluginOptionsInput = {}) {
    super();
    // Parse options with Zod schema to apply all defaults
    this.options = codeCallPluginOptionsSchema.parse(options);
  }

  /** A `runs`, `keep`, `budgets` or `review` storage on Redis or SQLite, which a browser refuses at startup. */
  static override browserStores(options: CodeCallPluginOptionsInput): PluginStoreInBrowser[] {
    const { runs, keep, budgets, review } = codeCallPluginOptionsSchema.parse(options);
    return [
      ...(runs.enabled ? [browserStoreOf('runs', runs.storage)] : []),
      ...(keep.enabled ? [browserStoreOf('keep', keep.storage)] : []),
      ...(budgets ? [browserStoreOf('budgets', budgets.storage)] : []),
      ...(review ? [browserStoreOf('review', review.storage)] : []),
    ];
  }

  /**
   * Dynamic providers allow you to configure the plugin with custom options
   * without touching the plugin decorator.
   */
  static override dynamicProviders(options: CodeCallPluginOptionsInput): ProviderType[] {
    // Parse options with Zod schema to apply all defaults
    const parsedOptions = codeCallPluginOptionsSchema.parse(options);

    // Create config instance
    const config = new CodeCallConfig(parsedOptions);

    return [
      {
        name: 'codecall:config',
        provide: CodeCallConfig,
        useValue: config,
      },
      {
        name: 'codecall:enclave',
        provide: EnclaveService,
        inject: () => [CodeCallConfig, ScopeEntry],
        useFactory: async (cfg: CodeCallConfig, scope: ScopeEntry) => {
          return new EnclaveService(cfg, scope.logger.child('CodeCall:script'));
        },
      },
      {
        // GHSA-adjacent: production.mdx promised operators these events and nothing emitted them,
        // because the service was never registered. The subscription lives here, in the factory,
        // for a reason: there is no provider teardown hook in the SDK, so subscribing anywhere
        // per-request would grow the listener Set for the life of the process.
        name: 'codecall:audit-logger',
        provide: AuditLoggerService,
        inject: () => [ScopeEntry],
        useFactory: (scope: ScopeEntry) => {
          const audit = new AuditLoggerService();
          const logger = scope.logger.child('codecall:audit');
          audit.subscribe((event) => logger.info(event.type, auditLogFields(event)));
          return audit;
        },
      },
      {
        name: 'codecall:tool-search',
        provide: ToolSearchService,
        inject: () => [ScopeEntry],
        useFactory: async (scope: ScopeEntry) => {
          return new ToolSearchService(
            {
              embeddingOptions: parsedOptions.embedding,
              defaultTopK: parsedOptions.topK,
              mode: parsedOptions.mode,
              includeTools: parsedOptions['includeTools'],
            },
            scope,
          );
        },
      },
      ...(parsedOptions.runs.enabled ? [runStoreProvider(parsedOptions.runs)] : []),
      ...(parsedOptions.keep.enabled ? [keptValueStoreProvider(parsedOptions.keep)] : []),
      ...(parsedOptions.review
        ? [reviewServiceProvider(parsedOptions.review), approvalLedgerProvider(parsedOptions.review)]
        : []),
      ...(parsedOptions.budgets ? [budgetStoreProvider(parsedOptions.budgets, !parsedOptions.review)] : []),
    ];
  }

  /**
   * The CodeCall meta-tools. `codecall.search` and `codecall.execute` describe the `topK` and the
   * script limits these options give, since the model plans its calls from those descriptions.
   */
  static override dynamicTools(options: CodeCallPluginOptionsInput): ToolType[] {
    const config = new CodeCallConfig(codeCallPluginOptionsSchema.parse(options)).getAll();
    class ConfiguredSearchTool extends SearchTool {}
    class ConfiguredExecuteTool extends ExecuteTool {}
    Reflect.defineMetadata(
      FrontMcpToolTokens.description,
      buildSearchToolDescription(config.topK),
      ConfiguredSearchTool,
    );
    const pausing = config.runs.enabled && config.runs.resume;
    Reflect.defineMetadata(
      FrontMcpToolTokens.description,
      buildExecuteToolDescription(
        config.resolvedVm,
        config.review !== undefined,
        config.keep.enabled ? config.keep.ttlSeconds : undefined,
        config.budgets !== undefined,
        pausing,
      ),
      ConfiguredExecuteTool,
    );
    return [
      ConfiguredSearchTool,
      SearchSkillsTool,
      SearchKnowledgeTool,
      DescribeTool,
      ConfiguredExecuteTool,
      InvokeTool,
      ...(pausing ? [ResumeTool, StatusTool, CancelTool] : []),
    ];
  }

  /**
   * Hook into list_tools to enforce CodeCall modes:
   *
   * Modes:
   * - codecall_only: Hide all tools from list_tools except CodeCall meta-tools.
   *                  All other tools must be discovered via codecall.search.
   * - codecall_opt_in: Show tools in list_tools unless they set visibleInListTools: false. Tools opt-in to CodeCall via metadata.
   * - metadata_driven: Use per-tool metadata.codecall to control visibility in list_tools.
   *
   * CodeCall meta-tools (codecall.search, codecall.describe, codecall.execute, codecall.invoke)
   * are ALWAYS visible regardless of mode. The two that search skills are there only when the server serves skills.
   *
   * It runs on the whole list (`appliesTo: 'all-apps'`) and judges only the tools its direct-call gate judges, so a
   * tool is listed and called on the answer of one instance.
   */
  @ListToolsHook.Did('resolveConflicts', { priority: 1000, appliesTo: 'all-apps' })
  async adjustListTools(flowCtx: FlowCtxOf<'tools:list-tools'>) {
    const logger = this.getLogger();
    const { resolvedTools } = flowCtx.state;
    logger.verbose('adjustListTools hook called', { mode: this.options.mode });
    logger.verbose('adjustListTools: tools before filter', { count: resolvedTools?.length ?? 0 });

    if (!resolvedTools || resolvedTools.length === 0) {
      logger.verbose('adjustListTools: no tools to filter, returning early');
      return;
    }

    const scope = this.tryGetScope();
    const filteredTools = resolvedTools.filter(
      ({ tool }) => !this.judges(scope, { tool }) || this.shouldShowInListTools(tool, this.options.mode),
    );

    logger.verbose('adjustListTools: tools after filter', { count: filteredTools.length });

    // Update the state with filtered tools
    flowCtx.state.set('resolvedTools', filteredTools);
  }

  /**
   * Refuse a client's direct `tools/call` of a tool CodeCall hides from `tools/list` (#678).
   *
   * Such a tool is reached through CodeCall, which applies its policy (`includeTools`, the blocked
   * namespaces, `enabledInCodeCall`, `directCalls`). Hiding it from the listing is not access
   * control on its own: a client that knew the name called it directly, past that policy. The
   * refusal is the one an unknown tool gets, so it does not reveal that the tool exists.
   *
   * Calls dispatched in process still reach it: CodeCall's own (`codecall.execute`,
   * `codecall.invoke`) and a tool, agent or job composing with it through `this.callTool()`. The
   * server's own system tools (owned by the scope, e.g. `sendElicitationResult`), which clients are
   * told to call by name, are never refused. Runs as soon as the tool is found, where the SDK refuses
   * an `internal` tool, so nothing after it (input validation, authorization, a task, the approval
   * gate, a cache hit) can reveal the tool; and, like the listing, for the tools of every app that
   * has no CodeCall plugin of its own.
   */
  @ToolHook.Did('findTool', { priority: 10, appliesTo: 'uncovered-apps' })
  async refuseDirectCallOfHiddenTool(flowCtx: FlowCtxOf<'tools:call-tool'>) {
    const { tool } = flowCtx.state;
    if (!tool || tool.owner?.kind === 'scope') return;
    if (this.isDirectlyCallable(tool)) return;
    if (isInProcessDispatch(callContextOf(flowCtx))) return;

    this.getLogger().verbose('refused a direct tools/call of a tool CodeCall hides', { tool: tool.fullName });
    throw new ToolNotFoundError(flowCtx.state.input?.name ?? tool.name);
  }

  /**
   * Refuse a call of CodeCall's own that another tool than the one CodeCall judged for it is about to serve: the tool was
   * replaced while a person was asked to approve the call, or a hook switched it. Runs once the hooks of `findTool` are
   * done, so no check of the flow answers for the other tool; the flow asks once more right before it builds the tool,
   * for a hook that switches it later (see `asCodeCallDispatch`). The same call sent again is judged anew.
   */
  @ToolHook.Did('useToolHooks', { appliesTo: 'uncovered-apps' })
  async refuseToolNotJudged(flowCtx: FlowCtxOf<'tools:call-tool'>) {
    const { tool } = flowCtx.state;
    if (tool) assertDispatchedFor(callContextOf(flowCtx), tool);
  }

  /** A call a script made entered input validation: until it passes, its tool has not run (see `trackCallStage`). */
  @ToolHook.Will('validateInput', { appliesTo: 'uncovered-apps' })
  async markValidatingInput(flowCtx: FlowCtxOf<'tools:call-tool'>) {
    markCallStage(callContextOf(flowCtx), 'validating-input');
  }

  /** A call a script made passed input validation: from here on its tool may run. */
  @ToolHook.Did('validateInput', { appliesTo: 'uncovered-apps' })
  async markInputValid(flowCtx: FlowCtxOf<'tools:call-tool'>) {
    markCallStage(callContextOf(flowCtx), 'input-valid');
  }

  /**
   * Whether a client may call the tool directly: it is listed, and a tool the SDK keeps out of `tools/list`
   * (`visibility: 'hidden'`) also opts in with `visibleInListTools: true`, in every mode.
   */
  private isDirectlyCallable(tool: ToolEntry<any, any, any, any>): boolean {
    if (this.searchesNoSkills(tool)) return false;
    if (!this.managesApp(tool)) return true;
    if (!this.shouldShowInListTools(tool, this.options.mode)) return false;
    if (resolveToolVisibility(tool.metadata) !== 'hidden') return true;
    return this.getCodeCallMetadata(tool)?.visibleInListTools === true;
  }

  /**
   * Whether the tool's app, found anywhere in its lineage (an app's adapter or plugin owns the tools it
   * provides), is one `appIds` puts under `codecall_only`; every app is, without `appIds`.
   */
  private managesApp(tool: ToolEntry<any, any, any, any>): boolean {
    const managedAppIds = this.options.appIds;
    if (this.options.mode !== 'codecall_only' || !managedAppIds || managedAppIds.length === 0) return true;
    const toolAppId = codeCallAppIdOf(this.tryGetScope(), tool);
    return toolAppId !== undefined && managedAppIds.includes(toolAppId);
  }

  /** Whether this instance's direct-call gate runs for the tool, so the listing hides only what that gate refuses. */
  private judges(scope: ScopeEntry | undefined, entry: HookGatedEntry): boolean {
    return !scope?.hooks || isEntryGatedBy(scope, entry, this);
  }

  private tryGetScope(): ScopeEntry | undefined {
    try {
      return this.get(ScopeEntry) as ScopeEntry | undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Determine if a tool should be visible in list_tools based on mode.
   *
   * When `appIds` is configured, `codecall_only` mode only hides tools from
   * those specific apps — tools from other apps remain visible.
   *
   * @param tool - The tool entry to check
   * @param mode - The current CodeCall mode
   * @returns true if tool should be visible
   */

  private shouldShowInListTools(tool: ToolEntry<any, any, any, any>, mode: CodeCallMode): boolean {
    // CodeCall meta-tools are visible in every mode
    if (this.isCodeCallTool(tool)) {
      return !this.searchesNoSkills(tool);
    }

    // Get tool's CodeCall metadata
    const codecallMeta = this.getCodeCallMetadata(tool);

    switch (mode) {
      case 'codecall_only':
        // Tools of apps outside appIds stay visible; otherwise only tools with visibleInListTools=true are shown
        return !this.managesApp(tool) || codecallMeta?.visibleInListTools === true;

      case 'codecall_opt_in':
      case 'metadata_driven':
        // Shown unless the tool sets visibleInListTools: false
        return codecallMeta?.visibleInListTools !== false;

      default:
        // Unknown mode - default to showing the tool (fail-open for UX)
        return true;
    }
  }

  /**
   * Whether a tool is one of CodeCall's own meta-tools, which always stay visible: a tool a plugin registered from one
   * of CodeCall's tool classes. An app tool whose name merely starts with `codecall.` follows the mode like any other.
   */
  private isCodeCallTool(tool: ToolEntry<any, any, any, any>, metaTools = CODECALL_META_TOOLS): boolean {
    const provide: unknown = tool.record?.provide;
    return (
      tool.owner?.kind === 'plugin' &&
      typeof provide === 'function' &&
      metaTools.some((metaTool) => provide === metaTool || provide.prototype instanceof metaTool)
    );
  }

  /** Whether the tool searches skills on a server that serves none, by the rule the SDK has for `skills/search`. */
  private searchesNoSkills(tool: ToolEntry<any, any, any, any>): boolean {
    if (!this.isCodeCallTool(tool, SKILL_META_TOOLS)) return false;
    const skills = this.tryGetScope()?.skills;
    return skills !== undefined && !(skills.servesSkills?.() ?? skills.hasAny());
  }

  /**
   * Extract CodeCall-specific metadata from a tool.
   */

  private getCodeCallMetadata(tool: ToolEntry<any, any, any, any>): CodeCallToolMetadata | undefined {
    return (tool.metadata as unknown as Record<string, unknown>)?.['codecall'] as CodeCallToolMetadata | undefined;
  }
}
