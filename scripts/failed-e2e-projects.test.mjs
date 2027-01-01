import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { failedProjects, summaryOf } from './failed-e2e-projects.mjs';

const JEST = createRequire(import.meta.url).resolve('jest-cli/bin/jest');
const SCRIPT = fileURLToPath(new URL('./failed-e2e-projects.mjs', import.meta.url));
const FAILURE = { file: 'apps/e2e/desk/e2e/orders.e2e.spec.ts', name: 'orders › are listed' };
let dir;

const writeResult = (project, result) =>
  writeFileSync(join(dir, `${project}.json`), JSON.stringify({ project, passed: 4, ...result }));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'failed-e2e-'));
  writeResult('desk', { succeeded: false, failed: 1, failures: [FAILURE] });
  writeResult('shop', { succeeded: true, failed: 0, failures: [] });
  writeResult('covered', { succeeded: false, failed: 0, failures: [] });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('takes the projects whose run failed, and those that left no result', () => {
  assert.deepEqual(failedProjects(dir, ['desk', 'shop', 'covered', 'crashed']), [
    { project: 'desk', failures: ['apps/e2e/desk/e2e/orders.e2e.spec.ts: orders › are listed'], failed: 1 },
    { project: 'covered', failures: ['It failed without a failed test'], failed: 0 },
    { project: 'crashed', failures: ['It ended before its tests did'] },
  ]);
});

test('takes a project whose result was not written to its end', () => {
  for (const [project, text] of Object.entries({ empty: '', half: '{"project":"half","succ' })) {
    writeFileSync(join(dir, `${project}.json`), text);
  }
  assert.deepEqual(failedProjects(dir, ['empty', 'shop', 'half']), [
    { project: 'empty', failures: ['It ended before its tests did'] },
    { project: 'half', failures: ['It ended before its tests did'] },
  ]);
});

test('prints the projects and writes their failed tests to the job summary', () => {
  const summary = join(dir, 'summary.md');
  const env = { ...process.env, GITHUB_STEP_SUMMARY: summary };
  const printed = execFileSync(process.execPath, [SCRIPT, dir, 'desk,shop,crashed'], { encoding: 'utf8', env });
  assert.equal(printed.trim(), 'desk,crashed');
  assert.match(
    readFileSync(summary, 'utf8'),
    /\*\*desk\*\*\n\n- `apps\/e2e\/desk\/e2e\/orders\.e2e\.spec\.ts: orders › are listed`/,
  );
});

for (const [ending, succeeded] of [
  ['ends well', true],
  ['misses the coverage it needs', false],
  ['has a teardown that throws', false],
]) {
  test(`records whether a run whose tests all pass succeeded: one that ${ending}`, () => {
    writeFileSync(join(dir, 'sum.js'), 'exports.sum = (a, b) => (a ? a + b : b);');
    writeFileSync(join(dir, 'sum.test.js'), "test('adds', () => expect(require('./sum').sum(1, 2)).toBe(3));");
    writeFileSync(join(dir, 'teardown.js'), "module.exports = () => { throw new Error('not closed'); };");
    const config = {
      rootDir: dir,
      transform: {},
      reporters: [fileURLToPath(new URL('./ci-report/jest-results-reporter.cjs', import.meta.url))],
      ...(ending.includes('coverage') && { collectCoverage: true, coverageThreshold: { global: { branches: 100 } } }),
      ...(ending.includes('teardown') && { globalTeardown: join(dir, 'teardown.js') }),
    };
    const env = { ...process.env, CI_REPORT_TESTS_DIR: dir, NX_TASK_TARGET_PROJECT: 'sums' };
    const { status } = spawnSync(process.execPath, [JEST, '--config', JSON.stringify(config)], { env, cwd: dir });
    const result = JSON.parse(readFileSync(join(dir, 'sums.json'), 'utf8'));
    assert.deepEqual([status === 0, result.succeeded, result.failed], [succeeded, succeeded, 0]);
  });
}

test('says how many more failed when a project has many', () => {
  const failures = Array.from({ length: 23 }, (_, index) => `test ${index}`);
  assert.match(summaryOf([{ project: 'desk', failures, failed: 23 }]), /- `test 19`\n- and 3 more/);
  // A result holds fewer names than tests that failed
  assert.match(summaryOf([{ project: 'desk', failures, failed: 60 }]), /- `test 19`\n- and 40 more/);
});
