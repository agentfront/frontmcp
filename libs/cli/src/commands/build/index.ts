import * as path from 'path';
import { type ParsedArgs } from '../../core/args';
import { c } from '../../core/colors';
import { ensureDir, fileExists, readFile, writeJSON } from '@frontmcp/utils';
import { fsp, resolveEntry } from '../../shared/fs';
import { runTsc, runTscOnFiles } from '../../shared/tsc';
import { cleanOutDir } from '../../shared/clean-out-dir';
import { BootTimeoutError } from '../skills/from-entry';
import { emitServerManifest, rememberHungBoot, useBootedSchema } from './server-manifest';
import { REQUIRED_DECORATOR_FIELDS } from '../../core/tsconfig';
import { ADAPTERS, composeAdapterSetup } from './adapters';
import { CLOUDFLARE_DOCS_URL } from './adapters/cloudflare';
import { haEnv } from '../../config/ha-env';
import { securityHeadersEnv } from '../../config/security-headers-env';
import { deploymentHttpPath, serverRuntimeEnv } from '../../config/deployment-env';
import { type AdapterBuildContext, type AdapterName } from './types';
import { bundleForServerless } from './bundler';
import { detectOptionalPeers } from './optional-peers';
import { resolveEmittedEntry } from '../../shared/emitted-entry';
import { buildEmittedAliases, readTsPathAliases } from '../../shared/tsconfig-aliases';
import { shipWidgetSources } from './copy-widgets';
import { BUNDLED_FILES_MODULE, bundleServerFiles, reportPackageFiles } from './worker-files';
import type { CliTargetConfig, ServerDefaults } from '../../config/frontmcp-config.types';
import {
  type DeploymentTarget,
  findDeployment,
  type FrontMcpConfigParsed,
  getDeploymentTargets,
  resolveConfig,
} from '../../config';
import { absolutizePathOptions, enterConfigRoot } from '../../config/project-root';

function isTsLike(p: string): boolean {
  return /\.tsx?$/i.test(p);
}

/**
 * Normalize an MCP entry path the way the server's web-fetch handler does, so
 * the build reports and compares the path a client actually has to request.
 */
function normalizeServedPath(entryPath: string): string {
  const withSlash = entryPath.startsWith('/') ? entryPath : `/${entryPath}`;
  let end = withSlash.length;
  while (end > 1 && withSlash.charCodeAt(end - 1) === 47) end--;
  return withSlash.slice(0, end);
}

/**
 * Generate adapter-specific entry point and config files.
 */
async function generateAdapterFiles(
  adapter: AdapterName,
  outDir: string,
  entryModule: string,
  cwd: string,
  deployment?: DeploymentTarget,
  context?: AdapterBuildContext,
  aliases: Record<string, string> = {},
): Promise<void> {
  const template = ADAPTERS[adapter];

  // Generate serverless setup file first (if adapter has one)
  // This file sets FRONTMCP_SERVERLESS=1 before any imports run
  const setupContent = composeAdapterSetup(adapter, context);
  if (setupContent !== undefined) {
    const setupPath = path.join(outDir, 'serverless-setup.js');
    await fsp.writeFile(setupPath, setupContent, 'utf8');
    console.log(c('green', `  Generated serverless setup at ${path.relative(cwd, setupPath)}`));
  }

  // Generate index.js entry point
  const mainModuleName = entryModule.replace(/\.tsx?$/, '.js');
  const entryContent = template.getEntryTemplate(`./${mainModuleName}`, deployment, context);

  // Skip if no entry template (e.g., node adapter)
  if (entryContent) {
    const entryPath = path.join(outDir, 'index.js');
    await fsp.writeFile(entryPath, entryContent, 'utf8');
    console.log(c('green', `  Generated ${adapter} entry at ${path.relative(cwd, entryPath)}`));

    // ESM adapters (vercel, lambda) emit `import` syntax in the entry. The
    // user's project may be `"type": "commonjs"`, in which case Node and
    // rspack treat the .js file as CJS and parsing fails on `import`.
    // Drop a sibling package.json with `"type": "module"` so the dist
    // directory is always interpreted correctly regardless of the parent.
    if (template.moduleFormat === 'esnext') {
      const pkgPath = path.join(outDir, 'package.json');
      await fsp.writeFile(pkgPath, JSON.stringify({ type: 'module' }, null, 2), 'utf8');
    }
  }

  // Bundle if adapter requires it (creates single CJS file for serverless)
  if (template.shouldBundle && template.bundleOutput) {
    console.log(c('cyan', `[build] Bundling for ${adapter}...`));
    const entryPath = path.join(outDir, 'index.js');
    await bundleForServerless(entryPath, outDir, template.bundleOutput, aliases);
    console.log(c('green', `  Created bundle: ${template.bundleOutput}`));

    // Run post-bundle hook if defined (e.g., create Build Output API structure)
    if (template.postBundle) {
      console.log(c('cyan', `[build] Creating ${adapter} deployment structure...`));
      await template.postBundle(outDir, cwd, template.bundleOutput);
      console.log(c('green', `  Created deployment output structure`));
    }
  }

  // Generate config file if adapter has one. By default we preserve an
  // existing user-edited file. Adapters that mark `alwaysWriteConfig` (e.g.,
  // cloudflare's wrangler.toml) overwrite it on every build so the
  // generated `main = ...` path always matches the actual build output —
  // see #374.
  if (template.getConfig && template.configFileName) {
    const configPath = path.join(cwd, template.configFileName);
    const exists = await fileExists(configPath);

    const writeContent = async (content: string | object): Promise<void> => {
      if (typeof content === 'string') {
        await fsp.writeFile(configPath, content, 'utf8');
      } else {
        await writeJSON(configPath, content);
      }
    };

    if (!exists) {
      await writeContent(template.getConfig(cwd, deployment, outDir));
      console.log(c('green', `  Generated ${template.configFileName}`));
    } else if (template.alwaysWriteConfig) {
      // #535 — an adapter that can reconcile rewrites only the keys it owns, so
      // `[vars]`, bindings, `[triggers]` and comments survive the build.
      if (template.mergeConfig) {
        const existing = await fsp.readFile(configPath, 'utf8');
        const merged = template.mergeConfig(existing, cwd, deployment, outDir);
        await writeContent(merged.content);
        for (const warning of merged.warnings) {
          console.log(c('yellow', `  ${warning}`));
        }
        console.log(c('green', `  Updated ${template.configFileName} (managed keys only)`));
      } else {
        await writeContent(template.getConfig(cwd, deployment, outDir));
        console.log(c('green', `  Updated ${template.configFileName} (build output reference)`));
      }
    } else {
      console.log(c('yellow', `  ${template.configFileName} already exists (skipping)`));
    }
  }
}

/** Bundles the files the server names for a platform without a file system; the module that holds them, if any. */
async function bundleFilesOf(cwd: string, entry: string, outDir: string): Promise<string | undefined> {
  const { compiledEntry, emittedEntryDir } = resolveEmittedEntry(outDir, entry);
  const bundled = await bundleServerFiles({
    cwd,
    entryDir: path.dirname(entry),
    emittedEntryDir,
    compiledEntry,
    outDir,
  });
  if (!bundled) return undefined;
  if (bundled.booted instanceof BootTimeoutError) rememberHungBoot(cwd, entry, bundled.booted);
  else useBootedSchema(outDir, bundled.booted);
  return bundled.isBundled ? BUNDLED_FILES_MODULE : undefined;
}

/** Map target names to internal adapter names. */
const TARGET_TO_ADAPTER: Record<string, AdapterName> = {
  'vercel': 'vercel',
  'lambda': 'lambda',
  'cloudflare': 'cloudflare',
  'distributed': 'distributed',
};

/**
 * Build the FrontMCP server for a specific deployment target.
 *
 * @example
 * ```bash
 * frontmcp build --target node          # Node.js server bundle
 * frontmcp build --target cli           # CLI with SEA binary
 * frontmcp build --target cli --js      # CLI without SEA
 * frontmcp build --target sdk           # Library (CJS+ESM+types)
 * frontmcp build --target browser       # Browser ESM bundle
 * frontmcp build --target vercel        # Vercel serverless
 * frontmcp build --target lambda        # AWS Lambda
 * frontmcp build --target cloudflare    # Cloudflare Workers
 * ```
 */
export async function runBuild(opts: ParsedArgs): Promise<void> {
  const invocationCwd = process.cwd();

  // Try loading frontmcp.config for multi-target support.
  //
  // #365 — `tryLoadFrontMcpConfig` differentiates between recoverable cases:
  //   - no config file present                          → returns undefined
  //   - config exists but doesn't match the new schema  → returns undefined
  //     (legacy top-level `cli`/`sea`/`esbuild` shape — picked up later by
  //     the exec-build's own `loadExecConfig`)
  // …and hard failures:
  //   - file exists but can't be parsed (TS syntax error, broken require)
  //     → the error propagates, no silent-default regression.
  //
  // The file is located like every other command: `--config <path>`, then the
  // `FRONTMCP_CONFIG` env var, then the nearest `frontmcp.config.*` walking up
  // from the cwd. The location is forwarded so the exec/mcpb builds read the
  // same file instead of searching the cwd again.
  const resolved = await resolveConfig({ cwd: invocationCwd, mode: 'build:ship', configPath: opts.config });
  const config: FrontMcpConfigParsed | undefined = resolved.config;
  opts = { ...opts, config: resolved.configPath ?? opts.config, configDir: resolved.configDir };

  // #679 — a config found above the cwd makes its folder the project root:
  // `entry`, `deployments[].outDir`, tsconfig.json and package.json resolve
  // from there. Paths typed on the command line keep meaning what was typed.
  const cwd = enterConfigRoot(resolved, invocationCwd);
  if (cwd !== invocationCwd) {
    opts = absolutizePathOptions(opts, ['entry', 'outDir', 'icon', 'mergeFrom'], invocationCwd);
    console.log(c('gray', `[build] project root: ${cwd} (frontmcp.config found above ${invocationCwd})`));
  }

  if (config?.discover) {
    const { syncDiscoveredForConfig } = await import('../discover/run-discover.js');
    await syncDiscoveredForConfig(cwd, config);
  }

  // If no -t flag and config has deployments, build all targets from config
  if (!opts.buildTarget && config && config.deployments.length > 0) {
    const targets = getDeploymentTargets(config);
    console.log(c('cyan', `[build] Building ${targets.length} target(s) from frontmcp.config: ${targets.join(', ')}`));

    for (const targetName of targets) {
      console.log(c('cyan', `\n[build] ═══ ${targetName} ═══`));
      await buildSingleTarget(targetName, opts, config);
    }
    return;
  }

  // Single target build (from -t flag or default 'node')
  const target = opts.buildTarget ?? 'node';
  await buildSingleTarget(target, opts, config);
}

/** What a deployment in `frontmcp.config` forwards to the exec build. */
interface ExecOverrides {
  cli?: CliTargetConfig;
  // #365 round-3 — without this, top-level `nodeVersion` declared in
  // `frontmcp.config.{ts,js}` was silently dropped because the legacy
  // `loadExecConfig` doesn't read .ts and the new-shape loader's result
  // wasn't forwarded into buildExec. The exec build's manifest emitter
  // shipped the SDK default (`>=22.0.0`) instead of the user's value.
  nodeVersion?: string;
  // #642 — `transport.http.path` reaches the exec/node runner as an env default.
  httpEntryPath?: string;
  // #680 — the deployment's `server` block (http, cookies, csp, headers) for the bundle banner.
  server?: ServerDefaults;
  // #680 — `deployments[].env`, carried as defaults by the artifact.
  env?: Record<string, string>;
}

/**
 * Build a single deployment target.
 * Merges per-target config (from frontmcp.config) with CLI opts.
 */
async function buildSingleTarget(
  target: string,
  opts: ParsedArgs,
  config?: FrontMcpConfigParsed,
): Promise<void> {
  const deployment:DeploymentTarget | undefined = config ? findDeployment(config, target) : undefined;

  // Resolve output directory: deployment.outDir > CLI --out-dir > dist/{target}
  const baseOutDir = path.resolve(process.cwd(), opts.outDir || 'dist');
  const targetOutDir = deployment?.outDir
    ? path.resolve(process.cwd(), deployment.outDir)
    : path.join(baseOutDir, target);

  // Merge entry from config if not provided via CLI
  const entry = opts.entry || config?.entry;
  const targetOpts = { ...opts, outDir: targetOutDir, entry };

  // #545 — clear the output directory first so `dist/` reflects only what the
  // current source set emits. Without it, deleting a source file left its
  // compiled output behind forever, where a stale import could still pull it
  // into the bundle. `--no-clean` keeps the previous incremental behaviour.
  if (opts.clean !== false) {
    await cleanOutDir(targetOutDir, process.cwd());
  }

  // #370: forward the cli deployment's `cli` block from the FrontMcp config
  // into the exec build so the manifest and the generated CLI reflect it. The
  // top-level `build` block reaches the exec build through `normalizeConfig`.
  const execOverrides: ExecOverrides = {
    cli: deployment?.target === 'cli' ? deployment.cli : undefined,
    nodeVersion: config?.nodeVersion,
    httpEntryPath: deploymentHttpPath(
      deployment && 'server' in deployment ? deployment.server : undefined,
      config?.transport?.http?.path,
    ),
    server: deployment && 'server' in deployment ? deployment.server : undefined,
    env: deployment?.env,
  };

  await runTargetBuild(target, targetOpts, opts, deployment, config, execOverrides);

  // Every target gets the manifest of the server it ships; `--no-manifest` skips it.
  if (opts.manifest !== false) {
    const cwd = process.cwd();
    const schema = await emitServerManifest({ cwd, entry, outDir: targetOutDir, strictLint: opts.strictLint });
    const adapter = TARGET_TO_ADAPTER[target];
    if (schema && adapter && ADAPTERS[adapter].bundlesServerFiles) await reportPackageFiles(cwd, schema);
  }
}

async function runTargetBuild(
  target: string,
  targetOpts: ParsedArgs,
  opts: ParsedArgs,
  deployment: DeploymentTarget | undefined,
  config: FrontMcpConfigParsed | undefined,
  execOverrides: ExecOverrides,
): Promise<void> {
  switch (target) {
    case 'cli': {
      const { buildExec } = await import('./exec/index.js');
      return buildExec({
        ...targetOpts,
        cli: true,
        sea: !opts.js,
        execOverrides,
      } as ParsedArgs & { cli: boolean; sea: boolean; execOverrides?: typeof execOverrides });
    }
    case 'node': {
      const { buildExec } = await import('./exec/index.js');
      return buildExec({
        ...targetOpts,
        execOverrides,
      } as ParsedArgs & { execOverrides?: typeof execOverrides });
    }
    case 'sdk': {
      const { buildSdk } = await import('./sdk/index.js');
      return buildSdk(targetOpts);
    }
    case 'browser': {
      const { buildBrowser } = await import('./browser/index.js');
      return buildBrowser(targetOpts);
    }
    case 'mcpb': {
      const { buildMcpb } = await import('./mcpb/index.js');
      return buildMcpb(targetOpts, config);
    }
    case 'vercel':
    case 'lambda':
    case 'cloudflare':
    case 'distributed': {
      const adapter = TARGET_TO_ADAPTER[target];
      return runAdapterBuild(targetOpts, adapter, deployment, config);
    }
    default:
      throw new Error(`Unknown build target: ${target}. Available: cli, node, sdk, browser, cloudflare, vercel, lambda, distributed, mcpb`);
  }
}

/**
 * Build using a deployment adapter (serverless platforms).
 */
async function runAdapterBuild(
  opts: ParsedArgs,
  adapter: AdapterName,
  deployment?: DeploymentTarget,
  config?: FrontMcpConfigParsed,
): Promise<void> {
  const cwd = process.cwd();
  const entry = await resolveEntry(cwd, opts.entry);
  const outDir = path.resolve(cwd, opts.outDir || 'dist');
  await ensureDir(outDir);

  const template = ADAPTERS[adapter];
  if (!template) {
    const available = Object.keys(ADAPTERS).join(', ');
    throw new Error(`Unknown adapter: ${adapter}. Available: ${available}`);
  }

  if (adapter === 'cloudflare') console.log(c('gray', `[build] Cloudflare Workers guide: ${CLOUDFLARE_DOCS_URL}`));

  // #375 — adapter-level pre-validation: read the entry's @FrontMcp() config
  // metadata and let the adapter reject incompatible features
  // (sqlite/redis on Workers, etc.) before emitting an unrunnable bundle.
  // `loadEntryDecoratorInfo` handles both compiled-JS and raw-TS entries
  // (TS goes through esbuild + Module._compile so we don't need a tsc pass)
  // AND scans the source AST for keys hidden behind env-gated ternaries —
  // round-2 made the env-gated case the headline #375 reproducer.
  const { loadEntryDecoratorInfo } = await import('./load-entry-config.js');
  const entryInfo = await loadEntryDecoratorInfo(entry);
  if (template.validate) {
    const { readEntryDecoratorStringLiteral } = await import('./decorator-source-scan.js');
    const configPath = template.configFileName ? path.join(cwd, template.configFileName) : undefined;
    const warnings = template.validate(entryInfo.decoratorConfig, {
      keysSeenInSource: entryInfo.keysSeenInSource,
      redisProviderInSource: await readEntryDecoratorStringLiteral(entry, ['redis', 'provider']),
      deployment,
      existingConfig: configPath && (await fileExists(configPath)) ? await readFile(configPath) : undefined,
      cwd,
    });
    for (const warning of warnings ?? []) {
      console.log(c('yellow', `  ${warning}`));
    }
  }

  // #539 — `transport.http.path` drives the CLI, `@FrontMcp({ http: { entryPath } })`
  // drives the server. Hand the former to the adapter as the server's default so a
  // project that only set the documented option gets a worker on the path the rest
  // of the toolchain (and the generated client URL) already points at.
  const server = deployment && 'server' in deployment ? deployment.server : undefined;
  // A deployment's own `server.http.entryPath` wins over the project-wide `transport.http.path` (#680).
  const transportHttpPath = deploymentHttpPath(server, config?.transport?.http?.path);
  const decoratorHttp = entryInfo.decoratorConfig?.['http'];
  const decoratorEntryPath =
    typeof decoratorHttp === 'object' && decoratorHttp !== null
      ? (decoratorHttp as Record<string, unknown>)['entryPath']
      : undefined;
  // The platform picks the listener of a serverless deployment; only `distributed` runs its own.
  const listens = adapter === 'distributed';
  if (!listens && (server?.http?.port !== undefined || server?.http?.socketPath)) {
    console.log(
      c(
        'yellow',
        `[build] server.http.port / server.http.socketPath do not apply to the ${adapter} target ` +
          `(the platform assigns the listener); they are ignored.`,
      ),
    );
  }
  const optionalPeers = detectOptionalPeers(entryInfo, cwd);
  for (const moduleName of optionalPeers.missing) {
    console.log(
      c(
        'yellow',
        `[build] The @FrontMcp config enables metrics or observability, which need ${moduleName}, ` +
          `but it is not installed. Install it: npm install ${moduleName}`,
      ),
    );
  }
  const context: AdapterBuildContext = {
    transportHttpPath,
    securityHeadersEnv: securityHeadersEnv(server),
    haEnv: haEnv(deployment && 'ha' in deployment ? deployment.ha : undefined),
    runtimeEnv: { ...serverRuntimeEnv(server, { listens }), ...deployment?.env },
    optionalPeers: optionalPeers.installed,
  };

  if (
    typeof decoratorEntryPath === 'string' &&
    transportHttpPath !== undefined &&
    normalizeServedPath(decoratorEntryPath) !== normalizeServedPath(transportHttpPath)
  ) {
    console.log(
      c(
        'yellow',
        `[build] transport.http.path is "${transportHttpPath}" but @FrontMcp({ http: { entryPath } }) is ` +
          `"${decoratorEntryPath}". The decorator wins at runtime — the server will serve ` +
          `${normalizeServedPath(decoratorEntryPath)}.`,
      ),
    );
  }

  const servedPath = normalizeServedPath(
    typeof decoratorEntryPath === 'string' ? decoratorEntryPath : (transportHttpPath ?? ''),
  );
  // #679 — when the entry could not be evaluated the decorator is unknown, and
  // it wins at runtime: say so instead of presenting the default as the path.
  if (entryInfo.loadError) {
    console.log(
      c(
        'yellow',
        `[build] could not read @FrontMcp metadata from ${path.relative(cwd, entry)} (${entryInfo.loadError}). ` +
          'Adapter checks and the served-path report below assume no http.entryPath in the decorator.',
      ),
    );
  }

  const moduleFormat = template.moduleFormat;

  console.log(`${c('cyan', '[build]')} entry: ${path.relative(cwd, entry)}`);
  console.log(`${c('cyan', '[build]')} outDir: ${path.relative(cwd, outDir)}`);
  console.log(`${c('cyan', '[build]')} target: ${adapter} (${moduleFormat})`);

  const tsconfigPath = path.join(cwd, 'tsconfig.json');
  const hasTsconfig = await fileExists(tsconfigPath);
  const args: string[] = [];

  if (hasTsconfig) {
    console.log(c('gray', `[build] tsconfig.json detected — compiling with project settings`));
    args.push('--project', tsconfigPath);
  } else {
    args.push('--rootDir', path.dirname(entry));
    if (!isTsLike(entry)) {
      args.push('--allowJs');
      console.log(c('yellow', '[build] Entry is not TypeScript; enabling --allowJs'));
    }
    args.push('--experimentalDecorators', '--emitDecoratorMetadata');
    args.push('--target', REQUIRED_DECORATOR_FIELDS.target);
  }

  args.push('--module', moduleFormat);
  // `--module esnext` defaults `moduleResolution` to `classic`, which can't
  // resolve bare specifiers like `@frontmcp/sdk` (package.json `exports`). Use
  // `bundler` resolution — it mirrors how wrangler/esbuild resolve the worker
  // bundle and keeps the ESM (Module Worker) target building. `commonjs`
  // already defaults to node resolution, so only the ESM path needs this.
  if (moduleFormat === 'esnext') {
    args.push('--moduleResolution', 'bundler');
  }
  args.push('--outDir', outDir);
  args.push('--skipLibCheck');

  await (hasTsconfig ? runTsc(args, { cwd }) : runTscOnFiles([entry], args, { cwd }));

  const { compiledEntry, emittedEntryDir } = resolveEmittedEntry(outDir, entry);
  if (template.bundlesServerFiles) {
    context.bundledFilesModule = await bundleFilesOf(cwd, entry, outDir);
  } else {
    // #649 — `.widget.tsx` / `.widget.jsx` FileSource widgets are read from disk when
    // the tool is called, and tsc never emits them. Ship them where each tool's
    // `__dirname` points: bundled adapters run from one file in outDir, the others
    // keep tsc's tree (rooted at the entry's directory, like the generated entry).
    await shipWidgetSources({
      srcRoot: path.dirname(entry),
      outDir: template.shouldBundle ? outDir : emittedEntryDir,
      layout: template.shouldBundle ? 'flat' : 'preserve',
      cwd,
      label: '[build]',
    });
  }

  if (adapter !== 'node') {
    console.log(c('cyan', `[build] Generating ${adapter} deployment files...`));
    const emittedEntry = path.relative(outDir, compiledEntry).split(path.sep).join('/');
    // `tsc` leaves tsconfig path aliases (`@scope/lib`) as bare imports; the bundler needs them pointed at the emitted output.
    const tsPaths = hasTsconfig ? readTsPathAliases(tsconfigPath, cwd) : undefined;
    const aliases = tsPaths ? buildEmittedAliases(tsPaths, path.dirname(entry), emittedEntryDir) : {};
    await generateAdapterFiles(adapter, outDir, emittedEntry, cwd, deployment, context, aliases);
  }

  console.log(c('green', 'Build completed.'));
  console.log(c('gray', `Output placed in ${path.relative(cwd, outDir)}`));
  // #539 — the served path was previously invisible until a client 404'd.
  console.log(
    c(
      'gray',
      entryInfo.loadError
        ? `Server will serve MCP at ${servedPath} unless @FrontMcp({ http: { entryPath } }) sets another path`
        : `Server will serve MCP at ${servedPath}`,
    ),
  );
}
