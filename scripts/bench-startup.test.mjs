import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { median, parseArgs, summarize } from './bench-startup.mjs';

test('median takes the middle value, or the rounded mean of the two middle ones', () => {
  assert.equal(median([30, 10, 20]), 20);
  assert.equal(median([4, 1, 3, 2]), 3);
  assert.equal(median([7]), 7);
});

test('summarize takes the median of each numeric field and leaves the others out', () => {
  const samples = [
    { listenMs: 300, liveHeap: 10, packages: ['zod'] },
    { listenMs: 100, liveHeap: 30, packages: ['zod'] },
    { listenMs: 200, liveHeap: 20, packages: ['zod'] },
  ];
  assert.deepEqual(summarize(samples), { listenMs: 200, liveHeap: 20 });
});

test('parseArgs defaults to five runs into perf-results/startup.json', () => {
  const options = parseArgs([]);
  assert.equal(options.runs, 5);
  assert.equal(path.basename(options.out), 'startup.json');
  assert.equal(path.basename(path.dirname(options.out)), 'perf-results');
});

test('parseArgs reads --runs and --out, and refuses anything else', () => {
  assert.deepEqual(parseArgs(['--runs', '3', '--out', '/tmp/startup.json']), { runs: 3, out: '/tmp/startup.json' });
  assert.throws(() => parseArgs(['--runs', '0']), /--runs takes a whole number from 1/);
  assert.throws(() => parseArgs(['--runs', '1.5']), /--runs takes a whole number from 1/);
  assert.throws(() => parseArgs(['--warmup', '1']), /unknown option --warmup/);
});
