// file: libs/sdk/src/agent/agent.scope.ts

import 'reflect-metadata';

import { ProviderScope, type Token, type Type } from '@frontmcp/di';
import type { GuardManager } from '@frontmcp/guard';

import AdapterRegistry from '../adapter/adapter.registry';
import {
  FrontMcpLogger,
  ScopeEntry,
  type AgentMetadata,
  type EntryOwnerRef,
  type FlowInputOf,
  type FlowName,
  type FlowOutputOf,
  type FlowType,
  type FrontMcpAuth,
  type ToolCallRoute,
  type ToolEntry,
} from '../common';
import { lookupTool } from '../common/utils/tool-lookup.utils';
import type { PersistentQuestions } from '../elicitation/questions/question-scope.helper';
import { FlowExitedWithoutOutputError } from '../errors';
import FlowRegistry from '../flows/flow.registry';
import { checkHookOrder, hookRunsOf } from '../hooks/hook-order';
import HookRegistry from '../hooks/hook.registry';
import { declaredProviderHooks } from '../hooks/hooks.utils';
import PluginRegistry from '../plugin/plugin.registry';
import GetPromptFlow from '../prompt/flows/get-prompt.flow';
import PromptsListFlow from '../prompt/flows/prompts-list.flow';
import PromptRegistry from '../prompt/prompt.registry';
import ProviderRegistry from '../provider/provider.registry';
import ReadResourceFlow from '../resource/flows/read-resource.flow';
import ResourceTemplatesListFlow from '../resource/flows/resource-templates-list.flow';
import ResourcesListFlow from '../resource/flows/resources-list.flow';
import ResourceRegistry from '../resource/resource.registry';
import { Scope } from '../scope';
import type { SwitchesScope } from '../surface/entry-enabled';
import CallToolFlow from '../tool/flows/call-tool.flow';
import { ToolInstance } from '../tool/tool.instance';
import ToolRegistry from '../tool/tool.registry';
import { isExternalToolRecord, normalizeTool } from '../tool/tool.utils';
import AgentRegistry from './agent.registry';
import CallAgentFlow from './flows/call-agent.flow';

/** What an {@link AgentScope} takes from the agent it belongs to, besides its metadata. */
export interface AgentScopeOptions {
  /**
   * The owner (app, plugin, scope or parent agent) the agent is registered under. With
   * `execution.inheritPlugins`, the agent's tools get the parent scope's hooks for entries of this owner.
   */
  ownerId: string;
  /**
   * The provider registry the agent is registered with (its app's, or its parent agent's private
   * scope's). The agent's own providers fall back to it, so its tools see the providers of its app.
   */
  providers?: ProviderRegistry;
  /**
   * The tool of the scope the agent is registered in that the agent's model is offered under `name` (a tool
   * `execution.inheritParentTools` offers, or another agent's `invoke_<agent>` that `swarm` lets it see), and the
   * caller context the model's call of it carries. The agent's tools' `this.callTool(name)` calls that tool so.
   */
  parentToolCall?: (name: string) => { tool: ToolEntry; callerCtx: Record<string, unknown> } | undefined;
}

/**
 * AgentScope provides an isolated, private scope for agent execution.
 *
 * Each agent acts as a "private app" with its own registries that are not
 * exposed to the parent scope. This enables:
 *
 * 1. **Complete Isolation**: Agent's tools, plugins, adapters, providers,
 *    resources, prompts, and nested agents are private.
 *
 * 2. **Flow Integration**: Tool calls route through the standard `tools:call-tool`
 *    flow, and the model's reads of the agent's resources and prompts through
 *    `resources:read-resource` and `prompts:get-prompt` (and their listing flows),
 *    enabling hooks, plugins, authorization, and other flow features.
 *
 * 3. **Plugin/Adapter Support**: Agent can define its own plugins and adapters
 *    for custom functionality.
 *
 * 4. **Parent Delegation**: For scope-level functionality (auth, notifications,
 *    toolUI), delegates to the parent scope.
 *
 * @example
 * ```typescript
 * // AgentScope is created internally by AgentInstance
 * const agentScope = new AgentScope(parentScope, agentId, agentMetadata);
 * await agentScope.ready;
 *
 * // Execute tool through flow
 * const result = await agentScope.runFlowForOutput('tools:call-tool', {
 *   request: { method: 'tools/call', params: { name: 'myTool', arguments: {} } },
 *   ctx: { authInfo },
 * });
 * ```
 */
export class AgentScope {
  readonly id: string;
  readonly entryPath: string;
  readonly routeBase: string;
  readonly fullPath: string;
  readonly logger: FrontMcpLogger;
  readonly ready: Promise<void>;

  private readonly parentScope: ScopeEntry;
  private readonly agentOwner: EntryOwnerRef;

  // Agent's own registries (like an app)
  private agentProviders!: ProviderRegistry;
  private agentPlugins!: PluginRegistry;
  private agentAdapters!: AdapterRegistry;
  private agentTools!: ToolRegistry;
  private agentResources!: ResourceRegistry;
  private agentPrompts!: PromptRegistry;
  private agentAgents!: AgentRegistry;
  private agentHooks!: HookRegistry;
  private agentFlows!: FlowRegistry;

  constructor(
    parentScope: ScopeEntry,
    agentId: string,
    private readonly metadata: AgentMetadata,
    agentToken: Token,
    private readonly options?: AgentScopeOptions,
  ) {
    this.parentScope = parentScope;
    this.id = `agent:${agentId}`;
    this.entryPath = parentScope.entryPath;
    this.routeBase = parentScope.routeBase;
    this.fullPath = parentScope.fullPath;
    this.logger = parentScope.logger.child(`AgentScope(${agentId})`);

    this.agentOwner = {
      kind: 'agent',
      id: this.id,
      ref: agentToken,
    };

    this.ready = this.initialize();
  }

  private async initialize(): Promise<void> {
    // Create agent-specific providers that delegate to parent scope
    // Use a custom AgentScopeEntry class to provide to the scope
    const agentScopeEntry = new AgentScopeEntry(this);

    this.agentProviders = new ProviderRegistry(
      [
        // Provide the agent scope entry as ScopeEntry for flows
        {
          scope: ProviderScope.GLOBAL,
          name: 'ScopeEntry',
          provide: ScopeEntry,
          useValue: agentScopeEntry,
        },
        // Also register as Scope so getActiveScope() returns the agent's scope
        // instead of falling back to parent scope
        {
          scope: ProviderScope.GLOBAL,
          name: 'Scope',
          provide: Scope,
          useValue: agentScopeEntry,
        },
        {
          scope: ProviderScope.GLOBAL,
          name: 'AgentScope',
          provide: AgentScope,
          useValue: this,
        },
        {
          scope: ProviderScope.GLOBAL,
          name: 'FrontMcpLogger',
          provide: FrontMcpLogger,
          useValue: this.logger,
        },
        // Add any agent-specific providers from metadata
        ...(this.metadata.providers ?? []),
      ],
      this.options?.providers ?? (this.parentScope.providers as ProviderRegistry),
    );

    await this.agentProviders.ready;

    // Initialize hooks registry: the hooks of the agent's own plugins, and with `execution.inheritPlugins`
    // also those of the plugins on the agent's app and on the server
    this.agentHooks = new HookRegistry(this.agentProviders, []);
    await this.agentHooks.ready;
    if (this.metadata.execution?.inheritPlugins === true && this.options) {
      this.agentHooks.inheritFrom(this.parentScope.hooks, this.options.ownerId);
    }

    // The flows the agent's tools and nested agents (`agents: [...]`) run through, and those its model's
    // built-in tools read its resources and prompts through (`read_resource`, `get_prompt`, and the
    // listings), so their hooks, authorities and errors apply as for a client's call
    this.agentFlows = new FlowRegistry(this.agentProviders, [
      CallToolFlow,
      CallAgentFlow,
      ReadResourceFlow,
      ResourcesListFlow,
      ResourceTemplatesListFlow,
      GetPromptFlow,
      PromptsListFlow,
    ]);
    await this.agentFlows.ready;

    // Initialize plugins (they can register providers, tools, etc.)
    const pluginOwner = {
      kind: 'agent' as const,
      id: this.id,
      ref: this.agentOwner.ref,
    };
    // Before plugins load, as an app's: the providers a plugin exports hook through the plugin
    const providerHooks = declaredProviderHooks(this.agentProviders, this.metadata.providers, pluginOwner);
    if (providerHooks.length > 0) await this.agentHooks.registerHooks(false, ...providerHooks);
    this.agentPlugins = new PluginRegistry(this.agentProviders, this.metadata.plugins ?? [], pluginOwner);
    await this.agentPlugins.ready;

    // Initialize adapters
    this.agentAdapters = new AdapterRegistry(this.agentProviders, this.metadata.adapters ?? []);
    await this.agentAdapters.ready;

    // Initialize tool registry (empty initially, tools added separately)
    this.agentTools = new ToolRegistry(this.agentProviders, [], this.agentOwner);
    await this.agentTools.ready;

    // Initialize tools from metadata
    const toolTypes = this.metadata.tools ?? [];
    for (const toolType of toolTypes) {
      try {
        const record = normalizeTool(toolType);
        if (isExternalToolRecord(record)) {
          await this.agentTools.registerExternalTools([record]);
          continue;
        }
        const toolInstance = new ToolInstance(record, this.agentProviders, this.agentOwner);
        await toolInstance.ready;
        this.agentTools.registerToolInstance(toolInstance);
      } catch (error) {
        this.logger.error(`Failed to initialize tool in agent scope ${this.id}`, error);
        throw error;
      }
    }

    // Initialize resources
    this.agentResources = new ResourceRegistry(this.agentProviders, this.metadata.resources ?? [], this.agentOwner);
    await this.agentResources.ready;

    // Initialize prompts
    this.agentPrompts = new PromptRegistry(this.agentProviders, this.metadata.prompts ?? [], this.agentOwner);
    await this.agentPrompts.ready;

    // Initialize nested agents. Their registry adds each one's `invoke_<agent>` tool to this scope's
    // tools, so the agent's model can call them, and their exported resources and prompts to this scope.
    this.agentAgents = new AgentRegistry(this.agentProviders, this.metadata.agents ?? [], this.agentOwner);
    await this.agentAgents.ready;

    checkHookOrder(hookRunsOf(this.agentHooks), (message) => this.logger.warn(message));

    this.logger.info(
      `AgentScope initialized with ${toolTypes.length} tool(s), ${this.metadata.plugins?.length ?? 0} plugin(s)`,
    );
  }

  // ============================================================================
  // Own Registries
  // ============================================================================

  get tools(): ToolRegistry {
    return this.agentTools;
  }

  get hooks(): HookRegistry {
    return this.agentHooks;
  }

  get providers(): ProviderRegistry {
    return this.agentProviders;
  }

  get plugins(): PluginRegistry {
    return this.agentPlugins;
  }

  get adapters(): AdapterRegistry {
    return this.agentAdapters;
  }

  get resources(): ResourceRegistry {
    return this.agentResources;
  }

  get prompts(): PromptRegistry {
    return this.agentPrompts;
  }

  get agents(): AgentRegistry {
    return this.agentAgents;
  }

  // ============================================================================
  // Delegated to Parent Scope
  // ============================================================================

  get auth(): FrontMcpAuth {
    return this.parentScope.auth;
  }

  get authProviders() {
    return this.parentScope.authProviders;
  }

  get apps() {
    return this.parentScope.apps;
  }

  get notifications() {
    return this.parentScope.notifications;
  }

  /** An agent lives as long as the server, so its teardown runs when the server's scope is disposed. */
  onDispose(callback: () => void | Promise<void>): () => void {
    return this.parentScope.onDispose(callback);
  }

  get toolUI() {
    return this.parentScope.toolUI;
  }

  get skills() {
    return this.parentScope.skills;
  }

  get scopeMetadata() {
    return this.parentScope.metadata;
  }

  /** The server's authorities engine: the agent's tools answer to its rules like every other tool. */
  get authoritiesEngine() {
    return this.parentScope.authoritiesEngine;
  }

  /** The server's builder for the context `authorities` rules are evaluated against (claims mapping included). */
  get authoritiesContextBuilder() {
    return this.parentScope.authoritiesContextBuilder;
  }

  /** The server's mapping from authority denials to OAuth scope challenges. */
  get authoritiesScopeMapping() {
    return this.parentScope.authoritiesScopeMapping;
  }

  /**
   * The server's guard manager: the agent's tools and its nested agents' `invoke_<agent>` tools take
   * their `rateLimit` and `concurrency` from it in this scope's `tools:call-tool` flow, like every
   * other tool. Read when a call runs: the server creates it after its agents when only they declare
   * limits.
   */
  get rateLimitManager(): GuardManager | undefined {
    return this.parentScope.rateLimitManager;
  }

  /** The server's persistent questions: an agent's tools ask for the same callers. */
  get persistentQuestions(): PersistentQuestions | undefined {
    return this.parentScope.persistentQuestions;
  }

  /** See {@link ScopeEntry.publicAccessGuard}. */
  get publicAccessGuard(): GuardManager | undefined {
    return this.parentScope.publicAccessGuard;
  }

  /** The server's `enabled` map: it answers for the agent's own entries as for every other entry. */
  get surface(): SwitchesScope['surface'] {
    const server = (this.parentScope as SwitchesScope).surface;
    return server && { enabledOf: (kind, entry) => server.enabledOf(kind, entry) };
  }

  // ============================================================================
  // Flow Execution
  // ============================================================================

  /**
   * Where a `this.callTool(name)` of one of the agent's tools runs: for a name that is none of the agent's own and
   * that the agent's model is offered in the scope the agent is registered in ({@link AgentScopeOptions.parentToolCall}),
   * that scope, by the full name of the very tool offered and with the model's caller context, so the checks the
   * model's call meets apply; otherwise undefined, and the call stays in this scope.
   */
  toolCallRoute(name: string): ToolCallRoute | undefined {
    if (!this.options?.parentToolCall || lookupTool(this, name)) return undefined;
    const call = this.options.parentToolCall(name);
    return call && { scope: this.parentScope, name: call.tool.fullName, callerCtx: call.callerCtx };
  }

  async registryFlows(...flows: FlowType[]): Promise<void> {
    await this.agentFlows.registryFlows(flows);
  }

  runFlow<Name extends FlowName>(
    name: Name,
    input: FlowInputOf<Name>,
    deps?: Map<Token, Type>,
  ): Promise<FlowOutputOf<Name> | undefined> {
    return this.agentFlows.runFlow(name, input, deps);
  }

  async runFlowForOutput<Name extends FlowName>(
    name: Name,
    input: FlowInputOf<Name>,
    deps?: Map<Token, Type>,
  ): Promise<FlowOutputOf<Name>> {
    const result = await this.agentFlows.runFlow(name, input, deps);
    if (result !== undefined) {
      return result;
    }
    throw new FlowExitedWithoutOutputError();
  }
}

/**
 * A minimal ScopeEntry-like wrapper for AgentScope.
 * This enables AgentScope to be used in places that expect a ScopeEntry,
 * such as flows that access `this.scope`.
 */
class AgentScopeEntry {
  readonly id: string;
  readonly entryPath: string;
  readonly routeBase: string;
  readonly fullPath: string;
  readonly logger: FrontMcpLogger;

  constructor(private readonly agentScope: AgentScope) {
    this.id = agentScope.id;
    this.entryPath = agentScope.entryPath;
    this.routeBase = agentScope.routeBase;
    this.fullPath = agentScope.fullPath;
    this.logger = agentScope.logger;
  }

  get auth(): FrontMcpAuth {
    return this.agentScope.auth;
  }

  get hooks() {
    return this.agentScope.hooks;
  }

  get authProviders() {
    return this.agentScope.authProviders;
  }

  get providers() {
    return this.agentScope.providers;
  }

  get apps() {
    return this.agentScope.apps;
  }

  get tools() {
    return this.agentScope.tools;
  }

  get resources() {
    return this.agentScope.resources;
  }

  get prompts() {
    return this.agentScope.prompts;
  }

  get agents() {
    return this.agentScope.agents;
  }

  get skills() {
    return this.agentScope.skills;
  }

  get notifications() {
    return this.agentScope.notifications;
  }

  get toolUI() {
    return this.agentScope.toolUI;
  }

  get transportService(): undefined {
    return undefined;
  }

  /** See {@link AgentScope.toolCallRoute}. */
  toolCallRoute(name: string): ToolCallRoute | undefined {
    return this.agentScope.toolCallRoute(name);
  }

  /** See {@link AgentScope.rateLimitManager}. */
  get rateLimitManager(): GuardManager | undefined {
    return this.agentScope.rateLimitManager;
  }

  /** See {@link ScopeEntry.publicAccessGuard}. */
  get publicAccessGuard(): GuardManager | undefined {
    return this.agentScope.publicAccessGuard;
  }

  /** See {@link AgentScope.surface}. */
  get surface(): SwitchesScope['surface'] {
    return this.agentScope.surface;
  }

  get elicitationStore(): undefined {
    return undefined;
  }

  get persistentQuestions(): PersistentQuestions | undefined {
    return this.agentScope.persistentQuestions;
  }

  get metadata() {
    return this.agentScope.scopeMetadata;
  }

  /** See {@link AgentScope.authoritiesEngine}. */
  get authoritiesEngine() {
    return this.agentScope.authoritiesEngine;
  }

  /** See {@link AgentScope.authoritiesContextBuilder}. */
  get authoritiesContextBuilder() {
    return this.agentScope.authoritiesContextBuilder;
  }

  /** See {@link AgentScope.authoritiesScopeMapping}. */
  get authoritiesScopeMapping() {
    return this.agentScope.authoritiesScopeMapping;
  }

  get record(): undefined {
    return undefined;
  }

  get ready() {
    return this.agentScope.ready;
  }

  onDispose(callback: () => void | Promise<void>): () => void {
    return this.agentScope.onDispose(callback);
  }

  registryFlows(...flows: FlowType[]): Promise<void> {
    return this.agentScope.registryFlows(...flows);
  }

  runFlow<Name extends FlowName>(
    name: Name,
    input: FlowInputOf<Name>,
    deps?: Map<Token, Type>,
  ): Promise<FlowOutputOf<Name> | undefined> {
    return this.agentScope.runFlow(name, input, deps);
  }

  runFlowForOutput<Name extends FlowName>(
    name: Name,
    input: FlowInputOf<Name>,
    deps?: Map<Token, Type>,
  ): Promise<FlowOutputOf<Name>> {
    return this.agentScope.runFlowForOutput(name, input, deps);
  }
}
