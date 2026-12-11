import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { compareFootprint, releaseLine, renderComparison } from './footprint-gate.mjs';

const GATE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'footprint-gate.mjs');

/** A footprint.json with the measures the gate reads. */
function footprint({ installBytes = 74_400_000, targetGzip = 1792.5, edgeGzip = 1789.2, firstCall = 180 } = {}) {
  return {
    install: { minimalApp: { packages: 48, bytes: installBytes }, sdk: { packages: 25, bytes: 54_500_000 } },
    startup: { frontmcp: { http: { firstCallMs: { median: firstCall } } } },
    worker: {
      bundles: { frontmcpTarget: { gzipKiB: targetGzip }, frontmcpEdge: { gzipKiB: edgeGzip } },
      coldStart: { frontmcpTarget: { firstCallMs: { median: 260 } } },
    },
  };
}

function runGate(context, current, previous, ...flags) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'footprint-gate-test-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'current.json'), JSON.stringify(current));
  const args = [GATE, path.join(dir, 'current.json'), '--line', path.join(dir, 'line.md'), ...flags];
  if (previous) {
    writeFileSync(path.join(dir, 'previous.json'), JSON.stringify(previous));
    args.push('--previous', path.join(dir, 'previous.json'), '--previous-tag', 'v2.0.0');
  }
  const run = spawnSync(process.execPath, args, { encoding: 'utf8' });
  return { ...run, line: readFileSync(path.join(dir, 'line.md'), 'utf8') };
}

test('compareFootprint gates the sizes past +10% and only reports the timings', () => {
  const rows = compareFootprint(footprint({ installBytes: 82_000_000, targetGzip: 1900, firstCall: 400 }), footprint());
  const byLabel = Object.fromEntries(rows.map((row) => [row.label, row]));
  assert.equal(byLabel['Minimal app install (MB)'].regression, true);
  assert.equal(byLabel['One-tool Worker, `--target cloudflare`, gzip (KiB)'].regression, false);
  assert.equal(byLabel['One-tool Worker, `@frontmcp/edge`, gzip (KiB)'].change, 0);
  const timing = byLabel['Node, first `tools/call` over HTTP (ms, median)'];
  assert.deepEqual([timing.gated, timing.regression], [false, false]);
  assert.ok(timing.change > 1);
});

test('compareFootprint gates exactly +10% as within the limit, decimals too, and a smaller release never', () => {
  const atLimit = compareFootprint(footprint({ targetGzip: 1100 }), footprint({ targetGzip: 1000 }));
  assert.equal(
    atLimit.some((row) => row.regression),
    false,
  );
  // (110.11 - 100.10) / 100.10 is 0.10000000000000006 in floating point: still exactly +10%
  const decimalLimit = compareFootprint(footprint({ edgeGzip: 110.11 }), footprint({ edgeGzip: 100.1 }));
  assert.equal(
    decimalLimit.some((row) => row.regression),
    false,
  );
  const justOver = compareFootprint(footprint({ edgeGzip: 110.12 }), footprint({ edgeGzip: 100.1 }));
  assert.equal(justOver.find((row) => row.path === 'worker.bundles.frontmcpEdge.gzipKiB').regression, true);
  const smaller = compareFootprint(footprint({ installBytes: 10 }), footprint());
  assert.equal(
    smaller.some((row) => row.regression),
    false,
  );
});

test('compareFootprint compares nothing without a previous result, or a measure the previous one lacks', () => {
  assert.ok(compareFootprint(footprint(), undefined).every((row) => row.change === undefined && !row.regression));
  const older = footprint();
  delete older.worker.bundles.frontmcpEdge;
  const rows = compareFootprint(footprint({ edgeGzip: 9999 }), older);
  assert.equal(rows.find((row) => row.path === 'worker.bundles.frontmcpEdge.gzipKiB').change, undefined);
});

test('renderComparison marks the measure over the limit, and says when there is no previous result', () => {
  const rows = compareFootprint(footprint({ edgeGzip: 2000 }), footprint());
  const markdown = renderComparison(rows, 'v2.0.0');
  assert.match(markdown, /^### Footprint against v2\.0\.0\n/);
  assert.match(
    markdown,
    /\| One-tool Worker, `@frontmcp\/edge`, gzip \(KiB\) \| 1789\.2 \| 2000\.0 \| \+11\.8% \| \*\*over: at most \+10\.0%\*\* \|/,
  );
  assert.match(markdown, /\| Minimal app install \(MB\) \| 74\.4 \| 74\.4 \| \+0\.0% \| at most \+10\.0% \|/);
  assert.match(
    markdown,
    /\| Node, first `tools\/call` over HTTP \(ms, median\) \| 180 \| 180 \| \+0\.0% \| reported \|/,
  );
  assert.match(
    renderComparison(compareFootprint(footprint()), undefined),
    /No `footprint\.json` on the previous release/,
  );
});

test('releaseLine names the gated sizes, with their change when there is a previous release', () => {
  assert.equal(
    releaseLine(compareFootprint(footprint({ targetGzip: 1700 }), footprint()), 'v2.0.0'),
    '**Footprint:** a minimal app installs 74.4 MB (+0.0% on v2.0.0); a one-tool Worker uploads 1700.0 KiB gzip with ' +
      '`--target cloudflare` (-5.2% on v2.0.0) and 1789.2 KiB with `@frontmcp/edge` (+0.0% on v2.0.0). ' +
      '`footprint.md` and `footprint.json` below have the rest.\n',
  );
  assert.doesNotMatch(releaseLine(compareFootprint(footprint()), undefined), /on v/);
  // A change that rounds to nothing reads +0.0%, never -0.0%
  assert.match(
    releaseLine(compareFootprint(footprint({ installBytes: 74_399_999 }), footprint()), 'v2.0.0'),
    /74\.4 MB \(\+0\.0% on/,
  );
});

test('the gate exits 1 on a size regression, 0 with --report-only, and writes the line either way', (context) => {
  const grown = footprint({ installBytes: 90_000_000 });
  const failed = runGate(context, grown, footprint());
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /^Minimal app install \(MB\) grew \+21\.0% on v2\.0\.0, past \+10\.0%\n$/);
  assert.match(failed.stdout, /\*\*over: at most \+10\.0%\*\*/);
  assert.match(failed.line, /90\.0 MB \(\+21\.0% on v2\.0\.0\)/);

  const reported = runGate(context, grown, footprint(), '--report-only');
  assert.equal(reported.status, 0);
  assert.match(reported.stderr, /\(reported only\)/);
});

test('the gate passes a slower release of the same size, and a first release with nothing to compare', (context) => {
  assert.equal(runGate(context, footprint({ firstCall: 900 }), footprint()).status, 0);
  const first = runGate(context, footprint(), undefined);
  assert.equal(first.status, 0);
  assert.match(first.stdout, /nothing compared, nothing gated/);
});
