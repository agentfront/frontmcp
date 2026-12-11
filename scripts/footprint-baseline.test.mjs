// The footprint job's baseline step of publish-release.yml, run with bash against a fake gh (#1623).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';

const workflow = parse(
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.github/workflows/publish-release.yml'),
    'utf8',
  ),
);
const step = workflow.jobs.footprint.steps.find(({ name }) => name === "Download the previous release's footprint");

// FAKE_VIEW: assets (prints FAKE_ASSETS), missing or error; FAKE_DOWNLOAD: ok or fail. Every call goes to FAKE_LOG.
const FAKE_GH = `#!/bin/sh
echo "$1 $2 $3" >> "$FAKE_LOG"
if [ "$2" = view ]; then
  case "$FAKE_VIEW" in
    assets) printf '%s\\n' "$FAKE_ASSETS"; exit 0 ;;
    missing) echo "release not found" >&2; exit 1 ;;
    *) echo "HTTP 502: Bad Gateway" >&2; exit 1 ;;
  esac
fi
[ "$FAKE_DOWNLOAD" = ok ] || { echo "download failed" >&2; exit 1; }
while [ $# -gt 0 ]; do [ "$1" = --dir ] && dir=$2; shift; done
mkdir -p "$dir" && echo '{}' > "$dir/footprint.json"
`;

function runStep(context, fake) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'footprint-baseline-test-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const bin = path.join(dir, 'bin');
  mkdirSync(repo);
  mkdirSync(bin);
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'tag.gpgSign=false',
        ...args,
      ],
      { cwd: repo, stdio: 'ignore' },
    );
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'release');
  for (const tag of ['v2.0.0', 'v2.0.1']) git('tag', tag);
  writeFileSync(path.join(bin, 'gh'), FAKE_GH);
  writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\n');
  chmodSync(path.join(bin, 'gh'), 0o755);
  chmodSync(path.join(bin, 'sleep'), 0o755);
  writeFileSync(path.join(dir, 'output'), '');
  const run = spawnSync('bash', ['-e', '-c', step.run], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      VERSION: '2.0.2',
      RELEASE_LINE: '2.0',
      GITHUB_REPOSITORY: 'agentfront/frontmcp',
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: path.join(dir, 'output'),
      FAKE_LOG: path.join(dir, 'calls'),
      FAKE_ASSETS: '',
      ...fake,
    },
  });
  const calls = existsSync(path.join(dir, 'calls')) ? readFileSync(path.join(dir, 'calls'), 'utf8') : '';
  return {
    ...run,
    output: readFileSync(path.join(dir, 'output'), 'utf8'),
    calls: calls.trim().split('\n').filter(Boolean),
    baseline: existsSync(path.join(dir, 'previous', 'footprint.json')),
  };
}

test('a footprint.json the release lists but that will not download fails the step after 3 attempts', (context) => {
  const run = runStep(context, {
    FAKE_VIEW: 'assets',
    FAKE_ASSETS: 'sbom-sdk.cdx.json\nfootprint.json',
    FAKE_DOWNLOAD: 'fail',
  });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /::error::Could not read footprint\.json from the v2\.0\.1 release after 3 attempts/);
  assert.equal(run.calls.filter((call) => call === 'release download v2.0.1').length, 3);
  assert.equal(run.output, '');
});

test('a listed footprint.json is downloaded as the baseline of the previous release of the line', (context) => {
  const run = runStep(context, { FAKE_VIEW: 'assets', FAKE_ASSETS: 'footprint.json', FAKE_DOWNLOAD: 'ok' });
  assert.equal(run.status, 0);
  assert.equal(run.output, 'tag=v2.0.1\n');
  assert.equal(run.baseline, true);
});

test('only a release without footprint.json, or no release at all, leaves nothing to compare', (context) => {
  for (const fake of [{ FAKE_VIEW: 'assets', FAKE_ASSETS: 'sbom-sdk.cdx.json' }, { FAKE_VIEW: 'missing' }]) {
    const run = runStep(context, { ...fake, FAKE_DOWNLOAD: 'ok' });
    assert.equal(run.status, 0);
    assert.equal(run.output, '');
    assert.deepEqual(run.calls, ['release view v2.0.1']);
  }
});

test('release metadata that cannot be read fails the step instead of skipping the gate', (context) => {
  const run = runStep(context, { FAKE_VIEW: 'error', FAKE_DOWNLOAD: 'ok' });
  assert.equal(run.status, 1);
  assert.equal(run.calls.length, 3);
  assert.match(run.stderr, /HTTP 502/);
  assert.equal(run.output, '');
});
