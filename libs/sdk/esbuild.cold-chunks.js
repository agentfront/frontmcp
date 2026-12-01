// Moves the modules an entry reaches only through require() or import() into chunks/<name>.js, which it links to on first use.
const path = require('node:path');
const { readFileSync } = require('node:fs');
const esbuild = require('esbuild');

const NAMESPACE = 'cold-chunks';
const LOADED_KINDS = new Set(['import-statement', 'require-call', 'dynamic-import']);
const EXPORT_STAR = /^export \* from ['"]([^'"]+)['"]/gm;

const UNSAFE_IN_SOURCE = /[<>/\u2028\u2029]/g;
const unicodeEscape = (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
// A string literal for generated code: JSON quoting, with characters that could end a literal or a script escaped
const sourceLiteral = (value) => JSON.stringify(String(value)).replace(UNSAFE_IN_SOURCE, unicodeEscape);
const specifier = (modulePath) => sourceLiteral(`${NAMESPACE}:${modulePath}`);
const metafileKey = (absolutePath) => path.relative(process.cwd(), absolutePath).split(path.sep).join('/');
const moduleKey = (plan, file) => sourceLiteral(path.posix.relative(plan.sourceRoot, file));

function reachable(inputs, roots, followsKind) {
  const reached = new Set(roots);
  const pending = [...roots];
  while (pending.length > 0) {
    for (const record of inputs[pending.pop()].imports) {
      if (record.external || !followsKind(record.kind) || reached.has(record.path)) continue;
      reached.add(record.path);
      pending.push(record.path);
    }
  }
  return reached;
}

function planChunks({ inputs }, entry, chunks) {
  const resolved = new Map();
  for (const [file, { imports }] of Object.entries(inputs)) {
    for (const record of imports) {
      if (!record.external) resolved.set(`${file}\0${record.original}`, record.path);
    }
  }
  const prefixes = Object.entries(chunks)
    .flatMap(([name, paths]) => paths.map((prefix) => ({ name, prefix })))
    .sort((left, right) => right.prefix.length - left.prefix.length);
  const chunkNameOf = (file) => prefixes.find(({ prefix }) => file.startsWith(prefix))?.name;
  const loaded = reachable(inputs, [entry], (kind) => LOADED_KINDS.has(kind));
  const eager = reachable(inputs, [entry], (kind) => kind === 'import-statement');
  const keptInMain = reachable(
    inputs,
    [...loaded].filter((file) => eager.has(file) || !chunkNameOf(file)),
    (kind) => kind === 'import-statement',
  );
  const chunkOf = new Map();
  for (const file of loaded) {
    if (!keptInMain.has(file)) chunkOf.set(file, chunkNameOf(file));
  }

  const sharedMainModules = new Set();
  const exposedByChunk = new Map([...new Set(chunkOf.values())].map((name) => [name, new Set()]));
  const exportStars = new Set();
  for (const [file, { imports }] of Object.entries(inputs)) {
    if (!keptInMain.has(file) && !chunkOf.has(file)) continue;
    for (const record of imports) {
      const targetChunk = chunkOf.get(record.path);
      if (targetChunk && targetChunk !== chunkOf.get(file)) exposedByChunk.get(targetChunk).add(record.path);
      if (chunkOf.has(file) && keptInMain.has(record.path)) sharedMainModules.add(record.path);
    }
  }
  for (const file of chunkOf.keys()) {
    for (const [, starSpecifier] of readFileSync(file, 'utf8').matchAll(EXPORT_STAR)) {
      exportStars.add(`${file}\0${starSpecifier}`);
    }
  }
  if (sharedMainModules.has(entry)) throw new Error(`a cold chunk imports ${entry}, which can't be shared`);
  const emptyChunks = Object.keys(chunks).filter((name) => !exposedByChunk.has(name));
  if (emptyChunks.length > 0) throw new Error(`no module is loaded into the cold chunks ${emptyChunks.join(', ')}`);
  return {
    sourceRoot: path.posix.dirname(entry),
    resolved,
    keptInMain,
    chunkOf,
    sharedMainModules,
    exposedByChunk,
    exportStars,
  };
}

const namespaceTable = (plan, files) =>
  `{${[...files].map((file) => `${moduleKey(plan, file)}:()=>require(${specifier(`namespace:${file}`)}).namespace`).join(',')}}`;

function hostSource(plan) {
  const chunkFiles = [...plan.exposedByChunk.keys()].map(
    (name) => `${sourceLiteral(name)}:()=>require(${sourceLiteral(`./chunks/${name}.js`)})`,
  );
  return `const mainModules=${namespaceTable(plan, plan.sharedMainModules)};
const chunkFiles={${chunkFiles.join(',')}};
const mainNamespaces={};
const linkedChunks={};
const host={
  main:(key)=>(mainNamespaces[key]??=mainModules[key]()),
  chunk:(name,key)=>(linkedChunks[name]??=chunkFiles[name]().link(host))(key),
};
module.exports=host;`;
}

function chunkEntrySource(plan, name) {
  return `const modules=${namespaceTable(plan, plan.exposedByChunk.get(name))};
const link=require(${specifier('link')});
const namespaces={};
exports.link=(host)=>{
  link.host=host;
  return (key)=>(namespaces[key]??=modules[key]());
};`;
}

function namespaceOf(plan, file, inChunk) {
  const host = inChunk ? `require(${specifier('link')}).host` : `require(${specifier('host')})`;
  const chunkName = plan.chunkOf.get(file);
  return chunkName
    ? `${host}.chunk(${sourceLiteral(chunkName)},${moduleKey(plan, file)})`
    : `${host}.main(${moduleKey(plan, file)})`;
}

function moduleSource(plan, modulePath, inChunk) {
  const [kind, file] = [modulePath.slice(0, modulePath.indexOf(':')), modulePath.slice(modulePath.indexOf(':') + 1)];
  if (modulePath === 'host') return hostSource(plan);
  if (modulePath === 'link') return 'exports.host=undefined;';
  if (modulePath === 'dynamic') return 'module.exports={};';
  if (kind === 'entry') return chunkEntrySource(plan, file);
  if (kind === 'namespace') return `import*as namespace from ${sourceLiteral(path.resolve(file))};export{namespace};`;
  if (kind === 'exports') return `module.exports=${namespaceOf(plan, file, inChunk)};`;
  // Names imported from a facade resolve at run time through its prototype, the namespace in the other file
  return `import*as facade from ${specifier(modulePath)};export*from ${specifier('dynamic')};Object.setPrototypeOf(facade,${namespaceOf(plan, file, inChunk)});`;
}

function linkModules(build, plan, { inChunk, crossesFrom }) {
  build.onResolve({ filter: /.*/ }, (args) => {
    if (args.path.startsWith(`${NAMESPACE}:`))
      return { path: args.path.slice(NAMESPACE.length + 1), namespace: NAMESPACE };
    if (args.namespace === NAMESPACE && args.path.startsWith('./chunks/')) return { path: args.path, external: true };
    if (args.namespace !== 'file' || !args.importer) return undefined;
    const importer = metafileKey(args.importer);
    const target = plan.resolved.get(`${importer}\0${args.path}`);
    if (!target || !crossesFrom(importer, target)) return undefined;
    const bindsAtLoad = args.kind === 'require-call' || plan.exportStars.has(`${importer}\0${args.path}`);
    return { path: `${bindsAtLoad ? 'exports' : 'facade'}:${target}`, namespace: NAMESPACE };
  });
  build.onLoad({ filter: /.*/, namespace: NAMESPACE }, (args) => ({
    contents: moduleSource(plan, args.path, inChunk),
    loader: 'js',
    resolveDir: process.cwd(),
  }));
}

function assertDisjoint(outputs) {
  const ownerOf = new Map();
  for (const [output, { inputs }] of outputs) {
    for (const input of Object.keys(inputs)) {
      if (/^[\w-]+:/.test(input) || input === '<runtime>') continue;
      if (ownerOf.has(input)) throw new Error(`${input} is bundled into both ${ownerOf.get(input)} and ${output}`);
      ownerOf.set(input, output);
    }
  }
}

function coldChunks({ entry, chunks, analysisPlugins = [], chunkPlugins = [] }) {
  return {
    name: 'cold-chunks',
    async setup(build) {
      const options = { ...build.initialOptions };
      delete options.plugins;
      build.initialOptions.metafile = true;
      const analysis = await esbuild.build({
        ...options,
        entryPoints: [entry],
        write: false,
        metafile: true,
        logLevel: 'silent',
        plugins: analysisPlugins,
      });
      const plan = planChunks(analysis.metafile, entry, chunks);
      linkModules(build, plan, {
        inChunk: false,
        crossesFrom: (importer, target) => plan.keptInMain.has(importer) && plan.chunkOf.has(target),
      });

      build.onEnd(async (result) => {
        if (result.errors.length > 0) return;
        const chunkBuild = await esbuild.build({
          ...options,
          entryPoints: [...plan.exposedByChunk.keys()].map((name) => ({
            in: `${NAMESPACE}:entry:${name}`,
            out: `chunks/${name}`,
          })),
          metafile: true,
          plugins: [
            {
              name: 'cold-chunk-files',
              setup: (chunkFilesBuild) =>
                linkModules(chunkFilesBuild, plan, {
                  inChunk: true,
                  crossesFrom: (importer, target) =>
                    plan.chunkOf.has(importer) && plan.chunkOf.get(importer) !== plan.chunkOf.get(target),
                }),
            },
            ...chunkPlugins,
          ],
        });
        const mainOutputs = Object.entries(result.metafile.outputs).filter(([, output]) => output.entryPoint === entry);
        assertDisjoint([...mainOutputs, ...Object.entries(chunkBuild.metafile.outputs)]);
      });
    },
  };
}

module.exports = { coldChunks };
