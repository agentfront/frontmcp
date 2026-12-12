import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { releaseDistTag } from './release-dist-tag.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(__dirname, 'release-dist-tag.mjs');
const tempDirs = [];

after(async () => {
  for (const dir of tempDirs) await fs.rm(dir, { recursive: true, force: true });
});

function git(cwd, ...args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
}

async function repoWithTags(tags) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'release-dist-tag-'));
  tempDirs.push(dir);
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  // Lightweight unsigned tags, whatever the machine's git config signs
  git(dir, 'config', 'commit.gpgSign', 'false');
  git(dir, 'config', 'tag.gpgSign', 'false');
  git(dir, 'commit', '--allow-empty', '-q', '-m', 'init');
  for (const tag of tags) git(dir, 'tag', tag);
  return dir;
}

function run(cwd, ...args) {
  return spawnSync(process.execPath, [scriptPath, ...args], { cwd, encoding: 'utf8' });
}

const latest = { isPrerelease: false, npmTag: 'latest', makeLatest: true };

test('the newest stable release takes latest', () => {
  assert.deepEqual(releaseDistTag('1.15.5', ['v1.15.3', 'v1.15.4', 'v1.15.5-rc.1']), latest);
});

test('the first release takes latest', () => {
  assert.deepEqual(releaseDistTag('1.0.0', []), latest);
});

test('a stable release of an older major after a newer major is out takes latest-<major>', () => {
  assert.deepEqual(releaseDistTag('1.15.6', ['v1.15.5', 'v2.0.0', 'v2.0.1']), {
    isPrerelease: false,
    npmTag: 'latest-1',
    makeLatest: false,
  });
});

test('a patch on the newest major takes latest', () => {
  assert.deepEqual(releaseDistTag('2.0.2', ['v1.15.6', 'v2.0.0', 'v2.0.1']), latest);
});

test('a patch on an older line keeps latest-<major> on the newer line', () => {
  assert.deepEqual(releaseDistTag('2.0.6', ['v2.0.5', 'v2.1.0', 'v3.0.0']), {
    isPrerelease: false,
    npmTag: 'latest-2.0',
    makeLatest: false,
  });
});

test('versions compare by number, not by text', () => {
  assert.equal(releaseDistTag('1.9.1', ['v1.9.0', 'v1.10.0']).npmTag, 'latest-1.9');
  assert.equal(releaseDistTag('1.10.1', ['v1.9.0', 'v1.10.0']).npmTag, 'latest');
});

test('pre-release tags do not count as a newer release', () => {
  assert.deepEqual(releaseDistTag('1.15.6', ['v1.15.5', 'v2.0.0-rc.1', 'v2.0.0-beta.2']), latest);
});

test('pre-releases keep the rc and beta tags and are never the GitHub latest release', () => {
  const rc = { isPrerelease: true, npmTag: 'rc', makeLatest: false };
  const beta = { isPrerelease: true, npmTag: 'beta', makeLatest: false };
  assert.deepEqual(releaseDistTag('2.0.0-rc.1', ['v1.15.5']), rc);
  assert.deepEqual(releaseDistTag('1.15.7-rc.2', ['v1.15.6', 'v2.0.0']), rc);
  assert.deepEqual(releaseDistTag('2.1.0-beta.1', ['v2.0.0']), beta);
});

test('rejects a version that is neither stable, rc nor beta', () => {
  assert.throws(() => releaseDistTag('2.0.0-alpha.1', []), /Expected a version/);
  assert.throws(() => releaseDistTag('v2.0.0', []), /Expected a version/);
});

test('reads the stable versions from the git tags and prints GITHUB_OUTPUT lines', async () => {
  const repo = await repoWithTags(['v1.15.5', 'v2.0.0', 'v2.0.1-rc.1', 'docs/9.9.9']);
  const older = run(repo, '1.15.6');
  assert.equal(older.status, 0, older.stderr);
  assert.equal(older.stdout, 'is_prerelease=false\nnpm_tag=latest-1\nmake_latest=false\n');

  const newest = run(repo, '2.0.1');
  assert.equal(newest.stdout, 'is_prerelease=false\nnpm_tag=latest\nmake_latest=true\n');
});

test('exits non-zero without a version or with an invalid one', async () => {
  const repo = await repoWithTags([]);
  assert.equal(run(repo).status, 2);
  const invalid = run(repo, 'not-a-version');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Expected a version/);
});
