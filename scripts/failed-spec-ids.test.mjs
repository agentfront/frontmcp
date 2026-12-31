import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { failedSpecIds, specId } from './failed-spec-ids.mjs';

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
