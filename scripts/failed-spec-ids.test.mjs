import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { failedSpecIds, specId } from './failed-spec-ids.mjs';

test('--find needs the id of a spec, and says how it is called without one', () => {
  const script = fileURLToPath(new URL('security-tests.mjs', import.meta.url));
  for (const args of [['--find'], ['--find', '--summary'], ['--find', 'abc'], ['--find', '0123456789ABCDEF']]) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(status, 1, args.join(' '));
    assert.match(stderr, /--find needs [^\n]*\nUsage: node scripts\/security-tests\.mjs --find <id>/);
    assert.equal(stdout, '');
  }
});

test('--except takes projects of the script only', () => {
  const script = fileURLToPath(new URL('security-tests.mjs', import.meta.url));
  for (const args of [
    ['--except'],
    ['--except', 'sdk,no-such-project'],
    ['--except', '--summary'],
    ['--except', 'constructor'],
  ]) {
    const { status, stderr } = spawnSync(process.execPath, [script, '--specs', ...args], { encoding: 'utf8' });
    assert.equal(status, 1, args.join(' '));
    assert.match(stderr, /--except names no project of this script/);
  }
});

test('a failed test is named by the content of its file and its place in it, and by nothing else', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'failed-spec-ids-'));
  try {
    const [broken, unloaded, fine] = ['broken', 'unloaded', 'fine'].map((name) =>
      path.join(directory, `${name}.spec.ts`),
    );
    for (const file of [broken, unloaded, fine]) writeFileSync(file, `content of ${path.basename(file)}`);
    const passed = { status: 'passed', fullName: 'a private name' };
    const failed = { status: 'failed', fullName: 'a private name', failureMessages: ['a private value'] };

    const ids = failedSpecIds([
      { name: fine, status: 'passed', assertionResults: [passed] },
      { name: broken, status: 'failed', assertionResults: [passed, failed, passed, failed] },
      { name: unloaded, status: 'failed', assertionResults: [] },
    ]);

    assert.deepEqual(ids, [`${specId(broken)} test 2, 4`, specId(unloaded)]);
    assert.match(specId(broken), /^[0-9a-f]{12}$/);
    assert.notEqual(specId(broken), specId(fine));
    assert.doesNotMatch(ids.join('\n'), /private|broken|spec\.ts/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
