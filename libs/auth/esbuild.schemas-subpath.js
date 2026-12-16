// Bundles the modules of src/schemas.ts only into the ./schemas subpath: every other entry imports them from there (#948).
const path = require('node:path');
const { readFileSync } = require('node:fs');
const esbuild = require('esbuild');

const SCHEMAS_ENTRY = path.resolve('libs', 'auth', 'src', 'schemas.ts');
const SCHEMAS_SUBPATH = '@frontmcp/auth/schemas';
const STAR_EXPORT = /^export \* from '(\.[^']+)';$/gm;
const RESOLVING = { resolving: true };

async function schemaModulesOf(tsconfig) {
  // esbuild otherwise names inputs relative to the directory its service started in, not the current one
  const workingDir = process.cwd();
  const { metafile } = await esbuild.build({
    absWorkingDir: workingDir,
    entryPoints: [SCHEMAS_ENTRY],
    bundle: true,
    packages: 'external',
    platform: 'node',
    tsconfig,
    write: false,
    metafile: true,
    logLevel: 'silent',
  });
  const loaded = Object.keys(metafile.inputs).map((file) => path.resolve(workingDir, file));
  const starExported = [...readFileSync(SCHEMAS_ENTRY, 'utf8').matchAll(STAR_EXPORT)].map(([, specifier]) =>
    path.resolve(path.dirname(SCHEMAS_ENTRY), `${specifier}.ts`),
  );
  const unexported = loaded.filter((file) => file !== SCHEMAS_ENTRY && !starExported.includes(file));
  if (unexported.length > 0) {
    throw new Error(`${SCHEMAS_ENTRY} loads modules it doesn't export * from: ${unexported.join(', ')}`);
  }
  return new Set(loaded);
}

const schemasSubpath = {
  name: 'schemas-subpath',
  async setup(build) {
    const schemaModules = await schemaModulesOf(build.initialOptions.tsconfig);
    build.onResolve({ filter: /^\./ }, async (args) => {
      if (args.kind === 'entry-point' || args.pluginData === RESOLVING || schemaModules.has(args.importer)) {
        return undefined;
      }
      const resolved = await build.resolve(args.path, {
        kind: args.kind,
        importer: args.importer,
        resolveDir: args.resolveDir,
        pluginData: RESOLVING,
      });
      return schemaModules.has(resolved.path) ? { path: SCHEMAS_SUBPATH, external: true } : undefined;
    });
  },
};

module.exports = { schemasSubpath };
