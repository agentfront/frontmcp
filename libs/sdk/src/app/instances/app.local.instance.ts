import { idFromString } from '@frontmcp/utils';

import AdapterRegistry from '../../adapter/adapter.registry';
import AgentRegistry from '../../agent/agent.registry';
import { AppEntry, FrontMcpLogger, type AppRecord, type LocalAppMetadata } from '../../common';
import { normalizeHooksFromProviders } from '../../hooks/hooks.utils';
import PluginRegistry, { type PluginScopeInfo } from '../../plugin/plugin.registry';
import PromptRegistry from '../../prompt/prompt.registry';
import { borrowProviders } from '../../provider/borrow-providers';
import ProviderRegistry from '../../provider/provider.registry';
import { refusePerEndpoint } from '../../provider/server-providers';
import ResourceRegistry from '../../resource/resource.registry';
import SkillRegistry from '../../skill/skill.registry';
import ToolRegistry from '../../tool/tool.registry';
import { withDiscoveredEntries } from '../discovered-entries';

export class AppLocalInstance extends AppEntry<LocalAppMetadata> {
  override readonly id: string;

  private scopeProviders: ProviderRegistry;
  private appProviders: ProviderRegistry;
  private appPlugins: PluginRegistry;
  private appAdapters: AdapterRegistry;
  private appTools: ToolRegistry;
  private appResources: ResourceRegistry;
  private appPrompts: PromptRegistry;
  private appAgents: AgentRegistry;
  private appSkills: SkillRegistry;
  private logger?: FrontMcpLogger;

  constructor(record: AppRecord, scopeProviders: ProviderRegistry) {
    super(record);
    this.scopeProviders = scopeProviders;
    this.id = this.metadata.id ?? idFromString(this.metadata.name);
    try {
      this.logger = scopeProviders.get(FrontMcpLogger)?.child('AppLocalInstance');
    } catch {
      // Logger not available yet
    }
    this.ready = this.initialize();
  }

  protected async initialize() {
    this.logger?.verbose(`Initializing app: ${this.metadata.name} (id: ${this.id})`);

    // `perEndpoint` is the server's: an app's providers already belong to its endpoint
    refusePerEndpoint(this.metadata.providers ?? [], `@App "${this.metadata.name}"`);
    // On a container, the app's own providers it built are used as they are
    const built = this.scopeProviders.container?.apps.get(this.token);
    this.appProviders = new ProviderRegistry(
      borrowProviders(this.metadata.providers ?? [], built, false),
      this.scopeProviders,
    );
    await this.appProviders.ready; // wait for providers to be ready

    const appOwner = {
      kind: 'app' as const,
      id: this.id,
      ref: this.token,
    };

    // Build scope info for plugin hook registration
    // This determines where plugin hooks are registered based on plugin's scope setting:
    // - scope='app' (default): hooks register to app's own scope
    // - scope='server': hooks register to parent scope (gateway-level)
    //
    // Note: When standalone is undefined, we treat it as standalone (true) for safety.
    // This ensures server-scoped plugins require explicit `standalone: false` to access parent scope.
    const isStandalone = this.metadata.standalone !== false;
    const scopeInfo: PluginScopeInfo = {
      ownScope: this.appProviders.getActiveScope(),
      parentScope: !isStandalone ? this.scopeProviders.getActiveScope() : undefined,
      isStandaloneApp: isStandalone,
    };
    // Before plugins load: providers a plugin exports are copied into this registry and hook through the plugin.
    const providerHooks = normalizeHooksFromProviders(this.appProviders).map((hook) => ({
      ...hook,
      metadata: { ...hook.metadata, owner: appOwner },
    }));
    if (providerHooks.length > 0) {
      await scopeInfo.ownScope.hooks.registerHooks(false, ...providerHooks);
    }

    this.appPlugins = new PluginRegistry(this.appProviders, this.metadata.plugins ?? [], appOwner, scopeInfo);
    await this.appPlugins.ready; // wait for plugins and it's providers/adapters/tools/resource/prompts to be ready
    this.logger?.verbose(`App ${this.metadata.name}: ${this.appPlugins.getPlugins().length} plugin(s) registered`);

    const appAdapters = new AdapterRegistry(this.appProviders, this.metadata.adapters ?? []);
    this.appAdapters = appAdapters;
    await appAdapters.ready;
    if (appAdapters.getAdapters().length > 0) scopeInfo.ownScope.onDispose(() => appAdapters.dispose());
    this.logger?.verbose(`App ${this.metadata.name}: ${this.appAdapters.getAdapters().length} adapter(s) found`);

    // Initialize tools FIRST to ensure they're available when skills validate tool references
    const entries = withDiscoveredEntries(this.metadata);
    this.appTools = new ToolRegistry(this.appProviders, entries.tools, appOwner);
    await this.appTools.ready;
    const toolNames = this.appTools.getTools(true).map((t) => t.metadata.name);
    this.logger?.verbose(
      `App ${this.metadata.name}: ${toolNames.length} tool(s) registered: [${toolNames.join(', ')}]`,
    );

    // Initialize remaining registries in parallel (skills can now access tools)
    this.appResources = new ResourceRegistry(this.appProviders, entries.resources, appOwner);
    this.appPrompts = new PromptRegistry(this.appProviders, entries.prompts, appOwner);
    this.appAgents = new AgentRegistry(this.appProviders, this.metadata.agents ?? [], appOwner);
    this.appSkills = new SkillRegistry(this.appProviders, this.metadata.skills ?? [], appOwner);

    await Promise.all([this.appResources.ready, this.appPrompts.ready, this.appAgents.ready, this.appSkills.ready]);
    this.logger?.verbose(
      `App ${this.metadata.name}: ${this.appResources.getResources().length} resource(s) registered`,
    );
    this.logger?.verbose(`App ${this.metadata.name}: ${this.appPrompts.getPrompts().length} prompt(s) registered`);

    // Emit a single info-level summary line with only non-zero counts
    const parts: string[] = [];
    const toolCount = this.appTools.getTools(true).length;
    const resourceCount = this.appResources.getResources().length;
    const promptCount = this.appPrompts.getPrompts().length;
    const adapterCount = this.appAdapters.getAdapters().length;
    const pluginCount = this.appPlugins.getPlugins().length;
    if (toolCount > 0) parts.push(`${toolCount} tool${toolCount !== 1 ? 's' : ''}`);
    if (resourceCount > 0) parts.push(`${resourceCount} resource${resourceCount !== 1 ? 's' : ''}`);
    if (promptCount > 0) parts.push(`${promptCount} prompt${promptCount !== 1 ? 's' : ''}`);
    if (adapterCount > 0) parts.push(`${adapterCount} adapter${adapterCount !== 1 ? 's' : ''}`);
    if (pluginCount > 0) parts.push(`${pluginCount} plugin${pluginCount !== 1 ? 's' : ''}`);
    this.logger?.info(`${this.metadata.name}: ${parts.length > 0 ? parts.join(', ') : 'no entries'}`);
  }

  get providers(): Readonly<ProviderRegistry> {
    return this.appProviders;
  }

  get adapters(): Readonly<AdapterRegistry> {
    return this.appAdapters;
  }

  get plugins(): Readonly<PluginRegistry> {
    return this.appPlugins;
  }

  get tools(): ToolRegistry {
    return this.appTools;
  }

  get resources(): ResourceRegistry {
    return this.appResources;
  }

  get prompts(): PromptRegistry {
    return this.appPrompts;
  }

  get agents(): Readonly<AgentRegistry> {
    return this.appAgents;
  }

  get skills(): Readonly<SkillRegistry> {
    return this.appSkills;
  }
}
