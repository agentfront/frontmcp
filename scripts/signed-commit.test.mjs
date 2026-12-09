import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(__dirname, 'signed-commit.mjs');
const TOKEN = 'test-token-not-a-secret';

let repo;
let server;
let api;
let requests = [];
let respond = () => ({ status: 500, body: {} });

function git(...args) {
  const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
}

async function write(file, content, mode) {
  await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
  await fs.writeFile(path.join(repo, file), content);
  if (mode) await fs.chmod(path.join(repo, file), mode);
}

function run(...args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: repo,
      env: {
        PATH: process.env.PATH,
        GH_TOKEN: TOKEN,
        GITHUB_REPOSITORY: 'acme/widgets',
        GITHUB_API_URL: api,
        GITHUB_RUN_ID: '42',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) => resolve({ status, stdout: stdout.trim(), stderr }));
  });
}

const commitResult = (oid, tree, isValid = true) => ({
  status: 200,
  body: {
    data: {
      createCommitOnBranch: {
        commit: { oid, tree: { oid: tree }, signature: { isValid, state: isValid ? 'VALID' : 'UNSIGNED' } },
      },
    },
  },
});

before(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), 'signed-commit-'));
  git('init', '-q', '-b', 'release/1.2.x');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  await write('package.json', '{"version":"1.2.0"}\n');
  await write('old.txt', 'old\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const request = {
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: body ? JSON.parse(body) : undefined,
      };
      requests.push(request);
      const { status, body: out } = respond(request);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(status === 204 ? '' : JSON.stringify(out));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  api = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.close();
  await fs.rm(repo, { recursive: true, force: true });
});

afterEach(() => {
  requests = [];
  git('reset', '-q', '--hard', 'HEAD');
  git('checkout', '-q', 'release/1.2.x');
});

async function bumpCommit() {
  git('checkout', '-q', '-B', 'work', 'release/1.2.x');
  await write('package.json', '{"version":"1.2.1"}\n');
  await write('libs/new/package.json', '{}\n');
  await fs.rm(path.join(repo, 'old.txt'));
  git('add', '-A');
  git('commit', '-q', '-m', 'chore(release): bump version to 1.2.1', '-m', 'Synced from release/1.2.x');
  return { base: git('rev-parse', 'HEAD~1'), tree: git('rev-parse', 'HEAD^{tree}') };
}

test('update sends the local commit with the base as expected head', async () => {
  const { base, tree } = await bumpCommit();
  respond = () => commitResult('a'.repeat(40), tree);
  const res = await run('commit', 'release/1.2.x');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, 'a'.repeat(40));
  assert.match(res.stderr, /signed by GitHub/);
  assert.equal(requests.length, 1);
  const [req] = requests;
  assert.equal(req.url, '/graphql');
  assert.equal(req.auth, `Bearer ${TOKEN}`);
  const { input } = req.body.variables;
  assert.equal(input.expectedHeadOid, base);
  assert.deepEqual(input.branch, { repositoryNameWithOwner: 'acme/widgets', branchName: 'release/1.2.x' });
  assert.deepEqual(input.message, {
    headline: 'chore(release): bump version to 1.2.1',
    body: 'Synced from release/1.2.x',
  });
  assert.deepEqual(input.fileChanges.deletions, [{ path: 'old.txt' }]);
  const added = Object.fromEntries(
    input.fileChanges.additions.map((a) => [a.path, Buffer.from(a.contents, 'base64').toString()]),
  );
  assert.deepEqual(added, { 'libs/new/package.json': '{}\n', 'package.json': '{"version":"1.2.1"}\n' });
  assert.ok(!res.stderr.includes(TOKEN) && !res.stdout.includes(TOKEN));
});

test('a commit whose tree differs exits 3', async () => {
  await bumpCommit();
  respond = () => commitResult('b'.repeat(40), 'c'.repeat(40));
  const res = await run('commit', 'release/1.2.x');
  assert.equal(res.status, 3);
  assert.match(res.stderr, /has tree/);
});

test('an unsigned commit is reported as a warning', async () => {
  const { tree } = await bumpCommit();
  respond = () => commitResult('d'.repeat(40), tree, false);
  const res = await run('commit', 'release/1.2.x');
  assert.equal(res.status, 0);
  assert.match(res.stderr, /::warning::.*not signed/);
});

test('a branch that moved fails with exit 1', async () => {
  await bumpCommit();
  respond = () => ({ status: 200, body: { errors: [{ message: 'Expected branch to point to "x" but it did not' }] } });
  const res = await run('commit', 'release/1.2.x');
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Expected branch to point/);
});

test('an executable file is refused before any request', async () => {
  git('checkout', '-q', '-B', 'work', 'release/1.2.x');
  await write('run.sh', '#!/bin/sh\n', 0o755);
  git('add', '-A');
  git('commit', '-q', '-m', 'add script');
  const res = await run('commit', 'release/1.2.x');
  assert.equal(res.status, 1);
  assert.match(res.stderr, /run\.sh: mode 100755/);
  assert.equal(requests.length, 0);
});

test('force commits on a temporary branch, then force-moves the branch once', async () => {
  const { base, tree } = await bumpCommit();
  const oid = 'e'.repeat(40);
  respond = (req) => {
    if (req.url === '/graphql') return commitResult(oid, tree);
    if (req.method === 'POST') return { status: 201, body: {} };
    if (req.method === 'GET') return { status: 200, body: { object: { sha: base } } };
    if (req.method === 'PATCH') return { status: 200, body: {} };
    return { status: 204, body: {} };
  };
  const res = await run('commit', 'cherry-pick/v1.2.1-version-to-main', '--mode', 'force');
  assert.equal(res.status, 0, res.stderr);
  const calls = requests.map((r) => `${r.method} ${r.url}`);
  const temporary = requests[0].body.ref.replace('refs/heads/', '');
  assert.match(temporary, /^signed-commit\/tmp-42-[0-9a-f]{8}$/);
  assert.deepEqual(requests[0].body, { ref: `refs/heads/${temporary}`, sha: base });
  assert.equal(requests[1].body.variables.input.branch.branchName, temporary);
  assert.deepEqual(calls.slice(2), [
    'GET /repos/acme/widgets/git/ref/heads/cherry-pick/v1.2.1-version-to-main',
    'PATCH /repos/acme/widgets/git/refs/heads/cherry-pick/v1.2.1-version-to-main',
    `DELETE /repos/acme/widgets/git/refs/heads/${temporary}`,
  ]);
  assert.deepEqual(requests[3].body, { sha: oid, force: true });
});

test('create fails when the branch exists and still removes the temporary branch', async () => {
  const { tree } = await bumpCommit();
  respond = (req) => {
    if (req.url === '/graphql') return commitResult('f'.repeat(40), tree);
    if (req.method === 'POST' && req.body.ref === 'refs/heads/release/1.3.x') {
      return { status: 422, body: { message: 'Reference already exists' } };
    }
    if (req.method === 'POST') return { status: 201, body: {} };
    return { status: 204, body: {} };
  };
  const res = await run('commit', 'release/1.3.x', '--mode', 'create');
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Reference already exists/);
  assert.equal(requests.at(-1).method, 'DELETE');
});

test('force with a differing tree never moves the branch', async () => {
  await bumpCommit();
  respond = (req) => {
    if (req.url === '/graphql') return commitResult('1'.repeat(40), '2'.repeat(40));
    if (req.method === 'POST') return { status: 201, body: {} };
    return { status: 204, body: {} };
  };
  const res = await run('commit', 'cherry-pick/x', '--mode', 'force');
  assert.equal(res.status, 1);
  assert.ok(!requests.some((r) => r.method === 'PATCH' || r.method === 'GET'));
  assert.equal(requests.at(-1).method, 'DELETE');
});

test('tag creates an annotated tag object, then its ref', async () => {
  const sha = git('rev-parse', 'HEAD');
  respond = (req) =>
    req.url.endsWith('/git/tags')
      ? { status: 201, body: { sha: '9'.repeat(40), verification: { verified: false, reason: 'unsigned' } } }
      : { status: 201, body: {} };
  const res = await run('tag', 'v1.2.1', sha, 'Release v1.2.1');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, '9'.repeat(40));
  assert.deepEqual(requests[0].body, { tag: 'v1.2.1', message: 'Release v1.2.1', object: sha, type: 'commit' });
  assert.deepEqual(requests[1].body, { ref: 'refs/tags/v1.2.1', sha: '9'.repeat(40) });
  assert.match(res.stderr, /not signed \(unsigned\)/);
});

test('tag refuses a bad name or a short sha before any request', async () => {
  assert.equal((await run('tag', 'v1..2', 'a'.repeat(40), 'm')).status, 1);
  assert.equal((await run('tag', 'v1.2.1', 'abc123', 'm')).status, 1);
  assert.equal(requests.length, 0);
});

test('applied prints the ref when the dropped commit is already on it, so a rerun writes nothing', async () => {
  await bumpCommit();
  const local = git('rev-parse', 'HEAD');
  // The branch got the same change as another commit (the first run's API write), with a later commit on top
  git('checkout', '-q', '-B', 'remote', 'release/1.2.x');
  git('cherry-pick', local);
  await write('notes.txt', 'later\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'later');
  const remote = git('rev-parse', 'HEAD');
  const res = await run('applied', local, 'remote');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, remote);
  assert.equal(requests.length, 0);
});

test('applied prints nothing when the ref lacks the change or has another version', async () => {
  await bumpCommit();
  const local = git('rev-parse', 'HEAD');
  let res = await run('applied', local, 'release/1.2.x');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, '');
  git('checkout', '-q', '-B', 'remote', 'release/1.2.x');
  git('cherry-pick', local);
  await write('package.json', '{"version":"1.2.2"}\n');
  git('commit', '-q', '-am', 'bump version to 1.2.2');
  res = await run('applied', local, 'remote');
  assert.equal(res.stdout, '');
  res = await run('applied', '--output=x', 'remote');
  assert.equal(res.status, 1);
});

test('deps-digest changes with a package.json, yarn.lock or .yarnrc.yml, and nothing else', async () => {
  git('checkout', '-q', '-B', 'work', 'release/1.2.x');
  const digest = async () => {
    const res = await run('deps-digest');
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^[0-9a-f]{64}$/);
    return res.stdout;
  };
  const start = await digest();
  await write('notes.txt', 'unrelated\n');
  assert.equal(await digest(), start);
  await write('yarn.lock', 'lock v1\n');
  const withLock = await digest();
  assert.notEqual(withLock, start);
  // The same bytes committed give the same digest, so the SBOM step and the bump step agree
  git('add', '-A');
  git('commit', '-q', '-m', 'lock');
  assert.equal(await digest(), withLock);
  await write('libs/a/package.json', '{"dependencies":{"x":"1.0.1"}}\n');
  assert.notEqual(await digest(), withLock);
  await fs.rm(path.join(repo, 'libs/a'), { recursive: true });
  await write('.yarnrc.yml', 'nodeLinker: node-modules\n');
  assert.notEqual(await digest(), withLock);
  await fs.rm(path.join(repo, '.yarnrc.yml'));
  git('reset', '-q', '--hard', 'release/1.2.x');
  git('clean', '-qfd');
});
