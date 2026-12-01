import * as path from 'path';

import { fileExists, mkdtemp, rm } from '@frontmcp/utils';

import { setBuildExtractFlags } from '../commands/build/build-extract-flags';

export interface ListedTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export interface ListedEntry {
  name?: string;
  uri?: string;
  uriTemplate?: string;
  description?: string;
}

/** The parts of the SDK's `DirectClient` that `check` and `eval` use. */
export interface ProjectClient {
  listTools(): Promise<unknown>;
  listResources(): Promise<{ resources?: ListedEntry[] }>;
  listResourceTemplates(): Promise<{ resourceTemplates?: ListedEntry[] }>;
  listPrompts(): Promise<{ prompts?: ListedEntry[] }>;
  callTool(name: string, args?: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

/** The parts of the project's `@frontmcp/sdk` that `check` and `eval` use. */
export interface ProjectSdk {
  connect(config: unknown, options?: { mode?: 'full' | 'manifest' }): Promise<ProjectClient>;
  buildManifest?(config: unknown): Promise<{
    tools: Array<{ name: string; app?: string; owner: string; outputSchema?: Record<string, unknown> }>;
  }>;
  getDecoratorConfig?(config: unknown): Record<string, unknown> | undefined;
  FrontMcpInstance?: { createForManifest?(config: unknown): Promise<ManifestInstance> };
  OpenAIAdapter?: ProviderAdapterClass;
  AnthropicAdapter?: ProviderAdapterClass;
}

/** The SDK's `OpenAIAdapter` and `AnthropicAdapter`, which load the provider's own package on first use. */
export type ProviderAdapterClass = new (config: { model: string; apiKey: string }) => unknown;

export interface ManifestInstance {
  getScopes(): Array<{
    tools: {
      listAllInstances(): Array<{
        metadata: { id?: string; name: string; ui?: { template?: unknown; csp?: Record<string, unknown> } };
        getUnlistedOutputSchemaReason?(): string | undefined;
      }>;
    };
    dispose(): Promise<void>;
  }>;
}

export interface ProjectServer {
  sdk: ProjectSdk;
  /** The entry's default export: the `@FrontMcp()` class or its config object. */
  serverConfig: unknown;
  /** Loads a package the project's `@frontmcp/sdk` depends on, such as `js-yaml`. */
  requireFromSdk(id: string): unknown;
}

/** The folder of the package.json nearest above `entry`, whose node_modules the entry's imports resolve from. */
async function packageDirOf(entry: string, fallback: string): Promise<string> {
  for (let dir = path.dirname(entry); ; dir = path.dirname(dir)) {
    if (await fileExists(path.join(dir, 'package.json'))) return dir;
    if (path.dirname(dir) === dir) return fallback;
  }
}

/** Bundle `entry` the way `frontmcp build` reads it and load it without starting the server. */
export async function loadProjectServer(entry: string, cwd: string): Promise<ProjectServer> {
  const packageDir = await packageDirOf(entry, cwd);
  const tempDir = await mkdtemp(path.join(packageDir, '.frontmcp-load-'));
  const bundlePath = path.join(tempDir, 'entry.cjs');
  try {
    const esbuild = require('esbuild') as typeof import('esbuild');
    await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      outfile: bundlePath,
      platform: 'node',
      format: 'cjs',
      target: 'es2022',
      packages: 'external',
      sourcemap: 'inline',
      logLevel: 'silent',
      absWorkingDir: packageDir,
    });
    const restoreFlags = setBuildExtractFlags();
    try {
      const entryModule = require(bundlePath) as { default?: unknown };
      const bundleRequire = createRequire(bundlePath);
      const sdkPath = bundleRequire.resolve('@frontmcp/sdk');
      return {
        sdk: bundleRequire(sdkPath) as ProjectSdk,
        serverConfig: entryModule.default ?? entryModule,
        requireFromSdk: (id) => createRequire(sdkPath)(id),
      };
    } finally {
      restoreFlags();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** `DirectClient.listTools()` gives a raw client the MCP `Tool[]`. */
export async function listToolsOf(client: ProjectClient): Promise<ListedTool[]> {
  const listed = await client.listTools();
  return (Array.isArray(listed) ? listed : ((listed as { tools?: ListedTool[] }).tools ?? [])) as ListedTool[];
}

/** Booting a server to read it leaves no log file in ~/.frontmcp/logs. */
export function withoutLogFiles(): () => void {
  const previous = process.env['FRONTMCP_LOGS_MAX'];
  process.env['FRONTMCP_LOGS_MAX'] = '0';
  return () => {
    if (previous === undefined) delete process.env['FRONTMCP_LOGS_MAX'];
    else process.env['FRONTMCP_LOGS_MAX'] = previous;
  };
}

function createRequire(filePath: string): NodeJS.Require {
  return (require('module') as { createRequire: (p: string) => NodeJS.Require }).createRequire(filePath);
}
