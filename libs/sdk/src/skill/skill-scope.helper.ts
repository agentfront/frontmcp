// file: libs/sdk/src/skill/skill-scope.helper.ts

/**
 * Helper for registering skill capabilities in scope.
 *
 * This module extracts skill-specific registration logic from
 * `scope.instance.ts` to maintain separation of concerns.
 *
 * Skill resources are registered exclusively under the SEP-2640
 * `skill://` URI scheme. The legacy plural `skills://` scheme has been
 * removed.
 *
 * @module skill/skill-scope.helper
 */

import type { FrontMcpLogger, PluginMetadata, PluginType } from '../common';
import type { ResourceType } from '../common/interfaces';
import type { SkillsConfigOptions } from '../common/types/options/skills-http';
import type FlowRegistry from '../flows/flow.registry';
import { normalizePlugin } from '../plugin/plugin.utils';
import type ProviderRegistry from '../provider/provider.registry';
import type ResourceRegistry from '../resource/resource.registry';
import { assertBearerKeysAddress, checkBearerAudience } from './auth/skill-http-auth';
import FilterSkillsFlow from './flows/filter-skills.flow';
import { registerSkillAuditWriter } from './skill-audit.helper';
import type SkillRegistry from './skill.registry';

/**
 * Options for registering skill capabilities.
 */
export interface SkillScopeRegistrationOptions {
  /** Skill registry containing registered skills */
  skillRegistry: SkillRegistry;
  /** Flow registry for registering skill flows */
  flowRegistry: FlowRegistry;
  /** Resource registry for registering skill resource templates */
  resourceRegistry: ResourceRegistry;
  /** Provider registry for dependency injection */
  providers: ProviderRegistry;
  /** Skills configuration from @FrontMcp metadata */
  skillsConfig?: SkillsConfigOptions;
  /** Logger instance for logging */
  logger: FrontMcpLogger;
  /**
   * A plugin registers skills at runtime (`@Plugin({ dynamicSkills: true })`): serve the skills
   * capability and methods even when no skill exists yet.
   */
  dynamicSkills?: boolean;
}

/** Whether a plugin, or a plugin it installs, declares `@Plugin({ dynamicSkills: true })`. */
function declaresDynamicSkills(metadata: PluginMetadata): boolean {
  return (
    metadata.dynamicSkills === true ||
    (metadata.plugins ?? []).some((plugin) => declaresDynamicSkills(normalizePlugin(plugin).metadata))
  );
}

/**
 * Whether any of these plugins registers skills at runtime (`@Plugin({ dynamicSkills: true })`),
 * counting the plugins they install.
 */
export function pluginsRegisterDynamicSkills(plugins: Iterable<PluginType>): boolean {
  for (const plugin of plugins) {
    if (declaresDynamicSkills(normalizePlugin(plugin).metadata)) return true;
  }
  return false;
}

/**
 * Register skill-related flows and resources in the scope.
 *
 * Handles:
 * - MCP flows for skill discovery/loading (SearchSkillsFlow, LoadSkillFlow, ListSkillsFlow, GetSkillFlow,
 *   ReadSkillDirectoryFlow) and the
 *   `skills:filter` flow every skill surface runs (FilterSkillsFlow)
 * - SEP-2640 conformant `skill://` resources unless disabled via
 *   `skillsConfig.mcpResources: false`
 * - HTTP flows (`/llm.txt`, `/llm_full.txt`, `/skills`) when
 *   `skillsConfig.enabled` is true
 *
 * @param options - Registration options
 *
 * @example
 * ```typescript
 * await registerSkillCapabilities({
 *   skillRegistry: this.scopeSkills,
 *   flowRegistry: this.scopeFlows,
 *   resourceRegistry: this.scopeResources,
 *   providers: this.scopeProviders,
 *   skillsConfig: this.metadata.skillsConfig,
 *   logger: this.logger,
 * });
 * ```
 */
export async function registerSkillCapabilities(options: SkillScopeRegistrationOptions): Promise<void> {
  const { skillRegistry, flowRegistry, providers, skillsConfig, logger, dynamicSkills } = options;

  // Register the skill audit writer first — registration is independent of
  // whether any skills are present at scope-init time. Plugins that mount
  // skills dynamically (e.g. plugin-skilled-openapi loading bundles after
  // boot) still need the writer wired up; gating on `hasAny()` would silently
  // disable audit logging in that scenario.
  registerSkillAuditWriter({ providers, audit: skillsConfig?.audit, logger });

  // Every skill surface runs this flow, including for skills a plugin registers after boot.
  await flowRegistry.registryFlows([FilterSkillsFlow]);

  // A plugin that registers skills at runtime (a skill bundle loaded after startup) needs the skills
  // surfaces before its first skill exists: a session opened before then would never get them.
  if (dynamicSkills) {
    skillRegistry.expectDynamicSkills();
  }

  if (skillsConfig?.externalProvider) {
    await skillsConfig.externalProvider.initialize();
    skillRegistry.setExternalProvider(skillsConfig.externalProvider);
  }

  // Early exit if the scope serves no skills
  if (!skillRegistry.servesSkills()) {
    return;
  }

  await serveSkillMethods(options);
}

/**
 * Register the skill methods (search and load), the `skill://` resources and the skills HTTP flows: for a scope that
 * serves skills from startup, or one whose first skill an app adds after it started (an ESM app's new version).
 */
export async function serveSkillMethods(options: Omit<SkillScopeRegistrationOptions, 'dynamicSkills'>): Promise<void> {
  const { skillRegistry, flowRegistry, resourceRegistry, providers, skillsConfig, logger } = options;

  // Always register MCP flows for skills
  const {
    GetSkillFlow,
    ListSkillsFlow,
    LlmFullTxtFlow,
    LlmTxtFlow,
    LoadSkillFlow,
    ReadSkillDirectoryFlow,
    SearchSkillsFlow,
    SkillsApiFlow,
  } = await import('./flows/index.js');
  await flowRegistry.registryFlows([
    SearchSkillsFlow,
    LoadSkillFlow,
    ListSkillsFlow,
    GetSkillFlow,
    ReadSkillDirectoryFlow,
  ]);

  // Register SEP-2640 `skill://` resources unless explicitly disabled.
  const shouldRegisterResources = skillsConfig?.mcpResources !== false;
  if (shouldRegisterResources) {
    await registerSep2640Resources({ resourceRegistry, logger });

    // SEP-2640 §Resource Metadata: each `skill://<skill-path>/SKILL.md`
    // SHOULD surface in `resources/list` with frontmatter-derived `name`
    // and `description`. The template alone covers `resources/read` but
    // doesn't enumerate; per-skill concrete records fill that gap, for
    // skills registered after startup too.
    const [{ registerPerSkillResources }, { resolveLastModifiedForSkill }] = await Promise.all([
      import('./sep-2640/sep-2640.per-skill.js'),
      import('./sep-2640/sep-2640.last-modified.js'),
    ]);
    await registerPerSkillResources({
      scope: providers.getActiveScope(),
      skillRegistry,
      resourceRegistry,
      logger,
      resolveLastModified: resolveLastModifiedForSkill,
      resourceAnnotations: skillsConfig?.resourceAnnotations,
    });
  } else {
    logger.verbose('SEP-2640 skill:// resources disabled via skillsConfig.mcpResources=false');
  }

  // Register HTTP flows if skillsConfig is enabled
  if (skillsConfig?.enabled) {
    assertBearerKeysAddress(skillsConfig);
    const audienceWarning = checkBearerAudience(skillsConfig, providers.getActiveScope());
    await flowRegistry.registryFlows([LlmTxtFlow, LlmFullTxtFlow, SkillsApiFlow]);
    logger.verbose('Registered skills HTTP flows (llm.txt, llm_full.txt, /skills API)');
    if (audienceWarning) logger.warn(audienceWarning);
  }
}

/**
 * Register SEP-2640 (Skills Extension) conformance resources:
 *   - `skill://{+skillPath}/SKILL.md`    — raw SKILL.md
 *   - `skill://{+skillPath}/{+filePath}` — generic sub-files
 *
 * Order matches `getSep2640Resources()` so the more-specific SKILL.md
 * template is registered before the generic file template.
 *
 * @internal
 */
async function registerSep2640Resources(options: {
  resourceRegistry: ResourceRegistry;
  logger: FrontMcpLogger;
}): Promise<void> {
  const { resourceRegistry, logger } = options;
  const { getSep2640Resources } = await import('./sep-2640/resources/index.js');
  const resources = getSep2640Resources();

  for (const ResourceClass of resources) {
    try {
      resourceRegistry.registerDynamicResource(ResourceClass as ResourceType);
      const resourceName = typeof ResourceClass === 'function' ? ResourceClass.name : 'unknown';
      logger.verbose(`Registered SEP-2640 resource: ${resourceName}`);
    } catch (error) {
      logger.warn(`Failed to register SEP-2640 resource: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
