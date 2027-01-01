import { execFileSync } from 'node:child_process';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';

import { build, type Metafile, type Plugin } from 'esbuild';
import webpack from 'webpack';

import { mkdtemp, realpath, rm } from '@frontmcp/utils';

export const workspaceRoot = resolve(__dirname, '../../../../..');
export const fixtureDir = resolve(__dirname, '../../fixture');
export const OPTIONAL_PEERS = ['openai', '@anthropic-ai/sdk', '@upstash/redis'];

// The modules create() always loads with import(): the server
export const SERVER_MODULES = ['front-mcp/front-mcp.mjs'];
// With the fixtures' config create() also loads tasks, which are on by default
export const DEFAULT_CONFIG_MODULES = [...SERVER_MODULES, 'task/task-scope.runtime.mjs'];
const nodeBuiltins = new Set(builtinModules);

/** `file` relative to `root` with `/` separators, as esbuild's metafile and the patterns name inputs on every platform. */
function inputPath(root: string, file: string): string {
  return relative(root, file).split(sep).join(posix.sep);
}

export interface BrowserBundle {
  bytes: number;
  gzipBytes: number;
  entryInput: string;
  metafile: Metafile;
}

export interface ViteBuild {
  initialBytes: number;
  totalBytes: number;
  initialModules: string[];
}

/**
 * Leaves out what a page's bundler puts in chunks of their own, loaded on first use: the modules the SDK's, utils' and
 * auth's browser builds import with import(), except the SDK modules the config loads.
 */
function keepOnDemandModulesOut(
  sdkBrowserDist: string,
  libBrowserDists: readonly string[],
  loadedModules: readonly string[],
): Plugin {
  return {
    name: 'keep-on-demand-modules-out',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^\./ }, (args) => {
        if (args.kind !== 'dynamic-import') return undefined;
        if (libBrowserDists.some((dist) => args.importer.startsWith(dist))) return { path: args.path, external: true };
        if (!args.importer.startsWith(sdkBrowserDist)) return undefined;
        const target = inputPath(sdkBrowserDist, resolve(dirname(args.importer), args.path));
        return loadedModules.includes(target) ? undefined : { path: args.path, external: true };
      });
    },
  };
}

const stubNodeBuiltins: Plugin = {
  name: 'stub-node-builtins',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^[a-z0-9_:/]+$/ }, (args) =>
      args.path.startsWith('node:') || nodeBuiltins.has(args.path)
        ? { path: args.path, namespace: 'node-builtin' }
        : undefined,
    );
    pluginBuild.onLoad({ filter: /.*/, namespace: 'node-builtin' }, () => ({ contents: 'module.exports = {};' }));
  },
};

const externalNodeBuiltins: Plugin = {
  name: 'external-node-builtins',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^[a-z0-9_:/]+$/ }, (args) =>
      args.path.startsWith('node:') || nodeBuiltins.has(args.path) ? { path: args.path, external: true } : undefined,
    );
  },
};

function stubPeers(peers: readonly string[]): Plugin {
  return {
    name: 'stub-optional-peers',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /.*/ }, (args) =>
        peers.some((peer) => args.path === peer || args.path.startsWith(`${peer}/`))
          ? { path: args.path, namespace: 'missing-peer' }
          : undefined,
      );
      pluginBuild.onLoad({ filter: /.*/, namespace: 'missing-peer' }, (args) => ({
        contents: `throw new Error(${JSON.stringify(`${args.path} is not installed`)});`,
      }));
    },
  };
}

const stubOptionalPeers = stubPeers(OPTIONAL_PEERS);

/** An app's browser bundle of the entry from the built packages, without optional peers or on-demand modules but these SDK ones. */
export async function bundleForBrowser(entryFile: string, loadedModules: readonly string[]): Promise<BrowserBundle> {
  const sdkBrowserDist = await realpath(resolve(workspaceRoot, 'libs/sdk/dist/browser'));
  const libBrowserDists = await Promise.all(
    ['libs/utils/dist/browser', 'libs/auth/dist/browser'].map((dist) => realpath(resolve(workspaceRoot, dist))),
  );
  const result = await build({
    entryPoints: [entryFile],
    absWorkingDir: workspaceRoot,
    outdir: resolve(workspaceRoot, 'dist/bundle-size'),
    bundle: true,
    write: false,
    metafile: true,
    minify: true,
    format: 'esm',
    platform: 'browser',
    conditions: ['browser'],
    tsconfigRaw: {},
    logLevel: 'silent',
    plugins: [
      keepOnDemandModulesOut(sdkBrowserDist, libBrowserDists, loadedModules),
      stubNodeBuiltins,
      stubOptionalPeers,
    ],
  });
  const output = result.outputFiles.find((file) => file.path.endsWith('.js'));
  if (!output) throw new Error(`esbuild emitted no JavaScript for ${entryFile}`);
  return {
    bytes: output.contents.byteLength,
    gzipBytes: gzipSync(output.contents).byteLength,
    entryInput: inputPath(workspaceRoot, entryFile),
    metafile: result.metafile,
  };
}

/** A Vite app's production build of the entry, without optional peers: the bytes of its initial chunks and the modules they render. */
export async function bundleWithVite(entryFile: string): Promise<ViteBuild> {
  const root = await realpath(workspaceRoot);
  const outDir = await mkdtemp(join(tmpdir(), 'frontmcp-bundle-size-'));
  try {
    const output = execFileSync(
      process.execPath,
      [
        resolve(__dirname, 'vite-initial-chunk.mjs'),
        entryFile,
        outDir,
        resolve(fixtureDir, 'missing-peer.mjs'),
        ...OPTIONAL_PEERS,
      ],
      { encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production' } },
    );
    const build = JSON.parse(output) as ViteBuild;
    return { ...build, initialModules: build.initialModules.map((id) => inputPath(root, resolve(id))) };
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}

/**
 * A page's browser bundle of several entries that share chunks, from the built packages, written as ES modules Node can
 * run; `nodeRequire` gives each chunk the require() a CommonJS dependency (ioredis) loads Node's built-ins with, and
 * `conditions` are those of the packages' exports, for a runtime that names more than `browser`. The optional peers in
 * `installedPeers` are bundled, the others are missing.
 */
export async function bundleEntriesWithSharedChunks(
  entries: Record<string, string>,
  outdir: string,
  { nodeRequire = false, conditions = ['browser'], installedPeers = [] as string[] } = {},
): Promise<void> {
  await build({
    entryPoints: entries,
    absWorkingDir: workspaceRoot,
    outdir,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    splitting: true,
    minify: true,
    keepNames: true,
    format: 'esm',
    platform: 'browser',
    conditions,
    tsconfigRaw: {},
    banner: nodeRequire
      ? { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" }
      : undefined,
    logLevel: 'silent',
    plugins: [externalNodeBuiltins, stubPeers(OPTIONAL_PEERS.filter((peer) => !installedPeers.includes(peer)))],
  });
}

/**
 * A Worker's bundle of the entry from the built packages, as wrangler makes it: one file without shared chunks, written
 * as an ES module Node can run, with the require() that wrangler's nodejs_compat gives it.
 */
export async function bundleAsWorker(entryFile: string, outfile: string): Promise<void> {
  await build({
    entryPoints: [entryFile],
    absWorkingDir: workspaceRoot,
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['browser', 'module', 'main'],
    conditions: ['workerd', 'worker', 'browser'],
    tsconfigRaw: {},
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    logLevel: 'silent',
    plugins: [externalNodeBuiltins, stubOptionalPeers],
  });
}

/**
 * A page's (`target: 'web'`) or a browser Web Worker's (`target: 'webworker'`: the `worker` and `browser` conditions)
 * bundle of the entry from the built packages, as webpack 5 makes it with no Node fallbacks: one file, with optional
 * peers stubbed and the app's own `plugins` added. Returns its inputs.
 */
export async function bundleWithWebpack(
  target: 'web' | 'webworker',
  entryFile: string,
  outfile: string,
  plugins: NonNullable<webpack.Configuration['plugins']> = [],
): Promise<string[]> {
  const compiler = webpack({
    context: workspaceRoot,
    mode: 'production',
    target,
    entry: entryFile,
    output: { path: dirname(outfile), filename: basename(outfile) },
    resolve: {
      alias: Object.fromEntries(OPTIONAL_PEERS.map((peer) => [`${peer}$`, resolve(fixtureDir, 'missing-peer.mjs')])),
    },
    // Since webpack 5.113 its built-in TypeScript support follows tsconfig paths, which point
    // @frontmcp/* at the sources: the bundle is of the built packages.
    experiments: { typescript: false },
    optimization: { minimize: false, concatenateModules: false },
    plugins: [new webpack.optimize.LimitChunkCountPlugin({ maxChunks: 1 }), ...plugins],
  });
  const stats = await new Promise<webpack.Stats>((resolveStats, rejectStats) =>
    compiler.run((error, result) => (result ? resolveStats(result) : rejectStats(error))),
  );
  await new Promise((closed) => compiler.close(closed));
  if (stats.hasErrors()) throw new Error(stats.toString('errors-only'));
  return [...stats.compilation.modules].flatMap((module) =>
    module instanceof webpack.NormalModule ? [inputPath(workspaceRoot, module.resource)] : [],
  );
}

/** A browser Web Worker's bundle of the entry from the built packages, as esbuild makes it with `conditions: ['worker']`. Returns its inputs. */
export async function bundleWebWorkerWithEsbuild(entryFile: string, outfile: string): Promise<string[]> {
  const result = await build({
    entryPoints: [entryFile],
    absWorkingDir: workspaceRoot,
    outfile,
    bundle: true,
    metafile: true,
    format: 'esm',
    platform: 'browser',
    conditions: ['worker'],
    tsconfigRaw: {},
    logLevel: 'silent',
    plugins: [stubOptionalPeers],
  });
  return Object.keys(result.metafile.inputs);
}

/** The bytes each input contributes to the bundle, largest first. */
export function inputSizes(metafile: Metafile): Array<[input: string, bytes: number]> {
  const sizes = new Map<string, number>();
  for (const output of Object.values(metafile.outputs)) {
    for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
      if (bytesInOutput > 0) sizes.set(input, (sizes.get(input) ?? 0) + bytesInOutput);
    }
  }
  return [...sizes.entries()].sort((a, b) => b[1] - a[1]);
}

/** The inputs of each feature that made it into the bundle, by feature name. */
export function leakedFeatures(metafile: Metafile, features: Record<string, RegExp>): Map<string, string[]> {
  const leaks = new Map<string, string[]>();
  for (const [input] of inputSizes(metafile)) {
    for (const [feature, pattern] of Object.entries(features)) {
      if (pattern.test(input)) leaks.set(feature, [...(leaks.get(feature) ?? []), input]);
    }
  }
  return leaks;
}

/** The shortest chain of imports from the entry to an input through modules in the bundle, naming the import that caused a leak. */
export function importChain(metafile: Metafile, entryInput: string, target: string): string[] {
  const bundled = new Set(inputSizes(metafile).map(([input]) => input));
  const importedBy = new Map<string, string>([[entryInput, '']]);
  const queue = [entryInput];
  while (queue.length > 0 && !importedBy.has(target)) {
    const current = queue.shift() as string;
    for (const imported of metafile.inputs[current]?.imports ?? []) {
      if (imported.external || importedBy.has(imported.path) || !bundled.has(imported.path)) continue;
      importedBy.set(imported.path, current);
      queue.push(imported.path);
    }
  }
  const chain: string[] = [];
  for (let input = target; input; input = importedBy.get(input) ?? '') chain.unshift(input);
  return chain;
}
