// file: libs/sdk/src/agent/agent.registry.ts

import { tokenName, type Token } from '@frontmcp/di';
import type { ServerCapabilities, Tool } from '@frontmcp/protocol';
import { getRuntimeContext, isEntryAvailable } from '@frontmcp/utils';

import {
  type AgentEntry,
  type AgentRecord,
  type AgentType,
  type EntryLineage,
  type EntryOwnerRef,
  type ScopeEntry,
} from '../common';
import { logAvailabilityFiltering } from '../common/availability';
import { DependencyNotFoundError } from '../errors/mcp.error';
import type ProviderRegistry from '../provider/provider.registry';
import { RegistryAbstract, type RegistryBuildMapResult } from '../regsitry';
import { AgentEmitter, type AgentChangeEvent } from './agent.events';
import type { AgentInstance } from './agent.instance';
import { agentDiscoveryDeps, normalizeAgent } from './agent.utils';

// ============================================================================
// Types
// ============================================================================

/**
 * Indexed agent for lookups.
 */
export interface IndexedAgent {
  token: Token;
  instance: AgentInstance;
  baseName: string;
  lineage: EntryLineage;
  ownerKey: string;
  qualifiedName: string;
  qualifiedId: string;
  source: AgentRegistry;
}

// ============================================================================
// Agent Registry
// ============================================================================

/**
 * Registry for managing agents within a scope.
 *
 * AgentRegistry:
 * - Creates and manages AgentInstance objects
 * - Provides lookup by ID, name, or qualified name
 * - Generates tool definitions for agent invocation
 * - Manages agent visibility in swarms
 * - Supports nested registries (agents inside agents/plugins/apps)
 */
export default class AgentRegistry extends RegistryAbstract<AgentInstance, AgentRecord, AgentType[]> {
  /** Who owns this registry (used for provenance). */
  owner: EntryOwnerRef;

  /** Agents owned/constructed by THIS registry (with lineage applied) */
  private localRows: IndexedAgent[] = [];

  /** Adopted agent rows from each child registry */
  private adopted = new Map<AgentRegistry, IndexedAgent[]>();

  /** Children registries that we track */
  private children = new Set<AgentRegistry>();

  /** Unsubscribe functions for child registry subscriptions */
  private childSubscriptions = new Map<AgentRegistry, () => void>();

  /** Whether this registry registers its agents' entries in its parent scope, and has begun to. */
  private servesParentScope = false;

  /** The agents whose tool, and exported resources and prompts, this registry registered in its parent scope. */
  private readonly servedInParentScope = new Set<AgentInstance>();

  // ---- O(1) indexes over EFFECTIVE set (local + adopted) ----
  private byQualifiedId = new Map<string, IndexedAgent>();
  private byName = new Map<string, IndexedAgent[]>();
  private byOwnerAndName = new Map<string, IndexedAgent>();
  private byOwner = new Map<string, IndexedAgent[]>();
  private byId = new Map<string, IndexedAgent>();

  // version + emitter
  private version = 0;
  private emitter = new AgentEmitter();

  constructor(providers: ProviderRegistry, list: AgentType[], owner: EntryOwnerRef) {
    super('AgentRegistry', providers, list, false);
    this.owner = owner;

    this.buildGraph();
    this.ready = this.initialize();
  }

  // ============================================================================
  // Build-time: defs + dep checks
  // ============================================================================

  protected override buildMap(list: AgentType[]): RegistryBuildMapResult<AgentRecord> {
    const tokens = new Set<Token>();
    const defs = new Map<Token, AgentRecord>();
    const graph = new Map<Token, Set<Token>>();

    for (const raw of list) {
      const rec = normalizeAgent(raw);
      const provide = rec.provide;
      tokens.add(provide);
      defs.set(provide, rec);
      graph.set(provide, new Set());
    }

    return { tokens, defs, graph };
  }

  protected buildGraph(): void {
    for (const token of this.tokens) {
      const rec = this.defs.get(token);
      if (!rec) {
        throw new DependencyNotFoundError('AgentRegistry', tokenName(token));
      }
      const deps = agentDiscoveryDeps(rec);

      for (const d of deps) {
        // Validate against hierarchical providers; throws early if missing
        this.providers.get(d);
        const graphEntry = this.graph.get(token);
        if (!graphEntry) {
          throw new DependencyNotFoundError('AgentRegistry.graph', tokenName(token));
        }
        graphEntry.add(d);
      }
    }
  }

  // ============================================================================
  // Initialize: create one AgentInstance per local agent
  // ============================================================================

  protected override async initialize(): Promise<void> {
    if (this.tokens.size > 0) await this.instantiateLocalAgents();

    // Adopt agents from app registries (similar to ToolRegistry pattern)
    const childAppRegistries = this.providers.getRegistries('AppRegistry');
    childAppRegistries.forEach((appRegistry) => {
      const apps = appRegistry.getApps();
      for (const app of apps) {
        const appAgentRegistries = app.providers.getRegistries('AgentRegistry');
        appAgentRegistries
          .filter((r) => r.owner.kind === 'app')
          .forEach((appAgentRegistry) => {
            this.adoptFromChild(appAgentRegistry as AgentRegistry, appAgentRegistry.owner);
          });
      }
    });

    // Adopt from other child agent registries (e.g., plugins)
    const childAgentRegistries = this.providers.getRegistries('AgentRegistry');
    childAgentRegistries
      .filter((r) => r !== this)
      .forEach((agentRegistry) => {
        this.adoptFromChild(agentRegistry as AgentRegistry, agentRegistry.owner);
      });

    // Build effective indexes
    this.reindex();

    // Log availability filtering at boot (registry-level, not HTTP/flow-level auth)
    const scope = this.providers.getActiveScope();
    logAvailabilityFiltering('AgentRegistry', this.listAllInstances(), scope.logger, {
      strictValues: scope.metadata?.future?.strictAvailableWhen,
    });

    this.bump('reset');

    // Wait for all agent instances to be ready
    await Promise.all([...this.instances.values()].map((ai) => ai.ready));

    // Register agent tools (and exported resources and prompts) in the parent scope's registries.
    // Only scope-level registries do this - app-level registries don't have scope.tools available
    // yet (tools registry is created after apps); the scope-level AgentRegistry registers all agents
    // (local + adopted). A nested agents' registry (`@Agent({ agents })`, owner kind 'agent') does it
    // in its agent's private scope, so the agent's model gets the nested agents as tools.
    if (this.owner.kind === 'scope' || this.owner.kind === 'agent') {
      await this.registerAgentToolsInParentScope();
    }
  }

  /** One AgentInstance per local agent; the agent machinery loads only for a registry that has agents. */
  private async instantiateLocalAgents(): Promise<void> {
    const agentModule = await import('./agent.instance.js');
    for (const token of this.tokens) {
      const rec = this.defs.get(token);
      if (!rec) {
        throw new DependencyNotFoundError('AgentRegistry', tokenName(token));
      }

      const ai = new agentModule.AgentInstance(rec, this.providers, this.owner);
      this.instances.set(token as Token<AgentInstance>, ai);

      const lineage: EntryLineage = this.owner ? [this.owner] : [];
      const row = this.makeRow(token, ai, lineage, this);
      this.localRows.push(row);
    }
  }

  /**
   * Register each agent's ToolInstance in the parent scope's ToolRegistry, and the resources and
   * prompts it exports (`exports`) in the parent scope's ResourceRegistry and PromptRegistry, so they
   * are listed (`resources/list`, `prompts/list`), read and got like the scope's own.
   *
   * This enables:
   * - Agents to be called like any other tool through tools:call-tool flow
   * - Plugin metadata extensions (cache, codecall) to work on agents
   * - CodeCall to discover and search for agent tools
   * - Unified hook/plugin execution for all tools including agents
   *
   * NOTE: This method registers ALL agents (local + adopted), not just local ones.
   * It should only be called by scope-level registries after all apps are initialized.
   */
  private async registerAgentToolsInParentScope(): Promise<void> {
    const scope = this.providers.getActiveScope();

    // Skip if no tool registry available (e.g., in isolated test environments)
    if (!scope.tools) {
      return;
    }

    this.servesParentScope = true;
    this.syncParentScope();
  }

  /**
   * Register in the parent scope the agents this registry gained since it last did, and take out the entries of
   * those it no longer has (an ESM app's agents, replaced by a new version of its package).
   */
  private syncParentScope(): void {
    if (!this.servesParentScope) return;
    const scope = this.providers.getActiveScope();
    const live = new Set(this.listAllInstances());
    for (const agent of [...this.servedInParentScope]) {
      if (live.has(agent)) continue;
      this.servedInParentScope.delete(agent);
      withdrawAgentFromScope(scope, agent);
    }
    for (const agent of live) {
      if (this.servedInParentScope.has(agent)) continue;
      this.servedInParentScope.add(agent);
      serveAgentInScope(scope, agent);
    }
  }

  // ============================================================================
  // Adoption: reference child instances
  // ============================================================================

  /**
   * Adopt agents from a child registry.
   */
  adoptFromChild(child: AgentRegistry, _childOwner: EntryOwnerRef): void {
    if (this.children.has(child)) return;

    const childRows = child.listAllIndexed();
    const prepend: EntryLineage = this.owner ? [this.owner] : [];

    const adoptedRows = childRows.map((r) => this.relineage(r, prepend));

    this.adopted.set(child, adoptedRows);
    this.children.add(child);

    // Keep live if child changes - store unsubscribe for cleanup
    const unsubscribe = child.subscribe({ immediate: false }, () => {
      const latest = child.listAllIndexed().map((r) => this.relineage(r, prepend));
      this.adopted.set(child, latest);
      this.reindex();
      this.syncParentScope();
      this.bump('reset');
    });
    this.childSubscriptions.set(child, unsubscribe);

    this.reindex();
    this.bump('reset');
  }

  /**
   * Remove a child registry and clean up its subscription.
   */
  removeChild(child: AgentRegistry): void {
    if (!this.children.has(child)) return;

    // Unsubscribe from child changes
    const unsubscribe = this.childSubscriptions.get(child);
    if (unsubscribe) {
      unsubscribe();
      this.childSubscriptions.delete(child);
    }

    this.adopted.delete(child);
    this.children.delete(child);
    this.reindex();
    this.syncParentScope();
    this.bump('reset');
  }

  /**
   * Dispose the registry and clean up all child subscriptions.
   * Call this when the registry is no longer needed to prevent memory leaks.
   */
  dispose(): void {
    // Unsubscribe from all child registries
    for (const [child, unsubscribe] of this.childSubscriptions) {
      unsubscribe();
      this.children.delete(child);
      this.adopted.delete(child);
    }
    this.childSubscriptions.clear();
    this.reindex();
  }

  // ============================================================================
  // Accessors
  // ============================================================================

  /**
   * Get all agents (local + adopted).
   */
  // NOTE: `any` is intentional - heterogeneous agent collections
  getAgents(includeHidden = false): AgentEntry<any, any>[] {
    const ctx = getRuntimeContext();
    const local = [...this.localRows].map((a) => a.instance);
    const adopted = [...this.adopted.values()].flat().map((a) => a.instance);
    return [...local, ...adopted].filter((a) => {
      if (!isEntryAvailable(a.metadata.availableWhen, ctx)) return false;
      if (!includeHidden && a.metadata.hideFromDiscovery === true) return false;
      return true;
    });
  }

  /**
   * Get only agents defined inline in this registry.
   */
  // NOTE: `any` is intentional - see getAgents comment
  getInlineAgents(): AgentEntry<any, any>[] {
    return [...this.instances.values()];
  }

  /**
   * Internal snapshot of effective indexed rows (locals + adopted).
   */
  private listAllIndexed(): IndexedAgent[] {
    return [...this.localRows, ...[...this.adopted.values()].flat()];
  }

  /**
   * List all instances (locals + adopted) — unfiltered.
   */
  listAllInstances(): readonly AgentInstance[] {
    return this.listAllIndexed().map((r) => r.instance);
  }

  /**
   * List available instances (locals + adopted), filtered by availability.
   * Used by discovery/listing APIs to enforce registry-level constraints.
   */
  private getAvailableInstances(): AgentInstance[] {
    const ctx = getRuntimeContext();
    return [...this.listAllInstances()].filter((a) => isEntryAvailable(a.metadata.availableWhen, ctx));
  }

  /**
   * Find an agent by ID.
   */
  findById(id: string): AgentInstance | undefined {
    return this.byId.get(id)?.instance;
  }

  /**
   * Find an agent by name.
   */
  findByName(name: string): AgentInstance | undefined {
    const rows = this.byName.get(name);
    return rows?.[0]?.instance;
  }

  /**
   * Get agents visible to a specific agent.
   *
   * @param viewer - The agent that wants to see others, or its ID
   * @returns Array of agents visible to the specified agent
   */
  getVisibleAgentsFor(viewer: Pick<AgentInstance, 'id' | 'canSeeSwarm' | 'metadata'> | string): AgentInstance[] {
    const agent = typeof viewer === 'string' ? this.findById(viewer) : viewer;
    if (!agent) return [];

    const canSeeSwarm = agent.canSeeSwarm();
    if (!canSeeSwarm) return [];

    // An empty whitelist sees no peer; only a missing one leaves every visible peer in
    const visibleIds = agent.metadata.swarm?.visibleAgents;
    const allAgents = this.getAvailableInstances();

    return allAgents.filter((a) => {
      // Don't include self
      if (a.id === agent.id) return false;

      // Must be visible to swarm
      if (!a.isVisibleToSwarm()) return false;

      // If whitelist is specified, only include those
      if (visibleIds) {
        return visibleIds.includes(a.id);
      }

      return true;
    });
  }

  /**
   * Get tool definitions for all agents.
   *
   * Each agent is exposed as a tool with name `invoke_<agent_id>`.
   */
  getAgentsAsTools(): Tool[] {
    return this.getAvailableInstances()
      .filter((a) => a.isVisibleToSwarm())
      .map((a) => a.getToolDefinition());
  }

  /**
   * Get tool definitions for agents visible to a specific agent.
   */
  getAgentToolsFor(agentId: string): Tool[] {
    return this.getVisibleAgentsFor(agentId).map((a) => a.getToolDefinition());
  }

  // ============================================================================
  // Indexing
  // ============================================================================

  private reindex(): void {
    const effective = this.listAllIndexed();

    this.byQualifiedId.clear();
    this.byName.clear();
    this.byOwnerAndName.clear();
    this.byOwner.clear();
    this.byId.clear();

    for (const r of effective) {
      this.byQualifiedId.set(r.qualifiedId, r);
      this.byId.set(r.instance.id, r);

      const listByName = this.byName.get(r.baseName) ?? [];
      listByName.push(r);
      this.byName.set(r.baseName, listByName);

      const byOwnerKey = this.byOwner.get(r.ownerKey) ?? [];
      byOwnerKey.push(r);
      this.byOwner.set(r.ownerKey, byOwnerKey);

      const on = `${r.ownerKey}:${r.baseName}`;
      if (!this.byOwnerAndName.has(on)) this.byOwnerAndName.set(on, r);
    }
  }

  // ============================================================================
  // Subscriptions
  // ============================================================================

  subscribe(
    opts: { immediate?: boolean; filter?: (i: AgentInstance) => boolean },
    cb: (evt: AgentChangeEvent) => void,
  ): () => void {
    const filter = opts.filter ?? (() => true);
    if (opts.immediate) {
      cb({
        kind: 'reset',
        changeScope: 'global',
        version: this.version,
        snapshot: this.listAllInstances().filter(filter),
      });
    }
    return this.emitter.on((e) => cb({ ...e, snapshot: this.listAllInstances().filter(filter) }));
  }

  private bump(kind: AgentChangeEvent['kind']): void {
    const version = ++this.version;
    this.emitter.emit({ kind, changeScope: 'global', version, snapshot: this.listAllInstances() });
  }

  // ============================================================================
  // Helpers
  // ============================================================================

  private makeRow(token: Token, instance: AgentInstance, lineage: EntryLineage, source: AgentRegistry): IndexedAgent {
    const ownerKey = ownerKeyOf(lineage);
    const baseName = instance.name;
    const qualifiedName = qualifiedNameOf(lineage, baseName);
    const qualifiedId = `${ownerKey}:${tokenName(token)}`;
    return { token, instance, baseName, lineage, ownerKey, qualifiedName, qualifiedId, source };
  }

  private relineage(row: IndexedAgent, prepend: EntryLineage): IndexedAgent {
    const merged = [...prepend, ...row.lineage];
    const lineage = dedupLineage(merged);

    const ownerKey = ownerKeyOf(lineage);
    const qualifiedName = qualifiedNameOf(lineage, row.baseName);
    const qualifiedId = `${ownerKey}:${tokenName(row.token)}`;

    return {
      token: row.token,
      instance: row.instance,
      baseName: row.baseName,
      lineage,
      ownerKey,
      qualifiedName,
      qualifiedId,
      source: row.source,
    };
  }

  /**
   * True if this registry (or adopted children) has any agents.
   */
  hasAny(): boolean {
    return this.listAllIndexed().length > 0 || this.tokens.size > 0;
  }

  /**
   * Get the MCP capabilities for agents.
   */
  getCapabilities(): Partial<ServerCapabilities> {
    // Agents are exposed as tools, so their capabilities are part of tools
    return this.hasAny()
      ? {
          tools: {
            listChanged: true,
          },
        }
      : {};
  }
}

// ============================================================================
// Utility Functions
// ============================================================================

function ownerKeyOf(lineage: EntryLineage): string {
  return lineage.map((o) => `${o.kind}:${o.id}`).join('/');
}

function qualifiedNameOf(lineage: EntryLineage, baseName: string): string {
  const prefix = lineage.map((o) => o.id).join('.');
  return prefix ? `${prefix}.${baseName}` : baseName;
}

function dedupLineage(l: EntryLineage): EntryLineage {
  const out: EntryLineage = [];
  for (const o of l) {
    const last = out[out.length - 1];
    if (!last || last.kind !== o.kind || last.id !== o.id) out.push(o);
  }
  return out;
}

/** Register an agent's tool, and the resources and prompts it exports, in `scope`. */
function serveAgentInScope(scope: ScopeEntry, agent: AgentInstance): void {
  const toolInstance = agent.getToolInstance();
  if (toolInstance) {
    try {
      scope.tools.registerToolInstance(toolInstance);
      scope.logger.debug(`Registered agent tool ${toolInstance.name} in parent ToolRegistry`);
    } catch (error) {
      // An agent whose tool can't be registered shouldn't break the system
      scope.logger.warn(
        `Failed to register agent tool for ${agent.name}: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }
  for (const resource of agent.getExportedResources()) {
    scope.resources?.registerResourceInstance(resource);
  }
  for (const prompt of agent.getExportedPrompts()) {
    scope.prompts?.registerPromptInstance(prompt);
  }
}

/** Take an agent's tool, and the resources and prompts it exports, out of `scope`. */
function withdrawAgentFromScope(scope: ScopeEntry, agent: AgentInstance): void {
  const toolInstance = agent.getToolInstance();
  if (toolInstance) scope.tools.unregisterToolInstance(toolInstance.record.provide);
  for (const resource of agent.getExportedResources()) {
    scope.resources?.unregisterResourceInstance(resource.record.provide);
  }
  for (const prompt of agent.getExportedPrompts()) {
    scope.prompts?.unregisterPromptInstance(prompt.record.provide);
  }
}
