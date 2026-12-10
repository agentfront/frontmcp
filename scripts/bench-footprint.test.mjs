import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { withTarballs } from './bench-footprint/install.mjs';
import {
  assertIsolated,
  assertOutputKept,
  assertWorkDir,
  bundleBreakdown,
  exclusiveBytes,
  formatChain,
  lockfileGraph,
  packageOfPath,
  parseArgs,
  parseWranglerUpload,
  percentile,
  resolveLocation,
  scratchDir,
  summarize,
  withScratch,
} from './bench-footprint/lib.mjs';
import { renderReport } from './bench-footprint/report.mjs';
import { unresolvedImports } from './bench-footprint/worker.mjs';

test('parseArgs defaults to 30 startup and 15 Worker runs, --quick lowers them, unknown flags are refused', () => {
  const defaults = parseArgs([], '/repo');
  assert.equal(defaults.runs, 30);
  assert.equal(defaults.workerRuns, 15);
  assert.equal(defaults.out, '/repo/perf-results/footprint');
  assert.equal(path.dirname(defaults.work), os.tmpdir());
  assert.deepEqual([parseArgs(['--quick'], '/repo').runs, parseArgs(['--quick'], '/repo').workerRuns], [5, 3]);
  assert.equal(parseArgs(['--quick', '--runs', '7'], '/repo').runs, 7);
  assert.throws(() => parseArgs(['--runs', '0'], '/repo'), /--runs takes a whole number from 1/);
  assert.throws(() => parseArgs(['--warmup'], '/repo'), /unknown option --warmup/);
});

test('assertIsolated refuses a work directory below a node_modules', () => {
  assert.throws(
    () => assertIsolated(path.join(path.dirname(fileURLToPath(import.meta.url)), 'bench')),
    /would leak into the installs/,
  );
});

test('assertWorkDir refuses a --work that is a checkout, a workspace root or holds a node_modules; assertIsolated checks only above', (context) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bench-footprint-test-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.doesNotThrow(() => assertWorkDir(dir));
  for (const [holder, entry, refusal] of [
    ['checkout', '.git', /holds \.git/],
    ['project', 'node_modules', /holds node_modules/],
  ]) {
    mkdirSync(path.join(dir, holder, entry), { recursive: true });
    assert.throws(() => assertWorkDir(path.join(dir, holder)), refusal);
  }
  // A workspace root without .git: npm or yarn workspaces, or pnpm's
  for (const [holder, file, content, refusal] of [
    ['npm-workspace', 'package.json', '{"workspaces":["libs/*"]}', /holds a package\.json with workspaces/],
    ['pnpm-workspace', 'pnpm-workspace.yaml', 'packages:\n  - libs/*\n', /holds pnpm-workspace\.yaml/],
  ]) {
    mkdirSync(path.join(dir, holder));
    writeFileSync(path.join(dir, holder, file), content);
    assert.throws(() => assertWorkDir(path.join(dir, holder)), refusal);
  }
  // A package.json without workspaces is no workspace root
  mkdirSync(path.join(dir, 'package'));
  writeFileSync(path.join(dir, 'package', 'package.json'), '{"name":"app"}');
  assert.doesNotThrow(() => assertWorkDir(path.join(dir, 'package')));
  // A fresh scaffold holds the .git that `frontmcp create` made: its own directory is not checked
  assert.doesNotThrow(() => assertIsolated(path.join(dir, 'checkout')));
  // `--work .` from the workspace root: the checkout itself
  assert.throws(
    () => assertWorkDir(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')),
    /holds \.git|holds node_modules/,
  );
});

test('scratchDir is a new child of the work directory on each run, never the work directory itself', () => {
  const first = scratchDir('/work');
  assert.equal(path.dirname(first), '/work');
  const prefix = `frontmcp-footprint-${process.pid}-`;
  assert.ok(path.basename(first).startsWith(prefix), first);
  assert.match(path.basename(first).slice(prefix.length), /^[0-9a-f]{8}$/);
  assert.notEqual(scratchDir('/work'), first);
  assert.equal(scratchDir('rel', 'x'), path.resolve('rel', 'frontmcp-footprint-x'));
});

test('withScratch deletes the scratch directory after a run that throws, and keeps it with --keep', async (context) => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'bench-footprint-test-'));
  context.after(() => rmSync(work, { recursive: true, force: true }));
  const logged = [];
  const failingRun = (scratch) => async () => {
    writeFileSync(path.join(scratch, 'package.json'), '{}');
    throw new Error('npm install failed');
  };

  const failed = scratchDir(work);
  await assert.rejects(
    withScratch(failed, false, (line) => logged.push(line), failingRun(failed)),
    /npm install failed/,
  );
  assert.equal(existsSync(failed), false);

  const kept = scratchDir(work);
  await assert.rejects(
    withScratch(kept, true, (line) => logged.push(line), failingRun(kept)),
    /npm install failed/,
  );
  assert.equal(existsSync(path.join(kept, 'package.json')), true);
  assert.deepEqual(logged, [`kept ${kept}`]);

  const done = scratchDir(work);
  assert.equal(
    await withScratch(
      done,
      false,
      () => undefined,
      async () => 'result',
    ),
    'result',
  );
  assert.equal(existsSync(done), false);
});

test('assertOutputKept refuses an --out the cleanup would delete, and keeps one beside the scratch directory', () => {
  // --work /tmp/footprint --out /tmp/footprint/results: the cleanup deletes only the scratch child, not results
  const scratch = scratchDir('/tmp/footprint');
  assert.doesNotThrow(() => assertOutputKept('/tmp/footprint/results', scratch));
  assert.doesNotThrow(() => assertOutputKept('/tmp/footprint', scratch));
  assert.doesNotThrow(() => assertOutputKept(`${scratch}-results`, scratch));
  assert.throws(() => assertOutputKept(scratch, scratch), /which the run deletes/);
  assert.throws(() => assertOutputKept(path.join(scratch, 'results'), scratch), /which the run deletes/);
});

test('percentile takes the nearest rank, and summarize reports median and p95 of each numeric field', () => {
  const values = Array.from({ length: 20 }, (_, index) => index + 1);
  assert.equal(percentile(values, 50), 10);
  assert.equal(percentile(values, 95), 19);
  assert.equal(percentile([7], 95), 7);
  const stats = summarize([{ ms: 3, label: 'x' }, { ms: 1 }, { ms: 2 }]);
  assert.deepEqual(stats, { ms: { median: 2, p95: 3, min: 1, max: 3 } });
});

test('parseWranglerUpload reads the Total Upload line', () => {
  assert.deepEqual(parseWranglerUpload('x\nTotal Upload: 9176.16 KiB / gzip: 1701.50 KiB\ny'), {
    uploadKiB: 9176.16,
    gzipKiB: 1701.5,
  });
  assert.throws(() => parseWranglerUpload('Build failed'), /no "Total Upload" line/);
});

test('unresolvedImports lists each package esbuild could not resolve once', () => {
  assert.deepEqual(
    unresolvedImports('✘ Could not resolve "croner"\n✘ Could not resolve "croner"\n✘ Could not resolve "a/b"'),
    ['croner', 'a/b'],
  );
});

test('packageOfPath takes the last node_modules segment, scoped or not', () => {
  assert.equal(packageOfPath('../node_modules/a/node_modules/@scope/b/dist/x.js'), '@scope/b');
  assert.equal(packageOfPath('node_modules/zod/index.js'), 'zod');
  assert.equal(packageOfPath('src/main.ts'), undefined);
});

test('resolveLocation walks up nested node_modules like Node', () => {
  const packages = {
    '': {},
    'node_modules/a': {},
    'node_modules/a/node_modules/b': {},
    'node_modules/b': {},
    'node_modules/c': {},
  };
  assert.equal(resolveLocation(packages, 'node_modules/a', 'b'), 'node_modules/a/node_modules/b');
  assert.equal(resolveLocation(packages, 'node_modules/a/node_modules/b', 'c'), 'node_modules/c');
  assert.equal(resolveLocation(packages, '', 'missing'), undefined);
});

test('lockfileGraph follows dependencies, installed peers, optional ones too, and the root dev ones', () => {
  // npm keeps an installed optional peer under --omit=dev, so it is an edge; one nobody installed is not in the graph
  const packages = {
    '': { dependencies: { a: '1' }, devDependencies: { d: '1' } },
    'node_modules/a': {
      dependencies: { b: '1' },
      peerDependencies: { c: '1', p: '1', q: '1' },
      peerDependenciesMeta: { p: { optional: true }, q: { optional: true } },
    },
    'node_modules/b': {},
    'node_modules/c': {},
    'node_modules/d': {},
    'node_modules/p': {},
  };
  const graph = lockfileGraph(packages);
  assert.deepEqual(graph.get(''), ['node_modules/a', 'node_modules/d']);
  assert.deepEqual(graph.get('node_modules/a'), ['node_modules/b', 'node_modules/c', 'node_modules/p']);
});

test('exclusiveBytes frees a package and what only it reaches, not what another path keeps', () => {
  const graph = new Map([
    ['', ['a', 'b']],
    ['a', ['shared', 'only-a']],
    ['b', ['shared']],
  ]);
  const sizes = new Map([
    ['a', 10],
    ['b', 1],
    ['shared', 100],
    ['only-a', 5],
  ]);
  assert.deepEqual(exclusiveBytes(graph, '', sizes, ['a']), { bytes: 15, nodes: 2 });
  assert.deepEqual(exclusiveBytes(graph, '', sizes, ['shared']), { bytes: 100, nodes: 1 });
});

test('exclusiveBytes counts only what was reached before and is not after: removing nothing saves nothing', () => {
  const graph = new Map([
    ['', ['a']],
    ['orphan', ['orphan-dep']],
  ]);
  const sizes = new Map([
    ['a', 10],
    ['orphan', 7],
    ['orphan-dep', 3],
  ]);
  assert.deepEqual(exclusiveBytes(graph, '', sizes, []), { bytes: 0, nodes: 0 });
  assert.deepEqual(exclusiveBytes(graph, '', sizes, ['a']), { bytes: 10, nodes: 1 });
  assert.deepEqual(exclusiveBytes(graph, '', sizes, ['orphan']), { bytes: 0, nodes: 0 });
  // With it as a root of its own, leaving it out frees it and what only it reaches
  assert.deepEqual(exclusiveBytes(graph, ['', 'orphan'], sizes, ['orphan']), { bytes: 10, nodes: 2 });
  assert.deepEqual(exclusiveBytes(graph, ['', 'orphan'], sizes, []), { bytes: 0, nodes: 0 });
});

test('bundleBreakdown groups bytes by package with the import chain and the savings of leaving one out', () => {
  const meta = {
    inputs: {
      'src/main.js': { imports: [{ path: 'node_modules/sdk/index.js' }] },
      'node_modules/sdk/index.js': {
        imports: [{ path: 'node_modules/zod/index.js' }, { path: 'node_modules/openai/index.js' }],
      },
      'node_modules/zod/index.js': { imports: [] },
      'node_modules/openai/index.js': { imports: [{ path: 'node_modules/zod/index.js' }] },
    },
    outputs: {
      'out/index.js': {
        entryPoint: 'src/main.js',
        inputs: {
          'src/main.js': { bytesInOutput: 1 },
          'node_modules/sdk/index.js': { bytesInOutput: 50 },
          'node_modules/zod/index.js': { bytesInOutput: 30 },
          'node_modules/openai/index.js': { bytesInOutput: 20 },
        },
      },
    },
  };
  const breakdown = bundleBreakdown(meta, { core: ['sdk'] });
  assert.equal(breakdown.bundledBytes, 101);
  assert.deepEqual(breakdown.largest[2], { name: 'openai', bytes: 20, chain: 'sdk > openai' });
  assert.deepEqual(
    breakdown.candidates.map(({ name, savesBytes }) => [name, savesBytes]),
    [
      ['zod', 30],
      ['openai', 20],
    ],
  );
  assert.deepEqual(breakdown.dualFormat, []);
  meta.outputs['out/index.js'].inputs['node_modules/zod/index.cjs'] = { bytesInOutput: 40 };
  assert.deepEqual(bundleBreakdown(meta).dualFormat, [{ name: 'zod', cjsBytes: 40, esmBytes: 30 }]);
});

test('bundleBreakdown counts a file wrangler injects beside the entry as its own, not in every saving', () => {
  const meta = {
    inputs: {
      'src/main.js': { imports: [{ path: 'node_modules/zod/index.js' }] },
      'node_modules/zod/index.js': { imports: [] },
      'node_modules/@cloudflare/unenv-preset/index.mjs': { imports: [{ path: 'node_modules/unenv/polyfill.mjs' }] },
      'node_modules/unenv/polyfill.mjs': { imports: [] },
    },
    outputs: {
      'out/index.js': {
        entryPoint: 'src/main.js',
        inputs: {
          'src/main.js': { bytesInOutput: 1 },
          'node_modules/zod/index.js': { bytesInOutput: 30 },
          'node_modules/@cloudflare/unenv-preset/index.mjs': { bytesInOutput: 5 },
          'node_modules/unenv/polyfill.mjs': { bytesInOutput: 15 },
        },
      },
    },
  };
  assert.deepEqual(
    bundleBreakdown(meta).candidates.map(({ name, savesBytes }) => [name, savesBytes]),
    [
      ['zod', 30],
      ['@cloudflare/unenv-preset', 20],
      ['unenv', 15],
    ],
  );
});

test('formatChain collapses repeats', () => {
  assert.equal(formatChain(['a', 'a', 'b', 'b', 'c']), 'a > b > c');
});

test('withTarballs points workspace packages and their nested copies at the tarballs', () => {
  const packed = { '@frontmcp/sdk': { tarball: '/t/sdk.tgz' }, '@frontmcp/utils': { tarball: '/t/utils.tgz' } };
  const manifest = withTarballs({ dependencies: { '@frontmcp/sdk': '1.0.0', zod: '^4' }, devDependencies: {} }, packed);
  assert.deepEqual(manifest.dependencies, { '@frontmcp/sdk': 'file:/t/sdk.tgz', zod: '^4' });
  assert.deepEqual(manifest.overrides, { '@frontmcp/sdk': 'file:/t/sdk.tgz', '@frontmcp/utils': 'file:/t/utils.tgz' });
});

test('the committed report is the render of the committed run, and says the Worker app installs devDependencies', () => {
  const docs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../docs/benchmarks');
  const report = renderReport(JSON.parse(readFileSync(path.join(docs, 'footprint.json'), 'utf8')));
  assert.equal(report, readFileSync(path.join(docs, 'footprint.md'), 'utf8'));
  assert.match(report, /`npm install --omit=dev --ignore-scripts` for every row except the Worker app/);
});
