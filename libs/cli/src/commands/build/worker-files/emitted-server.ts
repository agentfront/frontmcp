import { existsSync } from 'fs';
import { builtinModules } from 'module';
import * as path from 'path';

import type { Plugin } from 'esbuild';

import { mkdtemp, readdir, readFile, rm, stat } from '@frontmcp/utils';

import { buildEmittedAliases, readTsPathAliases } from '../../../shared/tsconfig-aliases';
import { EXTRACT_BOOT_TIMEOUT_MS, withinBootTimeout } from '../../skills/from-entry';
import { loadTypeScript } from '../../upgrade/auto-fixes/typescript';
import { extractSchemas, type ExtractedSchema } from '../exec/cli-runtime/schema-extractor';
import { writeModuleLocation, type EmittedPathLookup } from './module-locations';
import { BOOT_FOLDER_PREFIX, BUNDLED_PROJECT_ROOT } from './project-files';

/** What a module that names such a file holds: `file:`, a resource folder, a skill folder's loader, or a `.tsx` path. */
const NAMES_FILES =
  /\b(file|references|examples|scripts|assets)['"]?\s*[:,}]|\b(skillDir|loadSkillDirectory)\b|\.[jt]sx['"`]/;

export interface EmittedServer {
  cwd: string;
  /** The folder of the entry's source, and the folder `tsc` wrote its modules to. */
  entryDir: string;
  emittedEntryDir: string;
  compiledEntry: string;
  outDir: string;
}

/** The compiled modules below `dir`, packages left out. */
async function modulesBelow(dir: string): Promise<string[]> {
  const modules: string[] = [];
  for (const name of await readdir(dir)) {
    const file = path.join(dir, name);
    if (name === 'node_modules') continue;
    if ((await stat(file)).isDirectory()) modules.push(...(await modulesBelow(file)));
    else if (/\.[cm]?js$/.test(name)) modules.push(file);
  }
  return modules;
}

/** The one alias TypeScript takes for an import: the exact one, else the one with the longest prefix. */
function aliasOf(specifier: string, aliases: Record<string, string>): string | undefined {
  const exact = `${specifier}$`;
  if (Object.hasOwn(aliases, exact)) return exact;
  const prefixes = Object.keys(aliases).filter((alias) => specifier.startsWith(`${alias}/`));
  return prefixes.sort((one, other) => other.length - one.length)[0];
}

/** What an import through one of the project's tsconfig path aliases means, for the modules of one folder. */
function emittedPathsFrom(folder: string, aliases: Record<string, string>): EmittedPathLookup | undefined {
  if (Object.keys(aliases).length === 0) return undefined;
  return (specifier) => {
    const alias = aliasOf(specifier, aliases);
    if (alias === undefined) return undefined;
    const file = path.join(aliases[alias], specifier.slice(alias.length));
    if (![file, `${file}.js`, path.join(file, 'index.js')].some((option) => existsSync(option))) return undefined;
    const relative = path.relative(folder, file).split(path.sep).join('/');
    return relative.startsWith('.') ? relative : `./${relative}`;
  };
}

/**
 * The project's compiled modules that read their location, with it written in; undefined when none names a file.
 * With a `drive`, as Windows has the location, whose URL functions refuse one without.
 */
export async function locatedModules(server: EmittedServer, drive?: string): Promise<Map<string, string> | undefined> {
  const { cwd, entryDir, emittedEntryDir, outDir } = server;
  const modules = new Map<string, string>();
  for (const file of await modulesBelow(outDir)) modules.set(file, await readFile(file));
  if (![...modules.values()].some((code) => NAMES_FILES.test(code))) return undefined;

  const ts = loadTypeScript(cwd);
  if (!ts) throw new Error('typescript is not installed in the project');
  const tsPaths = readTsPathAliases(path.join(cwd, 'tsconfig.json'), cwd);
  const aliases = tsPaths ? buildEmittedAliases(tsPaths, entryDir, emittedEntryDir) : {};
  const located = new Map<string, string>();
  for (const [file, code] of modules) {
    const source = path.relative(cwd, path.join(entryDir, path.relative(emittedEntryDir, file)));
    if (source.startsWith('..') || path.isAbsolute(source)) continue;
    const modulePath = `${BUNDLED_PROJECT_ROOT}/${source.split(path.sep).join('/')}`;
    const emittedPathOf = emittedPathsFrom(path.dirname(file), aliases);
    const locatedCode = writeModuleLocation(ts, code, modulePath, { emittedPathOf, drive });
    if (locatedCode !== code) located.set(file, locatedCode);
  }
  return located;
}

const RESOLVED = 'frontmcp-resolved';
const PACKAGE = 'frontmcp-package';

/** Gives the server's modules their written locations, and loads packages with `require()`, as the schema extractor does. */
function emittedServerPlugin(modules: ReadonlyMap<string, string>): Plugin {
  return {
    name: 'frontmcp-emitted-server',
    setup(build) {
      build.onLoad({ filter: /\.[cm]?js$/ }, ({ path: file }) => {
        const contents = modules.get(file);
        return contents === undefined ? undefined : { contents, loader: 'js' };
      });
      build.onResolve({ filter: /^[^./]/ }, async ({ path: name, kind, importer, namespace, resolveDir, pluginData }) => {
        if (pluginData === RESOLVED || kind === 'entry-point') return undefined;
        if (namespace === PACKAGE) return { path: name, external: true };
        // One copy of the SDK, whatever the project's tsconfig maps it to: the files are read through it
        if (name.startsWith('@frontmcp/')) return { path: name, namespace: PACKAGE };
        const resolved = await build.resolve(name, { kind, importer, resolveDir, pluginData: RESOLVED });
        const isPackage = resolved.external && !name.startsWith('node:') && !builtinModules.includes(name);
        return isPackage ? { path: name, namespace: PACKAGE } : resolved;
      });
      build.onLoad({ filter: /.*/, namespace: PACKAGE }, ({ path: name }) => ({
        contents: `module.exports = require(${JSON.stringify(name)});`,
        loader: 'js',
      }));
    },
  };
}

/** Boots the compiled server once, only to read it: its schema, and what `whileBooted` reads of it. */
export async function readEmittedServer(
  server: EmittedServer,
  modules: ReadonlyMap<string, string>,
  whileBooted: (configOrClass: unknown) => Promise<void>,
): Promise<ExtractedSchema> {
  const tempDir = await mkdtemp(path.join(server.cwd, BOOT_FOLDER_PREFIX));
  const bundlePath = path.join(tempDir, 'entry.mjs');
  try {
    const esbuild = require('esbuild') as typeof import('esbuild');
    await esbuild.build({
      entryPoints: [server.compiledEntry],
      bundle: true,
      outfile: bundlePath,
      platform: 'node',
      format: 'esm',
      target: 'es2022',
      packages: 'external',
      sourcemap: 'inline',
      logLevel: 'silent',
      absWorkingDir: server.cwd,
      banner: {
        js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
      },
      plugins: [emittedServerPlugin(modules)],
    });
    return await withinBootTimeout(
      (stopped) => extractSchemas(bundlePath, whileBooted, stopped),
      EXTRACT_BOOT_TIMEOUT_MS,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
