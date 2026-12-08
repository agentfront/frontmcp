// Zod as a CommonJS process loads it from @frontmcp/lazy-zod: one ASCII bundle in dist/zod.js (#951). Its locales index
// reads each locale but English from the zod package the first time it is read, instead of loading all 63, and the
// bundle is written as ASCII, so V8 keeps its source one byte per character. Schemas built with it and with the zod
// package compose: zod keeps its registry and config on globalThis and checks `instanceof` by traits.
const path = require('node:path');
const { copyFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const esbuild = require('esbuild');

const NAMESPACE = 'zod-locales';
const LOCALE_IMPORT = /var (\w+) = require\("\.\/([\w-]+)\.cjs"\);/g;
const LOCALE_EXPORT =
  /Object\.defineProperty\(exports, "(\w+)", \{ enumerable: true, get: function \(\) \{ return __importDefault\((\w+)\)\.default; \} \}\);/g;

/** The file of each locale zod's locales index exports, by export name. */
function localeFilesOf(indexSource) {
  const fileOfBinding = Object.fromEntries(
    [...indexSource.matchAll(LOCALE_IMPORT)].map(([, binding, file]) => [binding, file]),
  );
  const files = {};
  for (const [, name, binding] of indexSource.matchAll(LOCALE_EXPORT)) {
    if (!fileOfBinding[binding]) throw new Error(`zod's locales index exports ${name} from no file`);
    files[name] = fileOfBinding[binding];
  }
  if (Object.keys(files).length === 0 || files.en !== 'en')
    throw new Error("zod's locales index has an unknown layout");
  return files;
}

// Each locale a static require() of zod's `./v4/locales/*` export, so a bundler (rspack, webpack, esbuild) resolves it
function localesSource(files) {
  const cases = Object.entries(files)
    .filter(([name]) => name !== 'en')
    .map(
      ([name, file]) => `case ${JSON.stringify(name)}:return require(${JSON.stringify(`zod/v4/locales/${file}.cjs`)});`,
    )
    .join('');
  return `"use strict";
const defaultOf=(m)=>m&&m.__esModule?m.default:m;
const en=require("./en.cjs");
function load(name){switch(name){${cases}}}
Object.defineProperty(exports,"__esModule",{value:true});
for(const name of ${JSON.stringify(Object.keys(files))}){
  Object.defineProperty(exports,name,{enumerable:true,get:name==="en"?()=>defaultOf(en):()=>defaultOf(load(name))});
}`;
}

const lazyLocales = (localesDir, files) => ({
  name: 'zod-lazy-locales',
  setup(build) {
    build.onResolve({ filter: /locales\/index\.cjs$/ }, (args) =>
      path.resolve(args.resolveDir, args.path) === path.join(localesDir, 'index.cjs')
        ? { path: 'index', namespace: NAMESPACE }
        : undefined,
    );
    build.onResolve({ filter: /^zod\/v4\/locales\//, namespace: NAMESPACE }, (args) => ({
      path: args.path,
      external: true,
    }));
    build.onLoad({ filter: /.*/, namespace: NAMESPACE }, () => ({
      contents: localesSource(files),
      loader: 'js',
      resolveDir: localesDir,
    }));
  },
});

/** Writes dist/zod.js, with zod's license next to it. */
async function buildZod(outdir) {
  const zodDir = path.dirname(require.resolve('zod/package.json'));
  const localesDir = path.join(zodDir, 'v4', 'locales');
  const files = localeFilesOf(readFileSync(path.join(localesDir, 'index.cjs'), 'utf8'));
  mkdirSync(outdir, { recursive: true });
  await esbuild.build({
    stdin: { contents: 'module.exports=require("zod");', resolveDir: zodDir, loader: 'js', sourcefile: 'zod.js' },
    outfile: path.join(outdir, 'zod.js'),
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node24',
    minifyWhitespace: true,
    lineLimit: 200,
    charset: 'ascii',
    legalComments: 'none',
    banner: { js: `/* zod ${require('zod/package.json').version}, MIT, see zod.LICENSE */` },
    logLevel: 'warning',
    plugins: [lazyLocales(localesDir, files)],
  });
  copyFileSync(path.join(zodDir, 'LICENSE'), path.join(outdir, 'zod.LICENSE'));
  writeFileSync(path.join(outdir, 'zod.d.ts'), "export * from 'zod';\nexport { default } from 'zod';\n");
  mkdirSync(path.join(outdir, 'esm'), { recursive: true });
  writeFileSync(path.join(outdir, 'esm', 'zod.mjs'), "export * from 'zod';\nexport { default } from 'zod';\n");
}

/** Points the CommonJS build's `zod` imports at dist/zod.js. */
const bundledZod = {
  name: 'bundled-zod',
  setup(build) {
    build.onResolve({ filter: /^zod$/ }, () => ({ path: './zod.js', external: true }));
  },
};

module.exports = { bundledZod, buildZod, localeFilesOf };

if (require.main === module) {
  buildZod(path.resolve(process.argv[2] ?? 'libs/lazy-zod/dist')).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
