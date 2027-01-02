// file: libs/sdk/src/skill/skill.instance.ts

import {
  basename,
  dirname,
  fileExists,
  getCwd,
  pathJoin,
  pathResolve,
  readJSON,
  startSharedWork,
} from '@frontmcp/utils';

import {
  isUrlInstructions,
  normalizeToolRef,
  SkillContext,
  SkillEntry,
  SkillKind,
  type EntryOwnerRef,
  type ScopeEntry,
  type SkillRecord,
  type SkillToolRef,
} from '../common';
import { type SkillContent } from '../common/interfaces';
import { type SkillVisibility } from '../common/metadata/skill.metadata';
import type ProviderRegistry from '../provider/provider.registry';
import { skillFiles } from './skill-files';
import { buildSkillContent, loadInstructions, resolveExamples, resolveReferences } from './skill.utils';

/**
 * Extended SkillContent with additional metadata for caching.
 * These fields are useful for search but not part of the base SkillContent interface.
 */
interface CachedSkillContent extends SkillContent {
  tags?: string[];
  priority?: number;
  hideFromDiscovery?: boolean;
  visibility?: SkillVisibility;
  // Note: license, compatibility, specMetadata, allowedTools, resources
  // are already part of SkillContent and inherited automatically.
}

/**
 * Concrete implementation of a skill that can be loaded and searched.
 *
 * SkillInstance handles:
 * - Loading instructions from inline strings, files, or URLs
 * - Building full SkillContent for LLM consumption
 * - Caching loaded instructions for performance
 */
export class SkillInstance extends SkillEntry {
  /** The provider registry this skill is bound to */
  private readonly providersRef: ProviderRegistry;

  /** The scope this skill operates in */
  readonly scope: ScopeEntry;

  /** Cached instructions (loaded lazily) */
  private cachedInstructions?: string;

  /** Cached skill content (built lazily) */
  private cachedContent?: CachedSkillContent;

  /** The loads in progress, shared by concurrent callers and cleared when they settle */
  private instructionsLoading?: Promise<string>;
  private contentLoading?: Promise<CachedSkillContent>;

  /** Tags for search indexing */
  private readonly tags: string[];

  /** Priority for search ranking */
  private readonly priority: number;

  /** Whether skill is hidden from discovery */
  private readonly hidden: boolean;

  /** Visibility mode for skill discovery */
  private readonly skillVisibility: SkillVisibility;

  /** The `@Skill` class instance, created on first use when it overrides `loadInstructions()` or `build()` */
  private skillContext?: SkillContext;

  constructor(record: SkillRecord, providers: ProviderRegistry, owner: EntryOwnerRef) {
    super(record);
    this.owner = owner;
    this.providersRef = providers;

    // Set name and fullName
    this.name = record.metadata.id ?? record.metadata.name;
    this.fullName = `${this.owner.id}:${this.name}`;

    // Cache metadata properties for faster access
    this.tags = record.metadata.tags ?? [];
    this.priority = record.metadata.priority ?? 0;
    this.hidden = record.metadata.hideFromDiscovery ?? false;
    this.skillVisibility = record.metadata.visibility ?? 'both';

    // Get scope reference
    this.scope = this.providersRef.getActiveScope();

    // Start initialization
    this.ready = this.initialize();
  }

  protected async initialize(): Promise<void> {
    // Instructions are loaded on first use, which is more efficient for large skill sets
    if (!this.getPublishedDir() && !this.metadata.resources) return;
    const { warnHiddenFiles } = await import('./sep-2640/sep-2640.skill-entry.js');
    await warnHiddenFiles(this, this.scope.logger);
  }

  /**
   * Get a short description of the skill: the loaded content's, which a `build()` override may change,
   * else the decorator's. Every listing of the skill reads it here.
   */
  override getDescription(): string {
    return this.cachedContent?.description ?? this.metadata.description;
  }

  /**
   * Load the skill's instructions from the configured source.
   * Results are cached after the first load.
   */
  override async loadInstructions(): Promise<string> {
    if (this.cachedInstructions !== undefined) {
      return this.cachedInstructions;
    }
    this.instructionsLoading ??= startSharedWork(() => this.resolveInstructions()).finally(() => {
      this.instructionsLoading = undefined;
    });
    return this.instructionsLoading;
  }

  private async resolveInstructions(): Promise<string> {
    const context = this.overridingContext('loadInstructions');
    this.cachedInstructions = context ? await context.loadInstructions() : await this.readInstructions();
    return this.cachedInstructions;
  }

  /** The instructions the decorator metadata names: inline, a file, or a URL. */
  private async readInstructions(): Promise<string> {
    // Determine base path for file resolution
    let basePath: string | undefined;
    if (this.record.kind === SkillKind.FILE) {
      // For file-based skills, use the directory of the skill file
      const filePath = this.record.filePath;
      const lastSlash = filePath.lastIndexOf('/');
      basePath = lastSlash > 0 ? filePath.substring(0, lastSlash) : undefined;
    } else if (
      (this.record.kind === SkillKind.VALUE || this.record.kind === SkillKind.CLASS_TOKEN) &&
      this.record.callerDir
    ) {
      // For inline skills created via skill() and class-decorated skills,
      // use the caller's directory so that relative paths like
      // './docs/my-skill.md' resolve relative to the source file rather than cwd.
      basePath = this.record.callerDir;
    }

    // Load instructions from source
    try {
      const source = this.metadata.instructions;
      const egress = isUrlInstructions(source) ? this.scope.metadata.fetch?.egress : undefined;
      return await loadInstructions(source, basePath, egress);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        // In bundled/CLI environments, callerDir may resolve incorrectly.
        // Fall back to the build-time _skills/manifest.json which maps skill
        // names to their copied content files relative to the bundle directory.
        const resolved = await resolveFromSkillManifest(this.metadata.name);
        if (resolved) {
          return loadInstructions({ file: resolved }, undefined);
        }
      }
      throw err;
    }
  }

  /** Whether the `@Skill` class loads its text itself, with the providers of the app it is registered in. */
  loadsOwnContent(): boolean {
    return this.overrides('build') || this.overrides('loadInstructions');
  }

  private overrides(method: 'loadInstructions' | 'build'): boolean {
    if (this.record.kind !== SkillKind.CLASS_TOKEN) return false;
    const prototype = this.record.provide.prototype as Partial<SkillContext>;
    return typeof prototype[method] === 'function' && prototype[method] !== SkillContext.prototype[method];
  }

  /**
   * The `@Skill` class instance when it overrides `method`. Its `super.loadInstructions()` and
   * `super.build()` run this instance's own loading.
   */
  private overridingContext(method: 'loadInstructions' | 'build'): SkillContext | undefined {
    if (this.record.kind !== SkillKind.CLASS_TOKEN || !this.overrides(method)) return undefined;
    this.skillContext ??= new this.record.provide({
      metadata: this.metadata,
      providers: this.providersRef,
      logger: this.scope.logger,
      authInfo: {},
      defaults: { loadInstructions: () => this.readInstructions(), build: () => this.buildContent() },
    });
    return this.skillContext;
  }

  /**
   * Load the full skill content.
   * Results are cached after the first load.
   */
  /**
   * Resolve the base directory for this skill (for file/reference resolution).
   */
  getBaseDir(): string | undefined {
    if (this.record.kind === SkillKind.FILE) {
      return dirname(this.record.filePath) || undefined;
    }
    if ((this.record.kind === SkillKind.VALUE || this.record.kind === SkillKind.CLASS_TOKEN) && this.record.callerDir) {
      return this.record.callerDir;
    }
    return undefined;
  }

  /**
   * The directory whose files `skill://` serves as a whole: a skill directory's own (its record names its `SKILL.md`).
   * A skill declared in code or in another file has none, since its base directory is only where its relative paths
   * resolve; it serves the resource directories it declares.
   */
  getPublishedDir(): string | undefined {
    if (this.record.kind !== SkillKind.FILE || basename(this.record.filePath) !== 'SKILL.md') return undefined;
    return dirname(this.record.filePath) || undefined;
  }

  override async load(): Promise<SkillContent> {
    if (this.cachedContent !== undefined) {
      return this.cachedContent;
    }
    this.contentLoading ??= startSharedWork(() => this.resolveContent()).finally(() => {
      this.contentLoading = undefined;
    });
    return this.contentLoading;
  }

  private async resolveContent(): Promise<CachedSkillContent> {
    const context = this.overridingContext('build');
    const baseContent = context ? await context.build() : await this.buildContent();

    // Add additional metadata that's useful for search but not in base SkillContent
    this.cachedContent = {
      ...baseContent,
      tags: this.tags,
      priority: this.priority,
      hideFromDiscovery: this.hidden,
      visibility: this.skillVisibility,
    };

    return this.cachedContent;
  }

  /** The content the decorator metadata describes, with the instructions `loadInstructions()` resolves. */
  private async buildContent(): Promise<SkillContent> {
    const instructions = await this.loadInstructions();
    const baseDir = this.getBaseDir();

    const resolvedRefs = await loadResourceWithManifestFallback(
      this.metadata.resources?.references,
      baseDir,
      this.metadata.name,
      'references',
      resolveReferences,
    );

    const resolvedExs = await loadResourceWithManifestFallback(
      this.metadata.resources?.examples,
      baseDir,
      this.metadata.name,
      'examples',
      resolveExamples,
    );

    return buildSkillContent(this.metadata, instructions, resolvedRefs, resolvedExs);
  }

  /**
   * Get tool references with normalized format.
   */
  override getToolRefs(): SkillToolRef[] {
    const tools = this.metadata.tools;
    if (!tools) return [];
    return tools.map((t) => normalizeToolRef(t));
  }

  /**
   * Get tool names only.
   */
  override getToolNames(): string[] {
    return this.getToolRefs().map((t) => t.name);
  }

  /**
   * Get the skill's tags.
   */
  override getTags(): string[] {
    return this.tags;
  }

  /**
   * Check if the skill is hidden from discovery.
   */
  override isHidden(): boolean {
    return this.hidden;
  }

  /**
   * Get the skill's priority for search ranking.
   */
  override getPriority(): number {
    return this.priority;
  }

  /**
   * Get the provider registry.
   */
  get providers(): ProviderRegistry {
    return this.providersRef;
  }

  /**
   * Clear cached content (useful for hot-reload scenarios).
   */
  clearCache(): void {
    this.cachedInstructions = undefined;
    this.cachedContent = undefined;
  }

  /**
   * Create a SkillContent from metadata without async loading.
   * Returns cached content if available, builds from inline instructions,
   * or returns undefined if instructions require async loading.
   *
   * @returns SkillContent if available synchronously, undefined otherwise
   */
  getContentSync(): SkillContent | undefined {
    if (this.cachedContent) {
      return this.cachedContent;
    }

    // Only works with inline instructions that no override of the @Skill class replaces
    if (
      typeof this.metadata.instructions === 'string' &&
      !this.overridingContext('loadInstructions') &&
      !this.overridingContext('build')
    ) {
      return buildSkillContent(this.metadata, this.metadata.instructions);
    }

    // Can't load synchronously
    return undefined;
  }
}

/**
 * Create a SkillInstance from a SkillRecord.
 *
 * @param record - The skill record
 * @param providers - Provider registry
 * @param owner - Owner reference
 * @returns A new SkillInstance
 */
export function createSkillInstance(
  record: SkillRecord,
  providers: ProviderRegistry,
  owner: EntryOwnerRef,
): SkillInstance {
  return new SkillInstance(record, providers, owner);
}

// ─── Build-time skill manifest resolution ──────────────────────────────────

type SkillManifestEntry = {
  instructions?: string;
  references?: string;
  examples?: string;
  scripts?: string;
  assets?: string;
};

let skillManifestCache: Record<string, SkillManifestEntry> | null | undefined;

/**
 * Resolve the "main module directory" the build-time skill manifest is
 * relative to. Uses `@frontmcp/utils#getCwd` which is env-aware (Node
 * returns `process.cwd()`; browser/Worker builds return a sentinel that
 * makes the subsequent `fileExists` call short-circuit to "manifest not
 * found"). Returns undefined when no usable cwd is reachable.
 *
 * Lifted out of `resolveFromSkillManifest` so callers in V8 isolates
 * don't have to walk through the manifest-load path at all.
 */
function getSkillManifestMainDir(): string | undefined {
  try {
    const cwd = getCwd();
    return cwd && cwd.length > 0 ? cwd : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Try to load a skill resource (references or examples) from the given path,
 * falling back to the build-time manifest on ENOENT.
 */
async function loadResourceWithManifestFallback<T>(
  resourcePath: string | undefined,
  baseDir: string | undefined,
  skillName: string,
  resourceType: 'references' | 'examples' | 'scripts' | 'assets',
  loader: (dir: string) => Promise<T>,
): Promise<T | undefined> {
  if (!resourcePath) return undefined;

  let dir = resourcePath.startsWith('/') ? resourcePath : baseDir ? pathResolve(baseDir, resourcePath) : undefined;
  if (dir) {
    try {
      return await loader(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      dir = await resolveResourceFromManifest(skillName, resourceType);
      if (dir) return await loader(dir);
    }
  } else {
    dir = await resolveResourceFromManifest(skillName, resourceType);
    if (dir) return await loader(dir);
  }
  return undefined;
}

/**
 * Resolve a skill's instruction file path from the build-time `_skills/manifest.json`.
 *
 * During `frontmcp build -t cli`, skill content files are copied into a flat
 * `_skills/` directory with a manifest mapping skill names to their file paths.
 * This function reads that manifest at runtime to resolve paths that would
 * otherwise fail due to incorrect `callerDir` in bundled environments.
 *
 * @returns Absolute path to the instructions file, or undefined if not found.
 */
async function resolveFromSkillManifest(skillName: string): Promise<string | undefined> {
  if (skillFiles.projectDir) return undefined; // A bundle holds the files at their own paths
  if (skillManifestCache === null) return undefined; // Already tried, not found

  if (skillManifestCache === undefined) {
    // Resolve the project's "main dir" defensively — in V8 isolates this is
    // unavailable and we short-circuit to "not found" rather than throwing
    // `process is not defined` from a deep hot-path call.
    const mainDir = getSkillManifestMainDir();
    if (!mainDir) {
      skillManifestCache = null;
      return undefined;
    }

    try {
      const manifestPath = pathJoin(mainDir, '_skills', 'manifest.json');
      if (await fileExists(manifestPath)) {
        skillManifestCache = await readJSON(manifestPath);
      } else {
        skillManifestCache = null;
        return undefined;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        skillManifestCache = null;
        return undefined;
      }
      throw err;
    }
  }

  if (!skillManifestCache) return undefined;
  const entry = skillManifestCache[skillName];
  if (!entry?.instructions) return undefined;

  // Resolve again rather than caching `mainDir` — the cache lives at module
  // scope and could outlive a single tenant's working directory in
  // multi-tenant or hot-reload scenarios. Cheap to recompute.
  const mainDir = getSkillManifestMainDir();
  if (!mainDir) return undefined;
  return pathResolve(mainDir, entry.instructions);
}

/**
 * Resolve a skill's resource directory from the build-time manifest.
 * @returns Absolute path to the resource directory, or undefined if not found.
 */
export async function resolveResourceFromManifest(
  skillName: string,
  resourceType: 'references' | 'examples' | 'scripts' | 'assets',
): Promise<string | undefined> {
  // Ensure manifest is loaded
  await resolveFromSkillManifest(skillName);
  if (!skillManifestCache) return undefined;

  const entry = skillManifestCache[skillName];
  const relPath = entry?.[resourceType];
  if (!relPath) return undefined;

  // Reuse the shared, isolate-safe manifest-root resolver. The previous
  // `require.main?.filename ?? process.cwd()` form breaks under V8
  // isolates (no `require`) and bundlers that strip module metadata; the
  // helper above already routes through `@frontmcp/utils#getCwd()` and
  // gracefully returns undefined when no main can be inferred.
  const mainDir = getSkillManifestMainDir();
  if (!mainDir) return undefined;
  return pathResolve(mainDir, relPath);
}
