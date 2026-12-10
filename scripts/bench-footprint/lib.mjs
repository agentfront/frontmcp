// Pure helpers of the footprint benchmark (#1623): options, statistics, dependency graphs and their savings.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function parseArgs(argv, workspaceRoot) {
  const options = {
    runs: 30,
    workerRuns: 15,
    quick: false,
    keep: false,
    out: path.join(workspaceRoot, 'perf-results/footprint'),
    work: path.join(os.tmpdir(), 'frontmcp-bench-footprint'),
  };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (flag === '--quick') Object.assign(options, { quick: true, runs: 5, workerRuns: 3 });
    else if (flag === '--keep') options.keep = true;
    else if (flag === '--runs') options.runs = Number(argv[++index]);
    else if (flag === '--worker-runs') options.workerRuns = Number(argv[++index]);
    else if (flag === '--out') options.out = path.resolve(argv[++index]);
    else if (flag === '--work') options.work = path.resolve(argv[++index]);
    else if (flag === '--baseline') options.baseline = path.resolve(argv[++index]);
    else throw new Error(`unknown option ${flag}`);
  }
  for (const name of ['runs', 'workerRuns']) {
    if (!Number.isInteger(options[name]) || options[name] < 1) throw new Error(`--${name} takes a whole number from 1`);
  }
  return options;
}

/** Node and bundlers walk up from an app to every node_modules above it, so none may sit above the work directory. */
export function assertIsolated(dir) {
  for (let parent = path.dirname(path.resolve(dir)); ; parent = path.dirname(parent)) {
    if (existsSync(path.join(parent, 'node_modules'))) {
      throw new Error(
        `${parent}/node_modules would leak into the installs: pick a --work directory outside any project`,
      );
    }
    if (parent === path.dirname(parent)) return;
  }
}

/**
 * The benchmark's --work: isolated like an app directory, and not a checkout or a project itself (no .git,
 * node_modules or workspace manifest in it), since the run goes in a child of it. An app directory the caller made,
 * such as a fresh scaffold that `frontmcp create` ran `git init` in, only needs assertIsolated.
 */
export function assertWorkDir(dir) {
  const resolved = path.resolve(dir);
  for (const entry of ['.git', 'node_modules', 'pnpm-workspace.yaml']) {
    if (existsSync(path.join(resolved, entry))) {
      throw new Error(`${resolved} holds ${entry}: pick a --work directory outside any project`);
    }
  }
  const manifest = path.join(resolved, 'package.json');
  if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).workspaces) {
    throw new Error(`${resolved} holds a package.json with workspaces: pick a --work directory outside any project`);
  }
  assertIsolated(resolved);
}

/** A directory of this run's own under `work`, new on each run: the only directory the benchmark deletes. */
export function scratchDir(work, id = `${process.pid}-${randomBytes(4).toString('hex')}`) {
  return path.join(path.resolve(work), `frontmcp-footprint-${id}`);
}

/** Makes `scratch`, runs `run`, then deletes `scratch` whether `run` returned or threw, unless `keep`. */
export async function withScratch(scratch, keep, log, run) {
  mkdirSync(scratch);
  try {
    return await run();
  } finally {
    if (keep) log(`kept ${scratch}`);
    else rmSync(scratch, { recursive: true, force: true });
  }
}

/** The reports must outlive the cleanup, so --out may not be the scratch directory or inside it. */
export function assertOutputKept(out, scratch) {
  const relative = path.relative(path.resolve(scratch), path.resolve(out));
  if (relative === '' || (relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative))) {
    throw new Error(`--out ${out} is inside ${scratch}, which the run deletes: pick another --out`);
  }
}

/** Nearest-rank percentile of a list of numbers. */
export function percentile(values, rank) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil((rank / 100) * sorted.length) - 1)];
}

const round = (value) => Math.round(value * 10) / 10;

/** Median, p95, min and max of each numeric field across the samples, rounded to 0.1. */
export function summarize(samples) {
  const fields = Object.keys(samples[0]).filter((field) => typeof samples[0][field] === 'number');
  return Object.fromEntries(
    fields.map((field) => {
      const values = samples.map((sample) => sample[field]);
      const stats = { median: percentile(values, 50), p95: percentile(values, 95) };
      return [
        field,
        {
          median: round(stats.median),
          p95: round(stats.p95),
          min: round(Math.min(...values)),
          max: round(Math.max(...values)),
        },
      ];
    }),
  );
}

/** The `Total Upload: <raw> KiB / gzip: <gzip> KiB` line of `wrangler deploy --dry-run`. */
export function parseWranglerUpload(output) {
  const match = /Total Upload:\s*([\d.]+)\s*KiB\s*\/\s*gzip:\s*([\d.]+)\s*KiB/.exec(output);
  if (!match) throw new Error(`no "Total Upload" line in wrangler's output:\n${output.slice(-2000)}`);
  return { uploadKiB: Number(match[1]), gzipKiB: Number(match[2]) };
}

/** The package name of a path inside node_modules, or undefined outside it. */
export function packageOfPath(file) {
  const segments = file.split(/[\\/]/);
  const at = segments.lastIndexOf('node_modules');
  if (at === -1 || at + 1 >= segments.length) return undefined;
  const name = segments[at + 1];
  return name.startsWith('@') ? `${name}/${segments[at + 2]}` : name;
}

/** Where Node looks for `name` from the package at `location` in an npm lockfile's `packages` map. */
export function resolveLocation(packages, location, name) {
  let base = location;
  for (;;) {
    const candidate = base ? `${base}/node_modules/${name}` : `node_modules/${name}`;
    if (packages[candidate]) return candidate;
    if (!base) return undefined;
    const parent = base.lastIndexOf('/node_modules/');
    base = parent === -1 ? '' : base.slice(0, parent);
  }
}

/** The dependency edges of an npm lockfile: dependencies, optional ones, installed peers and the root's dev ones. */
export function lockfileGraph(packages) {
  const graph = new Map();
  for (const [location, entry] of Object.entries(packages)) {
    if (entry.link) continue;
    // Optional peers too: npm keeps an installed one under --omit=dev, also when only a devDependency installed it
    const rootDev = location === '' ? Object.keys(entry.devDependencies ?? {}) : [];
    const names = [
      ...Object.keys(entry.dependencies ?? {}),
      ...Object.keys(entry.optionalDependencies ?? {}),
      ...Object.keys(entry.peerDependencies ?? {}),
      ...rootDev,
    ];
    graph.set(location, [...new Set(names.map((name) => resolveLocation(packages, location, name)).filter(Boolean))]);
  }
  return graph;
}

/** Breadth-first parents from `roots` (one node or a list), skipping the nodes in `removed`. */
export function reach(graph, roots, removed = new Set()) {
  const starts = [roots].flat().filter((root) => !removed.has(root));
  const parents = new Map(starts.map((root) => [root, undefined]));
  const queue = [...starts];
  while (queue.length > 0) {
    const node = queue.shift();
    for (const next of graph.get(node) ?? []) {
      if (parents.has(next) || removed.has(next)) continue;
      parents.set(next, node);
      queue.push(next);
    }
  }
  return parents;
}

/** The shortest path from the root to `node`, as the parents map of `reach` records it. */
export function chainTo(parents, node) {
  const chain = [];
  for (let current = node; current !== undefined; current = parents.get(current)) chain.unshift(current);
  return chain;
}

/** Bytes that leave when `removed` goes: the nodes `roots` reached before and no longer reach without it. */
export function exclusiveBytes(graph, roots, sizes, removed) {
  const before = reach(graph, roots);
  const after = reach(graph, roots, new Set(removed));
  let freed = 0;
  let nodes = 0;
  for (const [node, bytes] of sizes) {
    if (before.has(node) && !after.has(node)) {
      freed += bytes;
      nodes++;
    }
  }
  return { bytes: freed, nodes };
}

/** Bytes per package of an esbuild metafile's bundle, with import chains and what leaving each out saves. */
export function bundleBreakdown(meta, { core = [], top = 12 } = {}) {
  const output = Object.values(meta.outputs).find((candidate) => candidate.entryPoint);
  const sizes = new Map(Object.entries(output.inputs).map(([file, { bytesInOutput }]) => [file, bytesInOutput]));
  const graph = new Map(
    [...sizes.keys()].map((file) => [
      file,
      (meta.inputs[file]?.imports ?? [])
        .map(({ path: imported }) => imported)
        .filter((imported) => sizes.has(imported)),
    ]),
  );
  const parents = reach(graph, output.entryPoint);
  // wrangler injects its polyfills (unenv) beside the entry: a bundled file nothing imports is a root of the bundle too
  const imported = new Set([...graph.values()].flat());
  const roots = [
    output.entryPoint,
    ...[...sizes.keys()].filter((file) => file !== output.entryPoint && !imported.has(file)),
  ];
  const packageOf = (file) => packageOfPath(file) ?? '(app)';
  const packages = new Map();
  for (const [file, bytes] of sizes) {
    const name = packageOf(file);
    const entry = packages.get(name) ?? { name, bytes: 0, files: [] };
    entry.bytes += bytes;
    entry.files.push(file);
    packages.set(name, entry);
  }
  const total = [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
  const firstReached = (files) =>
    files
      .filter((file) => parents.has(file))
      .sort((a, b) => chainTo(parents, a).length - chainTo(parents, b).length)[0];
  const chainOf = (files) => {
    const file = firstReached(files);
    return file
      ? formatChain(
          chainTo(parents, file)
            .map(packageOf)
            .filter((name) => name !== '(app)'),
        )
      : '(not reached from the entry)';
  };
  const ranked = [...packages.values()].sort((left, right) => right.bytes - left.bytes);
  const largest = ranked.slice(0, top).map(({ name, bytes, files }) => ({ name, bytes, chain: chainOf(files) }));
  const candidates = ranked
    .filter(({ name }) => name !== '(app)' && !core.includes(name))
    .map(({ name, bytes, files }) => ({
      name,
      bytes,
      chain: chainOf(files),
      savesBytes: exclusiveBytes(graph, roots, sizes, files).bytes,
    }))
    .sort((left, right) => right.savesBytes - left.savesBytes)
    .slice(0, top);
  // A package bundled as both its .cjs and its ES module files carries its code twice
  const dualFormat = ranked
    .map(({ name, files }) => {
      const cjsBytes = files.filter((file) => file.endsWith('.cjs')).reduce((sum, file) => sum + sizes.get(file), 0);
      return {
        name,
        cjsBytes,
        esmBytes: files.filter((file) => /\.m?js$/.test(file)).reduce((sum, file) => sum + sizes.get(file), 0),
      };
    })
    .filter(({ name, cjsBytes, esmBytes }) => name !== '(app)' && cjsBytes > 0 && esmBytes > 0);
  return { bundledBytes: total, packages: packages.size, largest, candidates, dualFormat };
}

/** `a > b > c`, with consecutive repeats collapsed. */
export function formatChain(names) {
  return names.filter((name, index) => name !== names[index - 1]).join(' > ');
}

export function kib(bytes) {
  return Math.round((bytes / 1024) * 10) / 10;
}
