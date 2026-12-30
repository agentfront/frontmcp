import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';

import { releaseDistTag } from './release-dist-tag.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(__dirname, 'release-dist-tag.mjs');
const workflowPath = path.join(__dirname, '..', '.github/workflows/publish-release.yml');
const tempDirs = [];

after(async () => {
  for (const dir of tempDirs) await fs.rm(dir, { recursive: true, force: true });
});

function git(cwd, ...args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
}

// A working repo with no tags of its own, whose origin has `tags`, and a fake npm on PATH
async function releaseCheckout(tags) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'release-dist-tag-'));
  tempDirs.push(dir);
  const origin = path.join(dir, 'origin');
  const work = path.join(dir, 'work');
  const bin = path.join(dir, 'bin');
  await Promise.all([origin, work, bin].map((folder) => fs.mkdir(folder)));
  git(origin, 'init', '-q');
  git(origin, 'config', 'user.email', 'test@example.com');
  git(origin, 'config', 'user.name', 'test');
  // Lightweight unsigned tags, whatever the machine's git config signs
  git(origin, 'config', 'commit.gpgSign', 'false');
  git(origin, 'config', 'tag.gpgSign', 'false');
  git(origin, 'commit', '--allow-empty', '-q', '-m', 'init');
  for (const tag of tags) git(origin, 'tag', tag);
  git(work, 'init', '-q');
  git(work, 'remote', 'add', 'origin', origin);
  await fs.writeFile(path.join(bin, 'npm'), FAKE_NPM, { mode: 0o755 });
  return { work, bin };
}

// FAKE_NPM: versions (prints FAKE_NPM_VERSIONS), e404 or fail; anything but `npm view <package> versions --json` exits 9
const FAKE_NPM = `#!/bin/sh
[ "$1 $3 $4" = "view versions --json" ] || exit 9
echo "$2" > "$FAKE_NPM_PACKAGE"
case "$FAKE_NPM" in
  e404) echo '{"error":{"code":"E404"}}'; echo "npm error code E404" >&2; exit 1 ;;
  fail) echo "npm error code ECONNRESET" >&2; exit 1 ;;
  *) printf '%s\\n' "$FAKE_NPM_VERSIONS" ;;
esac
`;

function run({ work, bin }, npm, args, script = scriptPath) {
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    FAKE_NPM: npm.mode ?? 'versions',
    FAKE_NPM_VERSIONS: JSON.stringify(npm.versions ?? []),
    FAKE_NPM_PACKAGE: path.join(bin, 'package'),
  };
  return spawnSync(process.execPath, [script, ...args], { cwd: work, env, encoding: 'utf8' });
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

test('pre-releases of the newest line take the rc and beta tags and are never the GitHub latest release', () => {
  const rc = { isPrerelease: true, npmTag: 'rc', makeLatest: false };
  const beta = { isPrerelease: true, npmTag: 'beta', makeLatest: false };
  assert.deepEqual(releaseDistTag('2.0.0-rc.1', ['v1.15.5']), rc);
  assert.deepEqual(releaseDistTag('2.0.0-rc.4', ['v1.15.13', 'v2.0.0-rc.3', 'v1.15.14-rc.1']), rc);
  assert.deepEqual(releaseDistTag('2.0.1-rc.1', ['v2.0.0', 'v2.0.0-rc.3']), rc);
  assert.deepEqual(releaseDistTag('1.15.7-rc.2', ['v1.15.6', 'v1.15.7-rc.1']), rc);
  assert.deepEqual(releaseDistTag('2.1.0-beta.1', ['v2.0.0']), beta);
});

test('a pre-release of an older major leaves rc on the newest one', () => {
  const rcOfMajorOne = { isPrerelease: true, npmTag: 'rc-1', makeLatest: false };
  assert.deepEqual(releaseDistTag('1.15.14-rc.1', ['v1.15.13', 'v2.0.0-rc.3']), rcOfMajorOne);
  assert.deepEqual(releaseDistTag('1.15.14-rc.1', ['v1.15.13'], ['1.15.13', '2.0.0-rc.3']), rcOfMajorOne);
  assert.deepEqual(releaseDistTag('1.15.14-rc.2', ['v1.15.13', 'v2.0.0']), rcOfMajorOne);
  assert.equal(releaseDistTag('1.15.14-beta.1', ['v1.15.13', 'v2.0.0-beta.1']).npmTag, 'beta-1');
});

test('a pre-release of an older line of a major names the line', () => {
  assert.equal(releaseDistTag('2.0.6-rc.1', ['v2.0.5', 'v2.1.0']).npmTag, 'rc-2.0');
  assert.equal(releaseDistTag('1.9.1-rc.1', ['v1.10.0', 'v2.0.0']).npmTag, 'rc-1.9');
});

test('a pre-release of one kind does not hold the tag of the other', () => {
  assert.equal(releaseDistTag('1.15.14-beta.1', ['v1.15.13', 'v2.0.0-rc.3']).npmTag, 'beta');
});

test('a re-run after a higher release shipped takes latest-<major>', () => {
  const registry = ['1.15.5', '1.15.6', '2.0.0'];
  assert.equal(releaseDistTag('1.15.6', ['v1.15.5', 'v2.0.0'], registry).npmTag, 'latest-1');
  assert.equal(releaseDistTag('1.15.6', ['v1.15.5', 'v2.0.0'], registry).makeLatest, false);
});

test('a higher release on the registry without its tag still counts', () => {
  assert.deepEqual(releaseDistTag('1.15.6', ['v1.15.5'], ['1.15.5', '2.0.0']), {
    isPrerelease: false,
    npmTag: 'latest-1',
    makeLatest: false,
  });
});

test('the newest stable release takes latest when the registry already has it', () => {
  assert.deepEqual(releaseDistTag('2.0.1', ['v2.0.0'], ['1.15.6', '2.0.0', '2.0.1']), latest);
});

test('pre-releases on the registry do not count for a stable release', () => {
  assert.deepEqual(releaseDistTag('1.15.6', ['v1.15.5'], ['1.15.5', '2.0.0-rc.1', '2.0.0-beta.1']), latest);
});

test('rejects a version that is neither stable, rc nor beta', () => {
  assert.throws(() => releaseDistTag('2.0.0-alpha.1', []), /Expected a version/);
  assert.throws(() => releaseDistTag('v2.0.0', []), /Expected a version/);
});

test("reads origin's tags and the package's registry versions, and prints GITHUB_OUTPUT lines", async () => {
  const checkout = await releaseCheckout(['v1.15.5', 'v2.0.1-rc.1', 'docs/9.9.9']);
  // 2.0.0 is on the registry, but the run that published it never tagged it
  const npm = { versions: ['1.15.5', '2.0.0', '2.0.1-rc.1'] };
  const older = run(checkout, npm, ['1.15.6', '@frontmcp/sdk']);
  assert.equal(older.status, 0, older.stderr);
  assert.equal(older.stdout, 'is_prerelease=false\nnpm_tag=latest-1\nmake_latest=false\n');
  assert.equal((await fs.readFile(path.join(checkout.bin, 'package'), 'utf8')).trim(), '@frontmcp/sdk');

  const newest = run(checkout, npm, ['2.0.1', '@frontmcp/sdk']);
  assert.equal(newest.stdout, 'is_prerelease=false\nnpm_tag=latest\nmake_latest=true\n');
});

test('a pre-release of an older major is printed with the tag of its major', async () => {
  const checkout = await releaseCheckout(['v1.15.13', 'v2.0.0-rc.3']);
  const res = run(checkout, { versions: ['1.15.13', '2.0.0-rc.3'] }, ['1.15.14-rc.1', '@frontmcp/sdk']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'is_prerelease=true\nnpm_tag=rc-1\nmake_latest=false\n');
});

test("a re-run reads origin's tags again, though the checkout has none", async () => {
  const checkout = await releaseCheckout(['v1.15.5', 'v2.0.0']);
  const res = run(checkout, { versions: ['1.15.5', '1.15.6'] }, ['1.15.6', '@frontmcp/plugin-cache']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'is_prerelease=false\nnpm_tag=latest-1\nmake_latest=false\n');
});

test('a single registry version, printed by npm as a string, counts', async () => {
  const checkout = await releaseCheckout(['v1.15.5']);
  const res = run(checkout, { versions: '2.0.0' }, ['1.15.6', '@frontmcp/sdk']);
  assert.equal(res.stdout, 'is_prerelease=false\nnpm_tag=latest-1\nmake_latest=false\n');
});

test('a package npm has never seen (E404) is decided from the tags', async () => {
  const checkout = await releaseCheckout(['v1.15.5']);
  const res = run(checkout, { mode: 'e404' }, ['1.15.6', '@frontmcp/new-package']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'is_prerelease=false\nnpm_tag=latest\nmake_latest=true\n');
});

test('any other npm failure stops it, so no tag is guessed', async () => {
  const checkout = await releaseCheckout(['v1.15.5']);
  const res = run(checkout, { mode: 'fail' }, ['1.15.6', '@frontmcp/sdk']);
  assert.equal(res.status, 1);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /npm view @frontmcp\/sdk versions failed/);
});

test('publish and finalize decide the tags when they write, not in prepare', async () => {
  const { jobs } = parse(await fs.readFile(workflowPath, 'utf8'));
  const publish = jobs.publish.steps.find((step) => step.run?.includes('npm publish'));
  assert.match(publish.run, /node scripts\/release-dist-tag\.mjs "\$VERSION" "\$NAME"/);
  assert.doesNotMatch(JSON.stringify(jobs.publish), /needs\.prepare\.outputs\.npm_tag/);
  assert.match(jobs.publish.steps[0].with['sparse-checkout'], /^scripts\/release-dist-tag\.mjs$/m);

  const release = jobs.finalize.steps.findIndex((step) => step.name === 'Create GitHub Release');
  const decide = jobs.finalize.steps.findIndex((step) => step.id === 'latest');
  assert.ok(decide >= 0 && decide < release, 'finalize decides make_latest before the release step');
  assert.match(jobs.finalize.steps[decide].run, /node scripts\/release-dist-tag\.mjs "\$VERSION" @frontmcp\/sdk/);
  assert.equal(jobs.finalize.steps[release].with.make_latest, '${{ steps.latest.outputs.make_latest }}');
});

test('stable runs of publish-release.yml share one concurrency group across release branches', async () => {
  const { concurrency } = parse(await fs.readFile(workflowPath, 'utf8'));
  const expression = /^\$\{\{(.*)\}\}$/s.exec(concurrency.group)?.[1];
  assert.ok(expression, `expected an expression, got ${concurrency.group}`);
  // This GitHub expression is also valid JavaScript once format() is defined
  const group = new Function('inputs', 'github', 'format', `return ${expression}`);
  const format = (text, ...args) => text.replace(/\{(\d+)\}/g, (_, index) => args[Number(index)]);
  const groupOf = (releaseType, ref) => group({ release_type: releaseType }, { ref }, format);

  assert.equal(groupOf('stable', 'refs/heads/release/1.15.x'), 'publish-release-stable');
  assert.equal(groupOf('stable', 'refs/heads/release/2.0.x'), 'publish-release-stable');
  assert.equal(groupOf('rc', 'refs/heads/release/2.0.x'), 'publish-release-refs/heads/release/2.0.x');
  assert.equal(groupOf('beta', 'refs/heads/release/1.15.x'), 'publish-release-refs/heads/release/1.15.x');
  assert.equal(concurrency['cancel-in-progress'], false);
});

test('runs as a CLI from a checkout whose path contains #', async () => {
  const checkout = await releaseCheckout(['v1.15.5', 'v2.0.0']);
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'release-dist-tag-#-'));
  tempDirs.push(folder);
  const copy = path.join(folder, 'release-dist-tag.mjs');
  await fs.copyFile(scriptPath, copy);

  const res = run(checkout, { versions: ['1.15.5', '2.0.0'] }, ['1.15.6', '@frontmcp/sdk'], copy);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'is_prerelease=false\nnpm_tag=latest-1\nmake_latest=false\n');
});

test('exits non-zero without a version and package, or with an invalid version', async () => {
  const checkout = await releaseCheckout([]);
  assert.equal(run(checkout, {}, []).status, 2);
  assert.equal(run(checkout, {}, ['1.15.6']).status, 2);
  const invalid = run(checkout, {}, ['not-a-version', '@frontmcp/sdk']);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Expected a version/);
});
