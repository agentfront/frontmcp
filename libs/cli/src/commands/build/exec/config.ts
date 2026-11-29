/**
 * frontmcp.config.js/json schema and loader.
 */

import * as path from 'path';
import * as fs from 'fs';
import { z } from '@frontmcp/lazy-zod';
import type { BuildOptions } from '../../../config/frontmcp-config.types';
import { getSelfNodeRange } from '../../../core/version';
import type { SetupDefinition } from './setup';

export interface OAuthConfig {
  serverUrl?: string;
  clientId?: string;
  defaultScope?: string;
  portRange?: [number, number];
  defaultPort?: number;
  timeout?: number;
  nativeSignIn?: boolean;
  issuer?: string;
  resource?: string;
}

export interface CliConfig {
  enabled: boolean;
  outputDefault?: 'text' | 'json';
  authRequired?: boolean;
  description?: string;
  excludeTools?: string[];
  nativeDeps?: {
    brew?: string[];
    apt?: string[];
    npm?: string[];
  };
  oauth?: OAuthConfig;
}

export type ConfigBuildTarget = 'cli' | 'node' | 'sdk' | 'browser' | 'cloudflare' | 'vercel' | 'lambda' | 'distributed';

export interface FrontmcpExecConfig {
  name: string;
  version?: string;
  entry?: string;
  /** Build target. When set, takes precedence over cli.enabled / sea.enabled. */
  target?: ConfigBuildTarget;
  storage?: {
    type: 'sqlite' | 'redis' | 'none';
    required?: boolean;
  };
  network?: {
    defaultPort?: number;
    supportsSocket?: boolean;
  };
  dependencies?: {
    system?: string[];
    nativeAddons?: string[];
  };
  nodeVersion?: string;
  /** MCP HTTP mount path from `transport.http.path`; exported as FRONTMCP_HTTP_ENTRY_PATH by the runner (#642). */
  httpEntryPath?: string;
  esbuild?: {
    external?: string[];
    define?: Record<string, string>;
    target?: string;
    minify?: boolean;
  };
  setup?: SetupDefinition;
  cli?: CliConfig;
  sea?: {
    enabled?: boolean;
  };
  /** `build` block of the `deployments[]` config shape; `normalizeConfig` maps it onto the fields above. */
  build?: BuildOptions;
}

const CONFIG_FILENAMES = [
  // #365 round-3 — `.ts` is checked first so the user's typed config takes
  // priority over a stale `.js` left in the project. `.ts` loading routes
  // through the same esbuild path as the new-shape loader so it works under
  // `"type": "commonjs"` (Node's `require(.ts)` and `await import(.ts)` are
  // both unreliable here and were the root cause of #365 1.1.0–1.1.2-beta.1).
  'frontmcp.config.ts',
  'frontmcp.config.js',
  'frontmcp.config.json',
  'frontmcp.config.mjs',
  'frontmcp.config.cjs',
];

/** Where `loadExecConfig` looks for the config file. */
export interface ExecConfigSource {
  /** Explicit config file (`--config` / `FRONTMCP_CONFIG`); wins over `configDir`. */
  configPath?: string;
  /** Directory holding `frontmcp.config.*` when it was found above `cwd`. */
  configDir?: string;
}

async function loadExecConfigFile(configPath: string): Promise<FrontmcpExecConfig> {
  const filename = path.basename(configPath);
  if (filename.endsWith('.json')) {
    const content = fs.readFileSync(configPath, 'utf-8');
    return JSON.parse(content) as FrontmcpExecConfig;
  }
  if (filename.endsWith('.ts')) {
    // Delegate to the new loader's esbuild transpile so `.ts` configs
    // work under `"type": "commonjs"` projects. Hard-fails on parse error
    // (no silent default) — matches frontmcp-config.loader semantics.
    // tsc uses `--moduleResolution nodenext`, so the dynamic import
    // needs an explicit `.js` suffix that resolves to the compiled
    // output. The barrel (`../../../config/index.js`) re-exports
    // `loadFrontMcpConfigFromFile` from the loader module.
    const { loadFrontMcpConfigFromFile } = await import('../../../config/index.js');
    try {
      // The new-shape loader returns a parsed config — we only consume the
      // legacy-shape fields here. Fields that exist in both shapes
      // (name, version, entry, nodeVersion) carry through; new-shape-only
      // fields like `deployments` are ignored by this consumer.
      const newShape = await loadFrontMcpConfigFromFile(configPath);
      return newShape as unknown as FrontmcpExecConfig;
    } catch (err) {
      throw new Error(
        `Failed to load ${filename}: ${(err as Error).message}\n` +
          `If your config doesn't match the new schema (deployments[] etc.), ` +
          `rename it to .js or use the legacy module.exports shape.`,
        { cause: err },
      );
    }
  }
  // JS/MJS/CJS config — require it

  const mod = require(configPath);
  return (mod.default || mod) as FrontmcpExecConfig;
}

function readPackageJson(dir: string): { name?: string; version?: string; main?: string } | undefined {
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return undefined;
  return JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
}

/**
 * Load frontmcp.config.{ts,js,json,mjs,cjs}.
 *
 * The file comes from `source.configPath`, else from `source.configDir`, else
 * from `cwd`. A config that omits `version` inherits the project's
 * `package.json` version, so the bundle, manifest and archive names match what
 * the project publishes. Falls back to deriving a minimal config from
 * package.json when no config file exists.
 */
export async function loadExecConfig(cwd: string, source: ExecConfigSource = {}): Promise<FrontmcpExecConfig> {
  const configDir = source.configDir ?? cwd;

  if (source.configPath) {
    const configPath = path.isAbsolute(source.configPath) ? source.configPath : path.resolve(cwd, source.configPath);
    if (!fs.existsSync(configPath)) {
      throw new Error(`Config file not found: ${source.configPath}`);
    }
    const loaded = await loadExecConfigFile(configPath);
    return { ...loaded, version: loaded.version ?? readPackageJson(cwd)?.version };
  }

  for (const filename of CONFIG_FILENAMES) {
    const configPath = path.join(configDir, filename);
    if (fs.existsSync(configPath)) {
      const loaded = await loadExecConfigFile(configPath);
      return { ...loaded, version: loaded.version ?? readPackageJson(cwd)?.version };
    }
  }

  // Fallback: derive from package.json
  const pkg = readPackageJson(cwd);
  if (!pkg) {
    throw new Error(
      'No frontmcp.config.js/json found and no package.json. Create a frontmcp.config.js for build targets.',
    );
  }

  return {
    name: pkg.name?.replace(/^@[^/]+\//, '') || path.basename(cwd),
    version: pkg.version || '1.0.0',
    entry: pkg.main,
  };
}

/** An SEA binary resolves a bare `require()` against Node built-ins only, so it cannot load a native addon. */
export function assertNoNativeAddonsInSea(nativeAddons: string[], howToBuildWithoutSea: string): void {
  if (nativeAddons.length === 0) return;
  throw new Error(
    `An SEA binary can only load Node built-ins, so it cannot load the native addon(s) ${nativeAddons.join(', ')} ` +
      `(build.dependencies.nativeAddons). ${howToBuildWithoutSea}`,
  );
}

/** `cli.oauth` as the generated login takes it: a `.json` or `.js` config file reaches the build with no schema. */
function cliOAuthSchema() {
  const port = z.number().int().min(1).max(65_535);
  return z.object({
    serverUrl: z.string().optional(),
    clientId: z.string().optional(),
    defaultScope: z.string().optional(),
    portRange: z.tuple([port, port]).optional(),
    defaultPort: port.optional(),
    timeout: z.number().int().positive().optional(),
    nativeSignIn: z.boolean().optional(),
    issuer: z.string().optional(),
    resource: z.union([z.string(), z.array(z.string())]).optional(),
  });
}

function assertCliOAuth(oauth: unknown): void {
  if (oauth === undefined) return;
  const parsed = cliOAuthSchema().safeParse(oauth);
  if (parsed.success) return;
  const problems = parsed.error.issues.map((issue) => `cli.oauth.${issue.path.join('.')}: ${issue.message}`);
  throw new Error(`Invalid cli.oauth in the config: ${problems.join('; ')}`);
}

/** Validate config and return normalized version, mapping the `build` block onto the exec fields (`build` wins key by key). */
export function normalizeConfig(config: FrontmcpExecConfig): Required<
  Pick<FrontmcpExecConfig, 'name' | 'version' | 'nodeVersion'>
> &
  FrontmcpExecConfig {
  if (!config.name || !/^[a-zA-Z0-9._-]+$/.test(config.name)) {
    throw new Error(
      `Invalid app name: "${config.name}". Must be alphanumeric with .-_ only.`,
    );
  }
  assertCliOAuth(config.cli?.oauth);

  const build = config.build;
  return {
    ...config,
    name: config.name,
    version: config.version || '1.0.0',
    nodeVersion: config.nodeVersion || getSelfNodeRange(),
    esbuild: build?.esbuild ? { ...config.esbuild, ...build.esbuild } : config.esbuild,
    dependencies: build?.dependencies ? { ...config.dependencies, ...build.dependencies } : config.dependencies,
    storage: build?.storage ?? config.storage,
    network: build?.network ? { ...config.network, ...build.network } : config.network,
  };
}
