/**
 * @file app.remote.instance.ts
 * @description Remote MCP app instance that proxies to a remote MCP server
 *
 * This implementation uses standard registries (ToolRegistry, ResourceRegistry, PromptRegistry)
 * like local apps, but with lazy capability discovery and TTL-based caching.
 */

import { type Token } from '@frontmcp/di';
import type { AuthInfo } from '@frontmcp/protocol';
import { SharedRun, shownAddress } from '@frontmcp/utils';

import {
  AppEntry,
  type AdapterRegistryInterface,
  type AppRecord,
  type EntryOwnerRef,
  type FrontMcpLogger,
  type PluginRegistryInterface,
  type ProviderRegistryInterface,
  type RemoteAppMetadata,
  type ToolEntry,
} from '../../common';
import { isPrimitiveIncluded } from '../../common/utils/primitive-filter';
import { ToolAliasConflictError, ToolNameCollisionError } from '../../errors';
import type { PromptInstance } from '../../prompt/prompt.instance';
import PromptRegistry from '../../prompt/prompt.registry';
import type ProviderRegistry from '../../provider/provider.registry';
import { type McpClientService } from '../../remote-mcp';
import { CapabilityCache } from '../../remote-mcp/cache';
import {
  createRemotePromptInstance,
  createRemoteResourceInstance,
  createRemoteResourceTemplateInstance,
  createRemoteToolInstance,
} from '../../remote-mcp/factories';
import type { McpRemoteCapabilities, McpTransportType } from '../../remote-mcp/mcp-client.types';
import { providerSignInProofs } from '../../remote-mcp/provider-sign-in-proofs';
import { buildRemoteConnectRequest, mcpClientServiceOf } from '../../remote-mcp/remote-entries';
import { unlistedPagesOf } from '../../remote-mcp/unlisted-pages';
import type { ResourceInstance } from '../../resource/resource.instance';
import ResourceRegistry from '../../resource/resource.registry';
import type { SkillRegistryInterface } from '../../skill/skill.registry';
import type { ToolInstance } from '../../tool/tool.instance';
import ToolRegistry from '../../tool/tool.registry';
import { appIdOf } from '../app.utils';
import { EmptyAdapterRegistry, EmptyPluginRegistry, EmptySkillRegistry } from './empty-app-registries';

/** The proxies of what a remote lists. */
export interface RemoteEntries {
  tools: ToolInstance[];
  resources: ResourceInstance[];
  prompts: PromptInstance[];
}

// ═══════════════════════════════════════════════════════════════════
// APP REMOTE INSTANCE
// ═══════════════════════════════════════════════════════════════════

/**
 * Remote MCP app instance that connects to and proxies a remote MCP server.
 *
 * This class uses standard registries (ToolRegistry, ResourceRegistry, PromptRegistry)
 * like local apps, providing consistent behavior for:
 * - Hook lifecycle (beforeExec, afterExec)
 * - Tool/resource/prompt discovery
 * - Change event notifications
 *
 * Key features:
 * - Lazy capability discovery: Capabilities are discovered on first access
 * - TTL-based caching: Capabilities are cached with configurable TTL
 * - Full hook support: Remote tools participate in the hook lifecycle
 */
export class AppRemoteInstance extends AppEntry<RemoteAppMetadata> {
  override readonly id: string;

  /**
   * Remote apps return true to indicate entries should be adopted directly
   * from the app's registries rather than through child registry hierarchy.
   */
  override get isRemote(): boolean {
    return true;
  }

  private readonly scopeProviders: ProviderRegistry;
  private readonly mcpClient: McpClientService;
  private readonly appOwner: EntryOwnerRef;
  private readonly capabilityCache: CapabilityCache;

  // Standard registries (like local apps)
  private readonly _tools: ToolRegistry;
  private readonly _resources: ResourceRegistry;
  private readonly _prompts: PromptRegistry;
  private readonly _plugins: EmptyPluginRegistry;
  private readonly _adapters: EmptyAdapterRegistry;
  private readonly _skills: EmptySkillRegistry;

  // Connection state
  private isConnected = false;

  // Lazy loading state
  private capabilitiesLoaded = false;
  private readonly loading = new SharedRun<void>();

  /** The proxies of each person's lists, kept as long as the lists are. */
  private readonly personEntries = new WeakMap<McpRemoteCapabilities, RemoteEntries>();

  // Capability change subscription cleanup
  private _unsubscribeCapability?: () => void;

  // Registry tokens of the proxies registered by the last capability discovery
  private registeredProxies: { tools: Token[]; resources: Token[]; prompts: Token[] } = {
    tools: [],
    resources: [],
    prompts: [],
  };

  constructor(record: AppRecord, scopeProviders: ProviderRegistry) {
    super(record);
    this.id = appIdOf(this.metadata);
    this.scopeProviders = scopeProviders;

    // Create app owner reference
    this.appOwner = {
      kind: 'app',
      id: this.id,
      ref: this.token,
    };

    // Initialize capability cache with configurable TTL
    const cacheTTL = this.metadata.cacheTTL ?? 60000; // Default 60 seconds
    this.capabilityCache = new CapabilityCache({ defaultTTL: cacheTTL });

    // Initialize standard registries (empty initially - populated lazily)
    // `adopt: false`: these registries share the scope's providers, where they would otherwise
    // adopt every other remote app — and the scope would list that app's entries twice.
    this._tools = new ToolRegistry(this.scopeProviders, [], this.appOwner, { adopt: false });
    this._resources = new ResourceRegistry(this.scopeProviders, [], this.appOwner, { adopt: false });
    this._prompts = new PromptRegistry(this.scopeProviders, [], this.appOwner, { adopt: false });
    this._plugins = new EmptyPluginRegistry();
    this._adapters = new EmptyAdapterRegistry();
    this._skills = new EmptySkillRegistry();

    this.mcpClient = mcpClientServiceOf(this.scopeProviders.getActiveScope());

    this.ready = this.initialize();
  }

  protected async initialize(): Promise<void> {
    const logger = this.scopeProviders.getActiveScope().logger;
    logger.info(`Initializing remote app: ${this.id} (${shownAddress(this.metadata.url)})`);

    try {
      // Wait for registries to be ready
      await Promise.all([this._tools.ready, this._resources.ready, this._prompts.ready]);

      await this.mcpClient.connect(
        buildRemoteConnectRequest({
          appId: this.id,
          name: this.metadata.name,
          url: this.metadata.url,
          transportType: this.mapUrlTypeToTransportType(this.metadata.urlType),
          transportOptions: this.metadata.transportOptions,
          remoteAuth: this.metadata.remoteAuth,
          client: this.metadata.client,
          namespace: this.metadata.namespace,
          refreshInterval: this.metadata.refreshInterval ?? 0,
          signInProofs: providerSignInProofs(this.scopeProviders.getActiveScope()),
        }),
      );
      this.isConnected = true;

      // Subscribe to capability changes
      this._unsubscribeCapability = this.mcpClient.onCapabilityChange((event) => {
        if (event.appId === this.id) {
          logger.info(`Remote capabilities changed for ${this.id}: ${event.kind}`);
          // Invalidate cache and trigger reload on next access
          this.capabilityCache.invalidate(this.id);
          this.capabilitiesLoaded = false;
        }
      });

      logger.info(`Remote app ${this.id} connected. Capabilities will be loaded lazily.`);
    } catch (error) {
      logger.error(`Failed to initialize remote app ${this.id}: ${(error as Error).message}`);
      throw error;
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // LAZY CAPABILITY LOADING
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Ensure capabilities are loaded, using cache if available.
   * This is called lazily when tools/resources/prompts are accessed. Every caller is served what it finds, so it runs
   * outside the request that needs it first.
   */
  async ensureCapabilitiesLoaded(): Promise<void> {
    // Its lists are each person's own (`entriesFor`)
    if (this.signsInPeople) return;
    // Check if already loaded and cache is valid
    if (this.capabilitiesLoaded && !this.capabilityCache.isExpired(this.id)) {
      return;
    }

    await this.loading.join(async () => {
      await this.discoverAndRegisterCapabilities();
      this.capabilitiesLoaded = true;
    });
  }

  /** Whether people sign in at the remote as themselves (`remoteAuth: { mode: 'enterprise' }`), so it lists per person. */
  get signsInPeople(): boolean {
    return this.metadata.remoteAuth?.mode === 'enterprise';
  }

  /** What such a remote lists for the person who calls. They hold no token: each call of one signs in its own caller. */
  async entriesFor(authInfo: Partial<AuthInfo> | undefined): Promise<RemoteEntries> {
    const capabilities = await this.mcpClient.capabilitiesFor(this.id, authInfo, this.metadata.cacheTTL ?? 60000);
    const built = this.personEntries.get(capabilities) ?? (await this.buildEntries(capabilities));
    this.personEntries.set(capabilities, built);
    return built;
  }

  /**
   * Force refresh capabilities from the remote server; those of a remote that lists per person at each person's next
   * request.
   */
  async refreshCapabilities(): Promise<void> {
    this.mcpClient.forgetCapabilitiesOfPeople(this.id);
    this.capabilityCache.invalidate(this.id);
    this.capabilitiesLoaded = false;
    await this.ensureCapabilitiesLoaded();
  }

  // ═══════════════════════════════════════════════════════════════════
  // PUBLIC API
  // ═══════════════════════════════════════════════════════════════════

  override get providers(): ProviderRegistryInterface {
    return this.scopeProviders;
  }

  override get adapters(): AdapterRegistryInterface {
    return this._adapters;
  }

  override get plugins(): PluginRegistryInterface {
    return this._plugins;
  }

  override get tools(): ToolRegistry {
    return this._tools;
  }

  override get resources(): ResourceRegistry {
    return this._resources;
  }

  override get prompts(): PromptRegistry {
    return this._prompts;
  }

  override get skills(): SkillRegistryInterface {
    return this._skills;
  }

  /**
   * Get the MCP client service for this remote app
   */
  getMcpClient(): McpClientService {
    return this.mcpClient;
  }

  /**
   * Check if this remote app is connected
   */
  getIsConnected(): boolean {
    return this.isConnected;
  }

  /**
   * Check if capabilities have been loaded
   */
  getCapabilitiesLoaded(): boolean {
    return this.capabilitiesLoaded;
  }

  /**
   * Get cache statistics
   */
  getCacheStats(): { totalEntries: number; activeEntries: number; expiredEntries: number } {
    return this.capabilityCache.getStats();
  }

  /**
   * Disconnect from the remote server
   */
  async disconnect(): Promise<void> {
    // Unsubscribe from capability changes
    if (this._unsubscribeCapability) {
      this._unsubscribeCapability();
      this._unsubscribeCapability = undefined;
    }

    if (this.isConnected) {
      await this.mcpClient.disconnect(this.id);
      this.isConnected = false;
      this.capabilitiesLoaded = false;
      this.capabilityCache.invalidate(this.id);
    }
  }

  /**
   * Reconnect to the remote server
   */
  async reconnect(): Promise<void> {
    await this.mcpClient.reconnect(this.id);
    this.isConnected = true;
    this.capabilitiesLoaded = false;
    this.capabilityCache.invalidate(this.id);
  }

  // ═══════════════════════════════════════════════════════════════════
  // PRIVATE METHODS
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Map urlType to transport type
   */
  private mapUrlTypeToTransportType(urlType: 'worker' | 'url' | 'npm' | 'esm'): McpTransportType {
    switch (urlType) {
      case 'url':
        return 'http';
      case 'worker':
        return 'worker';
      case 'npm':
        return 'npm';
      case 'esm':
        return 'esm';
      default:
        return 'http';
    }
  }

  /** A remote tool named like a local tool's alias or full name is left out, so that name keeps reaching the local tool. */
  private registerRemoteTool(instance: ToolEntry, logger: FrontMcpLogger): void {
    try {
      this._tools.registerToolInstance(instance);
    } catch (error) {
      if (!(error instanceof ToolAliasConflictError || error instanceof ToolNameCollisionError)) throw error;
      logger.warn(`Remote app ${this.id}: tool "${instance.name}" is not loaded. ${error.message}`);
    }
  }

  /** The proxies of everything a remote lists that the app's `filter` includes. They are in no registry yet. */
  private async buildEntries(capabilities: McpRemoteCapabilities): Promise<RemoteEntries> {
    const namespace = this.metadata.namespace || this.metadata.name;
    const filter = this.metadata.filter;
    const included = (kind: 'tools' | 'resources' | 'prompts') => (entry: { name: string }) =>
      isPrimitiveIncluded(entry.name, kind, filter);

    const tools = await Promise.all(
      capabilities.tools.filter(included('tools')).map(async (remoteTool) => {
        const instance = createRemoteToolInstance(
          remoteTool,
          this.mcpClient,
          this.id,
          this.scopeProviders,
          this.appOwner,
          namespace,
        );
        await instance.ready;
        return instance;
      }),
    );
    const resources = await Promise.all(
      [
        ...[...capabilities.resources, ...unlistedPagesOf(capabilities)]
          .filter(included('resources'))
          .map((remoteResource) =>
            createRemoteResourceInstance(
              remoteResource,
              this.mcpClient,
              this.id,
              this.scopeProviders,
              this.appOwner,
              namespace,
            ),
          ),
        ...capabilities.resourceTemplates
          .filter(included('resources'))
          .map((remoteTemplate) =>
            createRemoteResourceTemplateInstance(
              remoteTemplate,
              this.mcpClient,
              this.id,
              this.scopeProviders,
              this.appOwner,
              namespace,
            ),
          ),
      ].map(async (instance) => {
        await instance.ready;
        return instance;
      }),
    );
    const prompts = await Promise.all(
      capabilities.prompts.filter(included('prompts')).map(async (remotePrompt) => {
        const instance = createRemotePromptInstance(
          remotePrompt,
          this.mcpClient,
          this.id,
          this.scopeProviders,
          this.appOwner,
          namespace,
        );
        await instance.ready;
        return instance;
      }),
    );
    return { tools, resources, prompts };
  }

  /**
   * Discover remote capabilities and register them in standard registries.
   */
  private async discoverAndRegisterCapabilities(): Promise<void> {
    const logger = this.scopeProviders.getActiveScope().logger;

    // Try to use cached capabilities
    let capabilities = this.capabilityCache.get(this.id);

    if (!capabilities) {
      // Fetch from remote server
      logger.debug(`Fetching capabilities for remote app ${this.id}`);
      capabilities = await this.mcpClient.discoverCapabilities(this.id);

      // Cache the capabilities
      const cacheTTL = this.metadata.cacheTTL ?? 60000;
      this.capabilityCache.set(this.id, capabilities, cacheTTL);
    } else {
      logger.debug(`Using cached capabilities for remote app ${this.id}`);
    }

    // Build every proxy first, then swap them in synchronously: each discovery
    // creates fresh context classes (fresh registry tokens), so registering
    // without dropping the previous discovery's proxies listed every entry
    // once more each time the capability cache expired.
    const { tools, resources, prompts } = await this.buildEntries(capabilities);

    const previous = this.registeredProxies;
    for (const token of previous.tools) this._tools.unregisterToolInstance(token);
    for (const token of previous.resources) this._resources.unregisterResourceInstance(token);
    for (const token of previous.prompts) this._prompts.unregisterPromptInstance(token);

    for (const instance of tools) this.registerRemoteTool(instance, logger);
    for (const instance of resources) this._resources.registerResourceInstance(instance);
    for (const instance of prompts) this._prompts.registerPromptInstance(instance);

    this.registeredProxies = {
      tools: tools.map((instance) => instance.record.provide),
      resources: resources.map((instance) => instance.record.provide),
      prompts: prompts.map((instance) => instance.record.provide),
    };

    logger.info(
      `Remote app ${this.id} capabilities loaded: ${tools.length} tools, ` +
        `${resources.length} resources, ${prompts.length} prompts`,
    );
  }
}
