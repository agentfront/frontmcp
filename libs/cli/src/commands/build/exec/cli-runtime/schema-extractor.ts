/**
 * Build-time schema extraction.
 * After the server bundle is produced, boots a DirectClient via connect(),
 * extracts tool/resource/prompt schemas, and serializes them for CLI code generation.
 */

import { pathToFileURL } from 'url';

import { setBuildExtractFlags } from '../../build-extract-flags';
import { withStandInSecret } from '../../stand-in-secret';

export interface ExtractedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ExtractedResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface ExtractedResourceTemplate {
  uriTemplate: string;
  name: string;
  description?: string;
}

export interface ExtractedPrompt {
  name: string;
  description?: string;
  arguments?: Array<{
    name: string;
    description?: string;
    required?: boolean;
  }>;
}

export interface ExtractedJob {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  tags?: string[];
}

export interface ExtractedCapabilities {
  skills: boolean;
  jobs: boolean;
  workflows: boolean;
}

export interface ExtractedSkillAsset {
  skillName: string;
  baseDir?: string;
  instructionFile?: string;
  /** Mirrors `SkillAssetEntry.instructionContent`, set for inline and URL-sourced skills. */
  instructionContent?: string;
  resourceDirs?: {
    references?: string;
    examples?: string;
    scripts?: string;
    assets?: string;
  };
  /** Mirrors `SkillAssetEntry.description` so consumers can compose frontmatter. */
  description?: string;
  /** Mirrors `SkillAssetEntry.tags`. */
  tags?: string[];
  /** Mirrors `SkillAssetEntry.license`. */
  license?: string;
  /** Mirrors `SkillAssetEntry.bundleVersion`: set for a bundle skill, which the running server serves. */
  bundleVersion?: string;
}

/** A tool or `auth.ui` page, and the file it names. */
export interface ExtractedFileWidget {
  namedBy: string;
  source: { file: string };
}

export interface ExtractedSchema {
  tools: ExtractedTool[];
  resources: ExtractedResource[];
  resourceTemplates: ExtractedResourceTemplate[];
  prompts: ExtractedPrompt[];
  jobs: ExtractedJob[];
  capabilities: ExtractedCapabilities;
  skillAssets: ExtractedSkillAsset[];
  /** The server manifest `frontmcp build` writes, when the project's `@frontmcp/sdk` builds one. */
  manifest?: ExtractedManifest;
  /** The lint findings on {@link manifest}. */
  manifestFindings?: ManifestLintFinding[];
  /** Why no {@link manifest} was built. */
  manifestError?: string;
  /**
   * Server bind config extracted from `@FrontMcp({ http })` (or its
   * decorator-attached `__frontmcp:config` metadata). Used by the manifest
   * writer so the published manifest reflects the port the server will
   * actually listen on, not a hard-coded SDK default.
   */
  httpPort?: number;
  /** The tools' `{ file }` widgets and the `auth.ui` pages; unset where `whileBooted` read them, or the SDK names none. */
  fileWidgets?: ExtractedFileWidget[];
  /** `@FrontMcp({ http: { entryPath } })`: where the daemon of a `--target cli` build serves MCP. */
  httpEntryPath?: string;
}

/** The parts of the SDK's `ServerManifest` the CLI reads; the rest is written to the file as it is. */
export interface ExtractedManifest {
  manifestVersion: number;
  tools: Array<{ name: string; description?: string }>;
  skills: Array<{
    name: string;
    description: string;
    tags?: string[];
    license?: string;
    hidden?: boolean;
    tools: Array<{ name: string; purpose?: string }>;
    hash?: string;
  }>;
  [field: string]: unknown;
}

export interface ManifestLintFinding {
  rule: string;
  message: string;
}

interface ManifestSdk {
  buildManifest?: (config: unknown) => Promise<ExtractedManifest>;
  lintServerManifest?: (manifest: ExtractedManifest) => ManifestLintFinding[];
}

/** The manifest of the server and its lint, or why the installed SDK built none. */
async function extractManifest(
  sdk: ManifestSdk,
  configOrClass: unknown,
): Promise<Pick<ExtractedSchema, 'manifest' | 'manifestFindings' | 'manifestError'>> {
  if (typeof sdk.buildManifest !== 'function' || typeof sdk.lintServerManifest !== 'function') {
    return { manifestError: 'the installed @frontmcp/sdk does not build manifests; upgrade it' };
  }
  try {
    const manifest = await sdk.buildManifest(configOrClass);
    return { manifest, manifestFindings: sdk.lintServerManifest(manifest) };
  } catch (err) {
    return { manifestError: err instanceof Error ? err.message : String(err) };
  }
}

async function extractFileWidgets(configOrClass: unknown): Promise<ExtractedFileWidget[] | undefined> {
  const { listServerFiles } = require('@frontmcp/sdk') as {
    listServerFiles?: (config: unknown, root: string) => Promise<{ widgets: ExtractedFileWidget[] }>;
  };
  const files = await listServerFiles?.(configOrClass, '/').catch(() => undefined);
  return files?.widgets;
}

/**
 * Known system tool names injected by SDK features (jobs, workflows).
 *
 * Canonical names are snake_case per issue #408; hyphenated aliases are
 * kept transitionally so older built bundles continue to be recognized by
 * the schema extractor.
 */
export const SYSTEM_TOOL_NAMES = new Set([
  'list_jobs',
  'execute_job',
  'get_job_status',
  'cancel_job',
  'register_job',
  'update_job',
  'remove_job',
  'list_workflows',
  'execute_workflow',
  'get_workflow_status',
  'register_workflow',
  'update_workflow',
  'remove_workflow',
  // Legacy hyphen names — accepted for back-compat with previously built bundles.
  'list-jobs',
  'execute-job',
  'get-job-status',
  'register-job',
  'remove-job',
  'list-workflows',
  'execute-workflow',
  'get-workflow-status',
  'register-workflow',
  'remove-workflow',
]);

/**
 * Extract schemas from a compiled server bundle.
 * Requires the bundle to export a FrontMcp-decorated class as default export
 * or a config object usable by connect(). `whileBooted` reads more of the server before it is closed; `stopped` says
 * that nobody waits for the server anymore.
 */
export async function extractSchemas(
  bundlePath: string,
  whileBooted?: (configOrClass: unknown) => Promise<void>,
  stopped?: AbortSignal,
): Promise<ExtractedSchema> {
  // Booting the server to read its metadata must not leave a log file in the
  // user's real ~/.frontmcp/logs on every build; LOGS_MAX=0 disables file logging.
  const prevLogsMax = process.env['FRONTMCP_LOGS_MAX'];
  process.env['FRONTMCP_LOGS_MAX'] = '0';
  try {
    return await extractSchemasFromBundle(bundlePath, whileBooted, stopped);
  } finally {
    if (prevLogsMax === undefined) {
      delete process.env['FRONTMCP_LOGS_MAX'];
    } else {
      process.env['FRONTMCP_LOGS_MAX'] = prevLogsMax;
    }
  }
}

async function extractSchemasFromBundle(
  bundlePath: string,
  whileBooted?: (configOrClass: unknown) => Promise<void>,
  stopped?: AbortSignal,
): Promise<ExtractedSchema> {
  // Suppress @FrontMcp() decorator bootstrap — we only need metadata, not a running server
  const restoreFlags = setBuildExtractFlags();

  let mod: Record<string, unknown>;
  try {
    mod = bundlePath.endsWith('.mjs') ? await import(pathToFileURL(bundlePath).href) : require(bundlePath);
  } finally {
    restoreFlags();
  }

  const configOrClass = mod.default || mod;

  // Use @frontmcp/sdk connect() to boot in-memory client
  let connect: (config: unknown, options?: { mode?: string }) => Promise<unknown>;
  // An SDK that builds manifests boots the server only to read it: no transport, no store, no log file
  let mode = 'cli';
  try {
    const sdk = require('@frontmcp/sdk');
    connect = sdk.connect || sdk.direct?.connect;
    if (typeof sdk.buildManifest === 'function') mode = 'manifest';
    if (!connect) {
      throw new Error('connect() not found in @frontmcp/sdk');
    }
  } catch {
    throw new Error(
      '@frontmcp/sdk is required for CLI schema extraction. Ensure it is installed.',
    );
  }

  const client = await withStandInSecret(() => connect(configOrClass, { mode }), stopped) as {
    listTools(): Promise<unknown>;
    listResources(): Promise<{ resources: Array<{ uri: string; name?: string; description?: string; mimeType?: string }> }>;
    listResourceTemplates?(): Promise<{ resourceTemplates: Array<{ uriTemplate: string; name?: string; description?: string }> }>;
    listPrompts(): Promise<{ prompts: Array<{ name: string; description?: string; arguments?: unknown[] }> }>;
    listJobs?(): Promise<{ jobs: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown>; tags?: string[] }>; count: number }>;
    collectSkillAssets?(): Promise<{
      entries: Array<{
        skillName: string;
        baseDir?: string;
        instructionFile?: string;
        instructionContent?: string;
        resources?: Record<string, string | undefined>;
        description?: string;
        tags?: string[];
        license?: string;
        bundleVersion?: string;
      }>;
    }>;
    close(): Promise<void>;
  };

  try {
    await whileBooted?.(configOrClass);

    // Before the lists: listing a remote app discovers its tools, which are the remote server's, not the source's
    const manifest = await extractManifest(require('@frontmcp/sdk') as ManifestSdk, configOrClass);

    const [toolsRaw, resourcesResult, promptsResult] = await Promise.all([
      client.listTools().catch(() => []),
      client.listResources().catch(() => ({ resources: [] })),
      client.listPrompts().catch(() => ({ prompts: [] })),
    ]);

    let resourceTemplates: ExtractedResourceTemplate[] = [];
    if (client.listResourceTemplates) {
      try {
        const templatesResult = await client.listResourceTemplates();
        resourceTemplates = (templatesResult.resourceTemplates || []).map((t) => ({
          uriTemplate: t.uriTemplate,
          name: t.name || t.uriTemplate,
          description: t.description,
        }));
      } catch {
        // Resource templates not supported
      }
    }

    // DirectClient.listTools() returns FormattedTools (array) directly,
    // not { tools: [...] } like the raw MCP client
    const toolsList = Array.isArray(toolsRaw)
      ? toolsRaw as Array<{ name: string; description?: string; inputSchema?: unknown }>
      : ((toolsRaw as { tools?: unknown[] })?.tools || []) as Array<{ name: string; description?: string; inputSchema?: unknown }>;

    const tools: ExtractedTool[] = toolsList.map((t) => ({
      name: t.name,
      description: t.description || '',
      inputSchema: (t.inputSchema as Record<string, unknown>) || { type: 'object', properties: {} },
    }));

    const resources: ExtractedResource[] = (resourcesResult.resources || []).map((r) => ({
      uri: r.uri,
      name: r.name || r.uri,
      description: r.description,
      mimeType: r.mimeType,
    }));

    const prompts: ExtractedPrompt[] = (promptsResult.prompts || []).map((p) => ({
      name: p.name,
      description: p.description,
      arguments: p.arguments as ExtractedPrompt['arguments'],
    }));

    const toolNameSet = new Set(tools.map((t) => t.name));
    // SEP-2640: skills are exposed under the singular `skill://` URI scheme.
    const hasSkillsResources = resourceTemplates.some(
      (rt) => rt.uriTemplate.startsWith('skill://'),
    );
    const capabilities: ExtractedCapabilities = {
      skills: hasSkillsResources,
      jobs:
        toolNameSet.has('execute_job') ||
        toolNameSet.has('get_job_status') ||
        toolNameSet.has('execute-job') ||
        toolNameSet.has('get-job-status'),
      workflows:
        toolNameSet.has('execute_workflow') ||
        toolNameSet.has('get_workflow_status') ||
        toolNameSet.has('execute-workflow') ||
        toolNameSet.has('get-workflow-status'),
    };

    // Extract job schemas if jobs capability is available
    let jobs: ExtractedJob[] = [];
    if (capabilities.jobs && client.listJobs) {
      try {
        const jobsResult = await client.listJobs();
        jobs = (jobsResult.jobs || []).map((j) => ({
          name: j.name,
          description: j.description,
          inputSchema: j.inputSchema,
          tags: j.tags,
        }));
      } catch {
        // Jobs listing not available at build time
      }
    }

    // Collect skill file assets for copying to dist
    let skillAssets: ExtractedSkillAsset[] = [];
    if (capabilities.skills && client.collectSkillAssets) {
      try {
        const manifest = await client.collectSkillAssets();
        skillAssets = manifest.entries.map((e) => ({
          skillName: e.skillName,
          baseDir: e.baseDir,
          instructionFile: e.instructionFile,
          instructionContent: e.instructionContent,
          resourceDirs: e.resources as ExtractedSkillAsset['resourceDirs'],
          description: e.description,
          tags: e.tags,
          license: e.license,
          bundleVersion: e.bundleVersion,
        }));
      } catch {
        // Skill asset collection not available
      }
    }

    // Extract http.port from the @FrontMcp() decorator metadata. Returns
    // undefined when the entry is a plain config object (no decorator) or
    // when no port was declared — caller falls back to its own default.
    let httpPort: number | undefined;
    let httpEntryPath: string | undefined;
    try {
      const sdk = require('@frontmcp/sdk') as { getDecoratorConfig?: (t: unknown) => Record<string, unknown> | undefined };
      const cfg = typeof sdk.getDecoratorConfig === 'function'
        ? sdk.getDecoratorConfig(configOrClass)
        : (configOrClass as Record<string, unknown> | undefined);
      const http = cfg?.['http'] as { port?: number } | undefined;
      if (http && typeof http.port === 'number') httpPort = http.port;
      const servedConfig = (cfg ?? configOrClass) as { http?: { entryPath?: unknown } } | undefined;
      if (typeof servedConfig?.http?.entryPath === 'string') httpEntryPath = servedConfig.http.entryPath;
    } catch {
      // best-effort — manifest writer will fall back to its own default
    }

    const fileWidgets = whileBooted ? undefined : await extractFileWidgets(configOrClass);

    return { tools, resources, resourceTemplates, prompts, jobs, capabilities, skillAssets, fileWidgets, httpPort, httpEntryPath, ...manifest };
  } finally {
    await client.close().catch(() => {});
  }
}
