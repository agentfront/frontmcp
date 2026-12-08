// Guards the builds that let a browser bundler use the browser variants the @frontmcp packages
// declare in their `imports` maps (#681).
//
// A `#` subpath import that the package's own esbuild build resolves is baked to its default
// (Node) variant: @frontmcp/protocol shipped the stdio client (cross-spawn → `process.platform`
// at load) and @frontmcp/utils the Node runtime-context (`process.platform`) inside their ESM
// bundles, so a plain Vite app died at load. A split must stay external, with each variant built
// as its own entry point, so the consumer's bundler picks the variant. The SDK's own splits
// (`#node-http-host`, `#sse-transport`) wrap SDK internals, so it instead ships a browser-conditioned
// bundle (`dist/browser`) exposed through a `browser` export condition.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => JSON.parse(readFileSync(path.join(repoRoot, rel), 'utf8'));

const require = createRequire(import.meta.url);

/** The esbuild options of a build target: inline, or in the `esbuildConfig` module it names. */
function esbuildOptionsOf(options) {
  return options.esbuildConfig ? require(path.join(repoRoot, options.esbuildConfig)) : (options.esbuildOptions ?? {});
}

/** Whether esbuild leaves `specifier` external: named, under a `prefix/*` pattern, or a package whose subpath it is. */
function isExternal(external, specifier) {
  return external.some(
    (entry) =>
      entry === specifier ||
      (entry.endsWith('/*') && specifier.startsWith(entry.slice(0, -1))) ||
      (!entry.startsWith('#') && specifier.startsWith(`${entry}/`)),
  );
}

const variantFilesOf = (variants) =>
  typeof variants === 'string' ? [variants] : Object.values(variants).flatMap((value) => variantFilesOf(value));

for (const pkgDir of ['libs/utils', 'libs/protocol', 'plugins/plugin-codecall']) {
  const pkg = read(`${pkgDir}/package.json`);
  const project = read(`${pkgDir}/project.json`);

  for (const targetName of ['build-cjs', 'build-esm']) {
    test(`${pkgDir} ${targetName}: every subpath import stays external and each variant is built`, () => {
      const options = project.targets[targetName].options;
      const external = esbuildOptionsOf(options).external ?? [];
      const entries = new Set(options.additionalEntryPoints ?? []);
      for (const [specifier, variants] of Object.entries(pkg.imports ?? {})) {
        const files = new Set(variantFilesOf(variants));
        const sources = [...files].filter((file) => file.startsWith('./src/'));
        // A split onto other packages or prebuilt bundles (#mcp-sdk/*): its packages stay external instead
        const packages = [...files].filter((file) => !file.startsWith('./'));
        assert.ok(
          isExternal(external, specifier) ||
            (sources.length === 0 && packages.every((name) => isExternal(external, name))),
          `${specifier} must be external in ${targetName}`,
        );
        for (const file of sources) {
          const entry = path.posix.join(pkgDir, file.replace(/^\.\//, ''));
          assert.ok(entries.has(entry), `${entry} (${specifier}) must be an entry point of ${targetName}`);
        }
      }
    });
  }
}

function resolveExport(target, conditions) {
  if (typeof target === 'string') return target;
  if (!target || typeof target !== 'object') return undefined;
  for (const [condition, value] of Object.entries(target)) {
    if (condition !== 'default' && !conditions.includes(condition)) continue;
    const resolved = resolveExport(value, conditions);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

const SDK_RESOLUTIONS = [
  ['an ESM import in a browser bundler', ['import', 'module', 'browser'], './dist/browser/index.mjs'],
  ['a require() in a browser bundler', ['require', 'module', 'browser'], './dist/browser/index.mjs'],
  ['an ESM import without the module condition', ['import', 'browser'], './dist/browser/index.mjs'],
  ['a require() without the module condition', ['require', 'browser'], './dist/browser/index.cjs'],
  ['a require() in jest-environment-jsdom', ['require', 'node', 'browser'], './dist/browser/index.cjs'],
  ['a require() in Node', ['require', 'node'], './dist/index.js'],
  ['an ESM import in Node', ['import', 'node'], './dist/esm/index.mjs'],
];

for (const [consumer, conditions, expected] of SDK_RESOLUTIONS) {
  test(`libs/sdk: ${consumer} resolves ${expected}`, () => {
    assert.equal(resolveExport(read('libs/sdk/package.json').exports['.'], conditions), expected);
  });
}

test('libs/sdk: a browser bundler gets the browser-conditioned build', () => {
  const pkg = read('libs/sdk/package.json');
  const project = read('libs/sdk/project.json');
  const keys = Object.keys(pkg.exports['.']);

  assert.ok(keys.indexOf('browser') < keys.indexOf('require'), '"browser" must come before "require"');
  assert.ok(keys.indexOf('browser') < keys.indexOf('import'), '"browser" must come before "import"');

  const cjsBuild = project.targets['build-browser'];
  assert.equal(cjsBuild.options.outputPath, 'libs/sdk/dist/browser');
  assert.deepEqual(cjsBuild.options.format, ['cjs'], 'emits index.cjs, one bundle for a CommonJS require()');
  assert.deepEqual(cjsBuild.options.esbuildOptions.outExtension, { '.js': '.cjs' });
  assert.ok(cjsBuild.options.esbuildOptions.conditions.includes('browser'));
  assert.deepEqual(
    [...cjsBuild.options.esbuildOptions.external].sort(),
    [...project.targets['build-esm'].options.esbuildOptions.external, '@frontmcp/storage-sqlite'].sort(),
    'the browser bundle keeps the ESM bundle packages external, and @frontmcp/storage-sqlite, which only Node loads',
  );

  const esmBuild = project.targets['build-browser-esm'];
  assert.ok(esmBuild.dependsOn.includes('build-browser'), 'runs after the CJS build, which empties dist/browser');
  assert.match(
    esmBuild.options.command,
    /scripts\/build-browser-modules\.mjs libs\/sdk\/src\/index\.ts libs\/sdk\/dist\/browser /,
    'emits dist/browser/index.mjs, the entry of one module per source file',
  );

  const build = project.targets.build;
  assert.ok(build.dependsOn.includes('build-browser'));
  assert.ok(build.dependsOn.includes('build-browser-esm'));
  assert.ok(build.options.commands.some((cmd) => /inject-esm-require-banner\.js .*libs\/sdk\/dist\/browser/.test(cmd)));
});
