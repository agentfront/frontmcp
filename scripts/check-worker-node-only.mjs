#!/usr/bin/env node
// Node-only modules in a Worker bundle (#1623), from the esbuild metafile `wrangler deploy --dry-run --metafile` writes.
// node scripts/check-worker-node-only.mjs <wrangler.toml> <meta.json>: lists each one with its import chain, exit 1 if any
import { readFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { chainTo, packageOfPath, reach } from './bench-footprint/lib.mjs';

// Packages that need Node itself: a host server, a native addon or binary, Node's sockets or its OpenTelemetry SDK
export const NODE_ONLY_PACKAGES = [
  '@frontmcp/host-express',
  '@frontmcp/storage-sqlite',
  '@hono/node-server',
  '@modelcontextprotocol/node',
  '@opentelemetry/sdk-node',
  'better-sqlite3',
  'esbuild',
  'express',
  'ioredis',
  'undici',
];

// wrangler's Node.js polyfills: their own imports are how nodejs_compat works, not the app's
const POLYFILL = /(^|[\\/])node_modules[\\/](unenv|@cloudflare[\\/]unenv-preset)[\\/]|_virtual_unenv/;

/** The `compatibility_date` and `compatibility_flags` of a wrangler.toml. */
export function compatibilityOf(toml) {
  const date = /^compatibility_date\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
  const flags = /^compatibility_flags\s*=\s*\[([^\]]*)\]/m.exec(toml)?.[1] ?? '';
  return { compatibilityDate: date, compatibilityFlags: [...flags.matchAll(/"([^"]+)"/g)].map((match) => match[1]) };
}

/** The Node built-ins workerd provides under nodejs_compat at this date and these flags: native, or unenv hybrids. */
export function supportedBuiltins(preset) {
  const native = preset.external.filter((name) => !name.startsWith('node:'));
  const hybrid = Object.entries(preset.alias)
    .filter(([name, target]) => !name.startsWith('node:') && target.startsWith('@cloudflare/unenv-preset/'))
    .map(([name]) => name);
  return new Set([...native, ...hybrid]);
}

/** Each Node-only module in the bundle, an unsupported built-in or a Node-only package, with its shortest import chain. */
export function nodeOnlyModules(meta, supported, nodeOnlyPackages = NODE_ONLY_PACKAGES) {
  const output = Object.values(meta.outputs).find((candidate) => candidate.entryPoint);
  const bundled = new Set(Object.keys(output.inputs));
  // Source imports include code tree shaking dropped: only an external the output imports, or a bundled target, counts
  const externals = new Set((output.imports ?? []).filter((record) => record.external).map((record) => record.path));
  const survives = (record) => (record.external ? externals.has(record.path) : bundled.has(record.path));
  const graph = new Map(
    [...bundled].map((file) => [
      file,
      (meta.inputs[file]?.imports ?? [])
        .map(({ path: imported }) => imported)
        .filter((imported) => bundled.has(imported)),
    ]),
  );
  const parents = reach(graph, output.entryPoint);
  const chainOf = (file) => (parents.has(file) ? chainTo(parents, file).map(shortName) : ['(injected by wrangler)']);
  const found = new Map();
  const add = (module, chain) => {
    if (!found.has(module) || chain.length < found.get(module).length) found.set(module, chain);
  };
  for (const file of bundled) {
    if (POLYFILL.test(file)) continue;
    const name = packageOfPath(file);
    if (name && nodeOnlyPackages.includes(name)) add(name, chainOf(file));
    for (const record of (meta.inputs[file]?.imports ?? []).filter(survives)) {
      const specifier = record.original ?? record.path;
      const bare = specifier.replace(/^node:/, '');
      if (isBuiltin(specifier) && !supported.has(bare)) {
        add(`node:${bare}`, [...chainOf(file), `node:${bare}`]);
      } else if (record.external && nodeOnlyPackages.includes(packageOfPath(`node_modules/${specifier}`))) {
        add(packageOfPath(`node_modules/${specifier}`), [...chainOf(file), `${specifier} (external)`]);
      }
    }
  }
  return [...found].sort(([left], [right]) => left.localeCompare(right)).map(([module, chain]) => ({ module, chain }));
}

/** A bundled file as `package/path` inside node_modules, or the app's own path. */
function shortName(file) {
  const at = file.lastIndexOf('node_modules/');
  return at === -1 ? file.replace(/^(\.\.\/)+/, '') : file.slice(at + 'node_modules/'.length);
}

export function formatOffenders(offenders) {
  return offenders.map(({ module, chain }) => `${module}\n  ${chain.join('\n  > ')}`).join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [config, metafile] = process.argv.slice(2);
  const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  // The preset of the workspace's wrangler, the one that bundled the Worker
  const fromWrangler = createRequire(createRequire(path.join(workspaceRoot, 'package.json')).resolve('wrangler'));
  const presetDir = path.dirname(fromWrangler.resolve('@cloudflare/unenv-preset/package.json'));
  const { getCloudflarePreset } = await import(pathToFileURL(path.join(presetDir, 'dist/index.mjs')).href);
  const supported = supportedBuiltins(getCloudflarePreset(compatibilityOf(readFileSync(config, 'utf8'))));
  const offenders = nodeOnlyModules(JSON.parse(readFileSync(metafile, 'utf8')), supported);
  if (offenders.length === 0) {
    console.log(`${metafile}: no Node-only module in the Worker bundle`);
  } else {
    console.error(
      `${metafile}: ${offenders.length} Node-only module(s) in the Worker bundle:\n${formatOffenders(offenders)}`,
    );
    process.exitCode = 1;
  }
}
