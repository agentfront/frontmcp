import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  conflictBranch,
  decideExistingBranch,
  decideLocalRun,
  findHandoffIssue,
  handoffIssueKey,
  isTransientFailure,
  localCommand,
  localPreflight,
  localSteps,
  parsePullRequestList,
  planStack,
  refreshLockfile,
  renderBranchLeftAlone,
  renderCreatedComment,
  renderHandoff,
  renderHandoffIssue,
  renderHandoffWarning,
  renderIssue,
  renderLocalConflict,
  renderPullRequest,
  renderRefusal,
  renderSingleCreatedComment,
  renderSinglePullRequest,
  renderWorkflowFilesHandoff,
  runQuietly,
  shellQuote,
  singleBranch,
  singleStackNote,
  stackBranch,
  stackMode,
  withRetry,
  WORKFLOW_COMMITTER,
  workflowFiles,
  worktreeHolding,
} from './cherry-pick-stack.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(__dirname, 'cherry-pick-stack.mjs');
const workflowPath = path.join(__dirname, '..', '.github', 'workflows', 'cherry-pick-prompt.yml');

function entry(number, state = 'merged') {
  return {
    number,
    title: `fix(sdk): change ${number}`,
    state: state === 'open' ? 'open' : 'closed',
    merged_at: state === 'merged' ? '2026-11-04T23:22:41Z' : null,
    user: { login: 'octocat', id: 583231 },
  };
}

function stackOf(entries, baseRef = 'release/1.11.x') {
  return { number: 1084, base: { ref: baseRef }, open: false, pull_requests: entries };
}

describe('stackMode', () => {
  test('a PR in no stack, or in a stack of one, gets its own cherry-pick', () => {
    assert.deepEqual(stackMode([], 1069), { mode: 'single' });
    assert.deepEqual(stackMode([stackOf([entry(1069)])], 1069), { mode: 'single' });
  });

  test("the stack's top PR is the one that acts", () => {
    const stacks = [stackOf([entry(1072), entry(1073), entry(1104)])];
    assert.deepEqual(stackMode(stacks, 1104), { mode: 'stack-top', stack: 1084, top: 1104 });
  });

  test('a PR below the top only names the stack and its top', () => {
    const stacks = [stackOf([entry(1072), entry(1073), entry(1104)])];
    assert.deepEqual(stackMode(stacks, 1073), { mode: 'stack-member', stack: 1084, top: 1104 });
  });

  test('a top PR closed without merging leaves the PR below it as the top', () => {
    const stacks = [stackOf([entry(1072), entry(1073), entry(1104, 'closed')])];
    assert.equal(stackMode(stacks, 1073).mode, 'stack-top');
  });

  test('a stack that is not on a release or next branch is skipped', () => {
    const stacks = [stackOf([entry(1072), entry(1073)], 'main')];
    assert.deepEqual(stackMode(stacks, 1073), { mode: 'skip', stack: 1084 });
    assert.equal(stackMode([stackOf([entry(1), entry(2)], 'next/2.0')], 2).mode, 'stack-top');
  });
});

describe('planStack', () => {
  test('includes the merged PRs bottom to top, with their authors', () => {
    const plan = planStack(stackOf([entry(1072), entry(1083), entry(1078)]));
    assert.equal(plan.releaseBranch, 'release/1.11.x');
    assert.deepEqual(
      plan.pullRequests.map((pullRequest) => pullRequest.number),
      [1072, 1083, 1078],
    );
    assert.deepEqual(plan.pullRequests[0], {
      number: 1072,
      title: 'fix(sdk): change 1072',
      author: 'octocat',
      authorId: 583231,
    });
  });

  test('a partly merged stack lists the open and the closed PRs apart', () => {
    const plan = planStack(stackOf([entry(1072), entry(1073, 'closed'), entry(1074), entry(1075, 'open')]));
    assert.deepEqual(
      plan.pullRequests.map((pullRequest) => pullRequest.number),
      [1072, 1074],
    );
    assert.deepEqual(plan.open, [1075]);
    assert.deepEqual(plan.closed, [1073]);
  });

  test('a list of PRs keeps those, in stack order', () => {
    const plan = planStack(stackOf([entry(1072), entry(1073), entry(1074), entry(1075, 'open')]), [1074, 1072, 1075]);
    assert.deepEqual(
      plan.pullRequests.map((pullRequest) => pullRequest.number),
      [1072, 1074],
    );
    assert.deepEqual(plan.open, [1075]);
  });

  test("names the stack's top PR, past a top PR closed without merging, whatever PRs are kept", () => {
    assert.equal(planStack(stackOf([entry(1072), entry(1073), entry(1074)]), [1072]).top, 1074);
    assert.equal(planStack(stackOf([entry(1072), entry(1073), entry(1074, 'closed')])).top, 1073);
    assert.equal(planStack(stackOf([entry(1072, 'closed')])).top, null);
  });

  test('refuses a PR that is not in the stack, and a stack that is not on a release branch', () => {
    assert.throws(() => planStack(stackOf([entry(1072)]), [1072, 999]), /Not in stack #1084: #999/);
    assert.throws(() => planStack(stackOf([entry(1072)], 'main')), /merges into main/);
  });
});

describe('parsePullRequestList', () => {
  test('reads numbers separated by commas or spaces, with or without #', () => {
    assert.deepEqual(parsePullRequestList('1072, #1073 1074,,'), [1072, 1073, 1074]);
    assert.deepEqual(parsePullRequestList(''), []);
    assert.deepEqual(parsePullRequestList(), []);
  });

  test('refuses anything else', () => {
    assert.throws(() => parsePullRequestList('1072, 10x3'), /Expected a stack or pull request number, got "10x3"/);
  });
});

describe('apply', () => {
  let repo;
  let scratch;
  const shas = {};

  function git(...args) {
    const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  }

  async function commit(subject, file, content) {
    await fs.writeFile(path.join(repo, file), content);
    git('add', '-A');
    git('commit', '-q', '-m', subject);
    return git('rev-parse', 'HEAD');
  }

  async function apply(pullRequests) {
    const planPath = path.join(scratch, 'plan.json');
    const plan = { stack: 1084, releaseBranch: 'release/1.11.x', open: [], closed: [], pullRequests };
    await fs.writeFile(planPath, JSON.stringify(plan));
    const res = spawnSync(process.execPath, [scriptPath, 'apply', planPath], { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  }

  function pullRequest(number, ...commits) {
    return { ...planStack(stackOf([entry(number)])).pullRequests[0], commits };
  }

  before(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-pick-stack-'));
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-pick-stack-plan-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    await commit('chore: start', 'shared.txt', 'shared\n');

    git('checkout', '-q', '-b', 'release');
    shas.first = await commit('fix(sdk): first (#11)', 'first.txt', 'first\n');
    shas.second = await commit('fix(sdk): second (#12)', 'second.txt', 'second\n');
    shas.third = await commit('fix(sdk): third (#13)', 'shared.txt', 'shared, from the release branch\n');
    shas.fourth = await commit('fix(sdk): fourth (#14)', 'fourth.txt', 'fourth\n');
    git('checkout', '-q', '-b', 'topic');
    await commit('feat: topic work', 'topic.txt', 'topic\n');
    git('checkout', '-q', 'release');
    git('merge', '-q', '--no-ff', '-m', 'Merge pull request #15 from topic', 'topic');
    shas.merge = git('rev-parse', 'HEAD');

    git('checkout', '-q', 'main');
    shas.main = await commit('fix(sdk): second, on main', 'second.txt', 'second\n');
  });

  after(async () => {
    await fs.rm(repo, { recursive: true, force: true });
    await fs.rm(scratch, { recursive: true, force: true });
  });

  test('picks each PR as one commit, in order, and skips a PR main already has', async () => {
    git('checkout', '-q', '-B', 'cherry-pick/stack-1084-main', shas.main);
    const result = await apply([
      pullRequest(11, shas.first),
      pullRequest(12, shas.second),
      pullRequest(14, shas.fourth),
      pullRequest(15, shas.merge),
    ]);

    assert.deepEqual(
      result.picked.map((picked) => picked.number),
      [11, 14, 15],
    );
    assert.deepEqual(
      result.alreadyApplied.map((skipped) => skipped.number),
      [12],
    );
    assert.equal(result.conflict, null);
    assert.deepEqual(git('log', '--format=%s', `${shas.main}..HEAD`, '--reverse').split('\n'), [
      'Cherry-pick: fix(sdk): change 11',
      'Cherry-pick: fix(sdk): change 14',
      'Cherry-pick: fix(sdk): change 15',
    ]);
    assert.equal(
      git('log', '-1', '--format=%b', 'HEAD~2'),
      [
        'Cherry-picked from #11 (merged to release/1.11.x)',
        `Original commit: ${shas.first}`,
        '',
        'Co-Authored-By: octocat <583231+octocat@users.noreply.github.com>',
      ].join('\n'),
    );
    assert.equal(git('show', 'HEAD:topic.txt'), 'topic');
  });

  test('skips a PR main records as cherry-picked, although picking it again would conflict', async () => {
    git('checkout', '-q', '-B', 'picked-main', shas.main);
    await commit(
      'Cherry-pick: fix(sdk): third\n\nCherry-picked from #13 (merged to release/1.11.x)',
      'shared.txt',
      'x\n',
    );
    const start = await commit('fix(sdk): shared, edited again on main', 'shared.txt', 'shared, edited again\n');
    git('checkout', '-q', '-B', 'cherry-pick/stack-1084-main', start);

    const result = await apply([pullRequest(13, shas.third), pullRequest(14, shas.fourth)]);

    assert.equal(result.conflict, null);
    assert.deepEqual(
      result.alreadyApplied.map((skipped) => skipped.number),
      [13],
    );
    assert.deepEqual(
      result.picked.map((picked) => picked.number),
      [14],
    );
  });

  test('stops at a conflict, keeps what it picked, and leaves a clean tree', async () => {
    git('checkout', '-q', '-B', 'conflicting-main', shas.main);
    const start = await commit('fix(sdk): shared, on main', 'shared.txt', 'shared, from main\n');
    git('checkout', '-q', '-B', 'cherry-pick/stack-1084-main', start);

    const result = await apply([
      pullRequest(11, shas.first),
      pullRequest(13, shas.third),
      pullRequest(14, shas.fourth),
    ]);

    assert.equal(result.conflict.number, 13);
    assert.deepEqual(
      result.picked.map((picked) => picked.number),
      [11],
    );
    assert.deepEqual(
      result.remaining.map((remaining) => [remaining.number, remaining.commits]),
      [
        [13, [shas.third]],
        [14, [shas.fourth]],
      ],
    );
    assert.equal(git('rev-parse', 'HEAD~1'), start);
    assert.equal(git('status', '--porcelain'), '');
  });
});

describe('render', () => {
  const picked = [entry(1072), entry(1073), entry(1074)].map((merged) => ({
    ...planStack(stackOf([merged])).pullRequests[0],
    commits: [`sha${merged.number}`],
  }));
  const base = { stack: 1084, releaseBranch: 'release/1.11.x', pullRequests: picked, open: [], closed: [] };

  test('the PR names the stack and its range, and lists the picked, the skipped and the unmerged PRs', () => {
    const result = { ...base, picked: picked.slice(1), alreadyApplied: picked.slice(0, 1), open: [1075], closed: [] };
    const { title, body } = renderPullRequest(result, 'main');

    assert.equal(title, 'Cherry-pick: stack #1084 (#1072–#1074)');
    assert.match(body, /### Pull requests\n- #1073 fix\(sdk\): change 1073 \(@octocat\)\n- #1074 /);
    assert.match(body, /### Already on `main`, skipped\n- #1072 /);
    assert.match(body, /### Not merged when this ran, left out\n- #1075\n/);
  });

  test('the issue names the PR that conflicted and the commits still to pick', () => {
    const result = {
      ...base,
      picked: picked.slice(0, 1),
      alreadyApplied: [],
      conflict: picked[1],
      remaining: picked.slice(1),
    };
    const { title, body } = renderIssue(result, 'main', 'cherry-pick/stack-1084-main');

    assert.equal(title, 'Manual cherry-pick needed: stack #1084 (#1072–#1074)');
    assert.match(body, /stopped at a merge conflict on #1073/);
    assert.match(body, /\*\*Picked so far:\*\* #1072, on the branch `cherry-pick\/stack-1084-main`/);
    assert.match(body, /git cherry-pick sha1073 {2}# #1073\ngit cherry-pick sha1074 {2}# #1074\n/);
    assert.match(
      body,
      /yarn install --mode=update-lockfile\ngit add -A && \(git diff --cached --quiet \|\| git commit -m /,
    );
    assert.match(body, /`stack: 1084`/);
  });

  test('an issue for picks that change workflow files starts from the target branch, as nothing was pushed', () => {
    const result = {
      ...base,
      picked: picked.slice(0, 1),
      alreadyApplied: [],
      conflict: picked[1],
      remaining: picked.slice(1),
    };
    const { body } = renderIssue(result, 'main', 'cherry-pick/stack-1084-main', { pushed: false });

    assert.match(body, /\*\*Picked so far:\*\* #1072, not pushed: the picks change workflow files/);
    assert.match(body, /git checkout -b cherry-pick\/stack-1084-main origin\/main\n/);
    assert.match(
      body,
      /# Cherry-pick the PRs in order[^\n]*\ngit cherry-pick sha1072 {2}# #1072\ngit cherry-pick sha1073 {2}# #1073\n/,
    );
    assert.match(body, /then run `node scripts\/cherry-pick-stack\.mjs local 1084`/);
  });
});

test('the command line refuses an unknown command and a bad number', () => {
  assert.equal(spawnSync(process.execPath, [scriptPath, 'push'], { encoding: 'utf8' }).status, 2);
  const badNumber = spawnSync(process.execPath, [scriptPath, 'mode', 'abc'], { encoding: 'utf8' });
  assert.equal(badNumber.status, 1);
  assert.match(badNumber.stderr, /Expected a stack or pull request number/);
});

describe('workflow files', () => {
  test('keeps the paths under .github/workflows/, sorted and without repeats', () => {
    const paths = [
      '.github/workflows/publish-release.yml',
      'libs/sdk/src/index.ts',
      '.github/actions/setup-node-yarn/action.yml',
      'docs/.github/workflows/example.yml',
      '.github/workflows/cloudflare-deploy-gate.yml',
      '.github/workflows/publish-release.yml',
      '',
    ];
    assert.deepEqual(workflowFiles(paths), [
      '.github/workflows/cloudflare-deploy-gate.yml',
      '.github/workflows/publish-release.yml',
    ]);
    assert.deepEqual(workflowFiles(['yarn.lock', 'package.json']), []);
  });

  describe('the workflow-files command', () => {
    let repo;

    function git(...args) {
      const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout.trim();
    }

    function changed(baseRef) {
      const res = spawnSync(process.execPath, [scriptPath, 'workflow-files', baseRef], { cwd: repo, encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout;
    }

    before(async () => {
      repo = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-pick-workflow-files-'));
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      await fs.mkdir(path.join(repo, '.github', 'workflows'), { recursive: true });
      await fs.writeFile(path.join(repo, '.github', 'workflows', 'old.yml'), 'name: old\non: push\n');
      await fs.writeFile(path.join(repo, 'code.txt'), 'code\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'chore: start');
    });

    after(async () => {
      await fs.rm(repo, { recursive: true, force: true });
    });

    test('prints nothing when the branch changes no workflow file', async () => {
      git('checkout', '-q', '-B', 'code-only', 'main');
      await fs.writeFile(path.join(repo, 'code.txt'), 'changed\n');
      git('commit', '-q', '-am', 'fix: code');
      assert.equal(changed('main'), '');
    });

    test('lists the workflow files the branch changes, a rename under both names', async () => {
      git('checkout', '-q', '-B', 'workflows', 'main');
      git('mv', '.github/workflows/old.yml', '.github/workflows/renamed.yml');
      await fs.writeFile(path.join(repo, '.github', 'workflows', 'added.yml'), 'name: added\non: push\n');
      await fs.writeFile(path.join(repo, 'code.txt'), 'changed\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'ci: workflows');
      assert.equal(
        changed('main'),
        '.github/workflows/added.yml\n.github/workflows/old.yml\n.github/workflows/renamed.yml\n',
      );
    });

    test('lists a workflow file whose name git would quote', async () => {
      git('checkout', '-q', '-B', 'quoted', 'main');
      await fs.writeFile(path.join(repo, '.github', 'workflows', 'déploy "x".yml'), 'name: d\non: push\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'ci: quoted name');
      assert.equal(changed('main'), '.github/workflows/déploy "x".yml\n');
    });
  });

  test('the command for a maintainer names the stack, its kept PRs, or the single PR', () => {
    assert.equal(localCommand('stack', 1668), 'node scripts/cherry-pick-stack.mjs local 1668');
    assert.equal(
      localCommand('stack', 1668, [1651, 1679]),
      'node scripts/cherry-pick-stack.mjs local 1668 --pull-requests 1651,1679',
    );
    assert.equal(localCommand('pull-request', 1667), 'node scripts/cherry-pick-stack.mjs local-pr 1667');
  });

  test("the stack's hand-off names the files, why the run stopped, and the one command", () => {
    const body = renderWorkflowFilesHandoff({
      kind: 'stack',
      number: 1668,
      base: 'main',
      branch: stackBranch(1668, 'main'),
      files: ['.github/workflows/cloudflare-deploy-gate.yml', '.github/workflows/publish-release.yml'],
      releaseBranch: 'release/1.15.x',
    });
    assert.equal(
      body,
      [
        '## Cherry-pick needs a maintainer',
        '',
        'The cherry-pick of stack #1668 onto `main` changes workflow files:',
        '',
        '- `.github/workflows/cloudflare-deploy-gate.yml`',
        '- `.github/workflows/publish-release.yml`',
        '',
        "GitHub Actions' own token can't push changes to workflow files, so this run did not push `cherry-pick/stack-1668-main` or open its PR.",
        '',
        'To finish it, a maintainer runs one command. Run it from the root of a clean checkout of agentfront/frontmcp, on a branch that already has the merged change (for example an up-to-date `release/1.15.x`), signed in to git and `gh`:',
        '',
        '```bash',
        'cd <path-to-your-frontmcp-checkout> && node scripts/cherry-pick-stack.mjs local 1668',
        '```',
        '',
        "It makes the same branch from `main`, cherry-picks the same commits, re-pins the internal versions, pushes the branch, opens the cherry-pick PR and comments on the stack's top PR, as this workflow would have.",
      ].join('\n'),
    );
  });

  test("a single PR's hand-off gives local-pr, and a run for some of a stack keeps those PRs", () => {
    const single = renderWorkflowFilesHandoff({
      kind: 'pull-request',
      number: 1667,
      base: 'main',
      branch: 'fix/esm-once-cherry-pick-main',
      files: ['.github/workflows/push.yml'],
    });
    assert.match(
      single,
      /The cherry-pick of #1667 onto `main` changes workflow files:\n\n- `\.github\/workflows\/push\.yml`\n/,
    );
    assert.match(
      single,
      /```bash\ncd <path-to-your-frontmcp-checkout> && node scripts\/cherry-pick-stack\.mjs local-pr 1667\n```/,
    );
    assert.match(single, /comments on #1667, as this workflow would have\.$/);

    const some = renderWorkflowFilesHandoff({
      kind: 'stack',
      number: 1668,
      base: 'main',
      branch: 'cherry-pick/stack-1668-main',
      files: ['.github/workflows/push.yml'],
      selected: [1651],
    });
    assert.match(some, / && node scripts\/cherry-pick-stack\.mjs local 1668 --pull-requests 1651\n/);
    assert.match(some, /opens the cherry-pick PR, as this workflow would have\.$/);
  });

  test('the render workflow-files command reads the files the check step wrote', async () => {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-pick-handoff-'));
    try {
      const files = path.join(scratch, 'workflow-files.txt');
      await fs.writeFile(files, '.github/workflows/publish-release.yml\n');
      const args = ['render', 'workflow-files', 'stack', '1668', 'main', 'cherry-pick/stack-1668-main', files];
      const res = spawnSync(process.execPath, [scriptPath, ...args, '--pull-requests', ''], { encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /^## Cherry-pick needs a maintainer\n/);
      assert.match(res.stdout, /\n- `\.github\/workflows\/publish-release\.yml`\n/);
      assert.match(res.stdout, / && node scripts\/cherry-pick-stack\.mjs local 1668\n/);
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  });
});

describe('local runs', () => {
  test('refuse a dirty tree', () => {
    assert.match(localPreflight({ dirty: ' M package.json' }), /working tree has changes[\s\S]* M package\.json/);
    assert.equal(localPreflight({ dirty: '' }), null);
  });

  test('take the steps the workflow takes, on the same branch, and never force-push', () => {
    const steps = localSteps('stack', { number: 1668, defaultBranch: 'main' });
    assert.equal(stackBranch(1668, 'main'), 'cherry-pick/stack-1668-main');
    assert.deepEqual(steps.slice(1, 3), [
      'git fetch origin',
      'node scripts/cherry-pick-stack.mjs plan 1668 --pull-requests "" --wait 0',
    ]);
    assert.ok(steps.includes('git checkout --detach origin/main'));
    assert.ok(steps.some((step) => step.endsWith('neither, git switch -c cherry-pick/stack-1668-main')));
    assert.ok(steps.includes('git push origin cherry-pick/stack-1668-main'));
    assert.ok(steps.some((step) => step.startsWith('node scripts/normalize-internal-versions.mjs && yarn install')));
    assert.ok(steps.some((step) => step.includes('--label cherry-pick --label auto-cherry-pick   (up to 3 tries')));
    assert.ok(steps.some((step) => step.startsWith("gh pr comment <the stack's top PR>")));
    assert.ok(!steps.join('\n').includes('--force'));
    const some = localSteps('stack', { number: 1668, defaultBranch: 'main', selected: [1651] });
    assert.ok(!some.some((step) => step.startsWith('gh pr comment')));
    assert.ok(!localSteps('pull-request', { number: 1667, defaultBranch: 'main' }).join('\n').includes('--force'));
  });

  test('--dry-run prints the steps and runs none of them', () => {
    const res = spawnSync(process.execPath, [scriptPath, 'local', '1668', '--dry-run'], {
      cwd: os.tmpdir(),
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /\ngit push origin cherry-pick\/stack-1668-main\n/);
    const single = spawnSync(process.execPath, [scriptPath, 'local-pr', '1667', '--dry-run'], {
      cwd: os.tmpdir(),
      encoding: 'utf8',
    });
    assert.equal(single.status, 0, single.stderr);
    assert.match(single.stdout, /gh pr comment 1667 /);
  });

  test('stop at a conflict with the commands that finish by hand', () => {
    const pullRequests = [11, 13, 14].map((number) => ({
      ...planStack(stackOf([entry(number)])).pullRequests[0],
      commits: [`sha${number}`],
    }));
    const result = {
      stack: 1084,
      releaseBranch: 'release/1.11.x',
      pullRequests,
      open: [],
      closed: [],
      picked: pullRequests.slice(0, 1),
      alreadyApplied: [],
      conflict: pullRequests[1],
      remaining: pullRequests.slice(1),
    };
    const branch = 'cherry-pick/stack-1084-main';
    const title = renderPullRequest(result, 'main').title;
    const text = renderLocalConflict({
      kind: 'stack',
      number: 1084,
      branch,
      base: 'main',
      defaultBranch: 'main',
      result,
      title,
    });
    assert.match(text, /^#13 fix\(sdk\): change 13 conflicts with `main`\. Nothing was pushed\.\n/);
    assert.match(text, /Picked so far, on the local branch cherry-pick\/stack-1084-main: #11\n/);
    assert.match(text, / {2}git cherry-pick sha13 {2}# #13\n {2}git cherry-pick sha14 {2}# #14\n/);
    assert.match(text, /git commit -m 'Cherry-pick: re-pin internal versions to the main line'/);
    assert.match(
      text,
      /gh pr create --base main --head cherry-pick\/stack-1084-main --title 'Cherry-pick: stack #1084 \(#11–#14\)' --label cherry-pick --label auto-cherry-pick/,
    );
    assert.match(text, /run `node scripts\/cherry-pick-stack\.mjs local 1084` again\.$/);

    const single = renderLocalConflict({
      kind: 'pull-request',
      number: 13,
      branch: 'fix/x-cherry-pick-main',
      base: 'main',
      defaultBranch: 'main',
      result: { ...result, picked: [], remaining: [pullRequests[1]] },
      title: 'Cherry-pick: fix(sdk): change 13',
    });
    assert.ok(!single.includes('Picked so far'));

    const hostile = renderLocalConflict({
      kind: 'pull-request',
      number: 13,
      branch: 'fix/x-cherry-pick-main',
      base: 'main',
      defaultBranch: 'main',
      result: { ...result, picked: [], remaining: [pullRequests[1]] },
      title: "Cherry-pick: fix: $(touch /tmp/title-proof) `id` it's",
    });
    assert.ok(hostile.includes(`--title 'Cherry-pick: fix: $(touch /tmp/title-proof) \`id\` it'\\''s'`));
    assert.match(single, /git commit --amend --no-edit/);
  });
});

test('shellQuote makes one inert word of any text', () => {
  for (const text of ['plain', "it's", '$(id) `id` $HOME "q" \\ ;|&', '']) {
    const res = spawnSync('bash', ['-c', `printf %s ${shellQuote(text)}`], { encoding: 'utf8' });
    assert.equal(res.stdout, text);
  }
});

describe("the single-PR job's names and texts", () => {
  test('names the branch after the head branch, as the workflow does', () => {
    assert.equal(singleBranch('fix/esm-once'), 'fix/esm-once-cherry-pick-main');
    assert.equal(singleBranch('feat/a b+c'), 'feat/a-b-c-cherry-pick-main');
    assert.equal(singleBranch('x'.repeat(120)), 'x'.repeat(100));
  });

  test("match the workflow's own PR body and comment", async () => {
    const workflow = (await fs.readFile(workflowPath, 'utf8'))
      .split('\n')
      .map((line) => line.trim())
      .join('\n');
    const escaped = (text) => text.replaceAll('`', '\\`');
    const { title, body } = renderSinglePullRequest({
      number: '$ORIGINAL_PR',
      title: '$PR_TITLE',
      author: '$PR_AUTHOR',
      releaseBranch: '$RELEASE_BRANCH',
      defaultBranch: '$DEFAULT_BRANCH',
      stackNote: '$STACK_NOTE',
    });
    assert.equal(title, 'Cherry-pick: $PR_TITLE');
    assert.ok(
      workflow.includes(escaped(body)),
      'the PR body of the cherry-pick job changed: update renderSinglePullRequest',
    );
    assert.ok(
      workflow.includes(escaped(renderSingleCreatedComment('$DEFAULT_BRANCH'))),
      'the success comment of the cherry-pick job changed: update renderSingleCreatedComment',
    );
    assert.ok(
      workflow.includes(escaped(singleStackNote('$CHERRY_BASE', '$DEFAULT_BRANCH', '$ORIGINAL_PR'))),
      'the stack note of the cherry-pick job changed: update singleStackNote',
    );
    assert.equal(singleStackNote('main', 'main', 1667), '');
  });

  test("the stack's success comment links the cherry-pick PR", () => {
    assert.equal(
      renderCreatedComment(1668, 'main', 'https://github.com/agentfront/frontmcp/pull/1682'),
      [
        '## Cherry-pick Created',
        '',
        'One cherry-pick PR to `main` carries the merged PRs of stack #1668: https://github.com/agentfront/frontmcp/pull/1682',
        '',
        '**Please review and merge if these changes should also be in `main`.**',
        '',
        'If the cherry-pick is not needed, close the PR.',
      ].join('\n'),
    );
  });
});

describe('the hand-off: warning and issue', () => {
  const handoff = {
    kind: 'pull-request',
    number: 1686,
    base: 'main',
    branch: 'fix/cherry-pick-workflow-files-cherry-pick-main',
    files: ['.github/workflows/cherry-pick-prompt.yml'],
    releaseBranch: 'release/1.15.x',
  };

  test('the warning is one annotation line that names the files and the command', () => {
    assert.equal(
      renderHandoffWarning(handoff),
      "::warning title=Cherry-pick not pushed::The cherry-pick of #1686 onto main changes .github/workflows/cherry-pick-prompt.yml. GitHub Actions' own token can't push workflow files, so nothing was pushed and no PR was opened. To finish it, from the root of a clean agentfront/frontmcp checkout: node scripts/cherry-pick-stack.mjs local-pr 1686",
    );
    const odd = renderHandoffWarning({ ...handoff, files: ['.github/workflows/100%\nx.yml'] });
    assert.equal(odd.split('\n').length, 1);
    assert.match(odd, /100%25%0Ax\.yml/);
    assert.match(
      renderHandoffWarning({ ...handoff, kind: 'stack', number: 1668, selected: [1651] }),
      /of stack #1668 onto main .* local 1668 --pull-requests 1651$/,
    );
  });

  test('the issue is titled after the PR or stack, and its body is the hand-off with a key to find it by', () => {
    const { title, body } = renderHandoffIssue(handoff);
    assert.equal(title, 'Cherry-pick of #1686 to main needs a maintainer (workflow files)');
    assert.ok(body.startsWith('## Cherry-pick needs a maintainer\n'));
    assert.match(body, /cd <path-to-your-frontmcp-checkout> && node scripts\/cherry-pick-stack\.mjs local-pr 1686/);
    assert.match(body, /up-to-date `release\/1\.15\.x`/);
    assert.match(body, /### Decision Required\n- \[ \] Cherry-pick is needed - run the command above\n/);
    assert.ok(body.endsWith('\n<!-- cherry-pick-handoff: pull-request 1686 -->'));
    assert.equal(
      renderHandoffIssue({ ...handoff, kind: 'stack', number: 1668 }).title,
      'Cherry-pick of stack #1668 to main needs a maintainer (workflow files)',
    );
  });

  test('an open issue for the same PR or stack is found by its key or its title, and no other', () => {
    const key = handoffIssueKey('pull-request', 1686);
    const byKey = { url: 'https://example.test/issues/1', title: 'renamed by hand', body: `text\n${key}` };
    const byTitle = {
      url: 'https://example.test/issues/2',
      title: 'Cherry-pick of #1686 to main needs a maintainer (workflow files)',
      body: '',
    };
    const others = [
      {
        url: 'https://example.test/issues/3',
        title: 'Manual cherry-pick needed: x',
        body: handoffIssueKey('stack', 1686),
      },
      { url: 'https://example.test/issues/4', title: 'y', body: handoffIssueKey('pull-request', 16860) },
      { url: 'https://example.test/issues/5', title: 'z', body: null },
    ];
    assert.equal(findHandoffIssue([...others, byKey], handoff), byKey);
    assert.equal(findHandoffIssue([...others, byTitle], handoff), byTitle);
    assert.equal(findHandoffIssue(others, handoff), null);
    assert.equal(renderHandoff(handoff, [byKey]).existingIssue, byKey.url);
    assert.equal(renderHandoff(handoff).existingIssue, null);
  });

  test('render handoff prints the comment, the warning, the issue and an open issue as JSON', async () => {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-pick-handoff-json-'));
    try {
      const files = path.join(scratch, 'workflow-files.txt');
      const issues = path.join(scratch, 'open-issues.json');
      await fs.writeFile(files, '.github/workflows/cherry-pick-prompt.yml\n');
      const existing = {
        url: 'https://example.test/issues/9',
        title: 't',
        body: handoffIssueKey('pull-request', 1686),
      };
      await fs.writeFile(issues, JSON.stringify([existing]));
      const args = ['render', 'handoff', 'pull-request', '1686', 'main', handoff.branch, files];
      const res = spawnSync(
        process.execPath,
        [scriptPath, ...args, '--release-branch', 'release/1.15.x', '--open-issues', issues],
        { encoding: 'utf8' },
      );
      assert.equal(res.status, 0, res.stderr);
      const out = JSON.parse(res.stdout);
      assert.equal(out.comment, renderHandoffIssue(handoff).body.split('\n\n### Decision Required')[0]);
      assert.equal(out.warning, renderHandoffWarning(handoff));
      assert.equal(out.issue.title, 'Cherry-pick of #1686 to main needs a maintainer (workflow files)');
      assert.equal(out.existingIssue, existing.url);
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  });

  test('the workflow warns instead of noting, and opens the issue from render handoff in both jobs', async () => {
    const workflow = await fs.readFile(workflowPath, 'utf8');
    assert.ok(!workflow.includes('::notice::'));
    assert.equal(workflow.match(/render handoff (pull-request|stack) /g).length, 2);
    assert.equal(workflow.match(/jq -r \.warning "\$HANDOFF"/g).length, 2);
    assert.equal(workflow.match(/\.existingIssue \/\/ ""/g).length, 2);
  });
});

describe('local runs: reuse, resume and refusals', () => {
  test('stop early when an open PR already uses the pushed branch, and pick otherwise', () => {
    const url = 'https://example.test/pull/1';
    assert.deepEqual(decideLocalRun({ remote: { tree: 'a' }, openPullRequest: url }), { action: 'done', url });
    assert.deepEqual(decideLocalRun({}), { action: 'pick' });
    assert.deepEqual(decideLocalRun({ local: { tree: 'a' } }), { action: 'pick' });
  });

  test('push a fresh branch, or a leftover local branch that holds the same picks', () => {
    assert.deepEqual(decideLocalRun({ fresh: 'a' }), { action: 'push', from: 'fresh' });
    assert.deepEqual(decideLocalRun({ local: { tree: 'a' }, fresh: 'a' }), { action: 'push', from: 'local' });
    assert.deepEqual(decideLocalRun({ local: { tree: 'b' }, fresh: 'a' }), {
      action: 'refuse',
      reason: 'local-differs',
    });
  });

  test('open the PR for a pushed branch with the same picks and no PR, after a failed gh pr create', () => {
    assert.deepEqual(decideLocalRun({ remote: { tree: 'a' }, fresh: 'a' }), { action: 'open-pull-request' });
  });

  test('refuse a pushed branch that differs from the fresh picks, also when the local branch is the same as it', () => {
    const refuse = { action: 'refuse', reason: 'remote-differs' };
    assert.deepEqual(decideLocalRun({ remote: { tree: 'b' }, local: { tree: 'b' }, fresh: 'a' }), refuse);
    assert.deepEqual(decideLocalRun({ remote: { tree: 'b' }, local: { tree: 'c' }, fresh: 'a' }), refuse);
    assert.deepEqual(decideLocalRun({ remote: { tree: 'b' }, fresh: 'a' }), refuse);
  });

  test('a run that stops at a conflict leaves its picks on a branch name that is free', () => {
    const taken =
      (...names) =>
      (name) =>
        names.includes(name);
    assert.equal(conflictBranch('fix/x', taken()), 'fix/x');
    assert.equal(conflictBranch('fix/x', taken('fix/x')), 'fix/x-retry');
    assert.equal(conflictBranch('fix/x', taken('fix/x', 'fix/x-retry', 'fix/x-retry-2')), 'fix/x-retry-3');
  });

  test('find the worktree that has a branch checked out', () => {
    const porcelain = [
      'worktree /repos/frontmcp',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      'worktree /repos/wt/cherry',
      'HEAD 2222222222222222222222222222222222222222',
      'branch refs/heads/fix/x-cherry-pick-main',
      '',
      'worktree /repos/wt/detached',
      'HEAD 3333333333333333333333333333333333333333',
      'detached',
      '',
    ].join('\n');
    assert.equal(worktreeHolding(porcelain, 'fix/x-cherry-pick-main'), '/repos/wt/cherry');
    assert.equal(worktreeHolding(porcelain, 'main'), '/repos/frontmcp');
    assert.equal(worktreeHolding(porcelain, 'fix/x'), null);
  });

  test('a refusal says how to go on, switching a worktree off the branch first', () => {
    const base = {
      branch: 'fix/x-cherry-pick-main',
      subject: '#1686',
      command: 'node scripts/cherry-pick-stack.mjs local-pr 1686',
      releaseBranch: 'release/1.15.x',
    };
    assert.equal(
      renderRefusal({ ...base, reason: 'local-differs', worktree: '/repos/wt/cherry' }),
      [
        'A local branch fix/x-cherry-pick-main already exists, and it differs from a fresh cherry-pick of #1686.',
        'If nothing on it is needed, delete it and run this again:',
        "  git -C '/repos/wt/cherry' checkout --detach origin/release/1.15.x   # the worktree that has it checked out",
        '  git branch -D fix/x-cherry-pick-main',
        '  node scripts/cherry-pick-stack.mjs local-pr 1686',
        'To keep it, rename it instead: git branch -m fix/x-cherry-pick-main fix/x-cherry-pick-main-old',
      ].join('\n'),
    );
    assert.ok(!renderRefusal({ ...base, reason: 'local-differs' }).includes('git -C'));
    assert.equal(
      renderRefusal({ ...base, reason: 'remote-differs' }),
      [
        'origin already has the branch fix/x-cherry-pick-main, no open PR uses it, and it differs from a fresh cherry-pick of #1686.',
        'Check that nothing on it is needed, then delete it and run this again:',
        '  git push origin --delete fix/x-cherry-pick-main',
        '  node scripts/cherry-pick-stack.mjs local-pr 1686',
      ].join('\n'),
    );
  });
});

describe('local-pr in a checkout', () => {
  const branch = 'fix/x-cherry-pick-main';
  let scratch;
  let repo;
  let env;

  function git(...args) {
    const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  }

  async function commit(file, content, message) {
    await fs.writeFile(path.join(repo, file), content);
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  }

  function localPr() {
    const script = path.join(repo, 'scripts', 'cherry-pick-stack.mjs');
    return spawnSync(process.execPath, [script, 'local-pr', '7'], { cwd: repo, encoding: 'utf8', env });
  }

  /** `main` and `release/1.0.x` with one PR (#7) merged to the release branch, and stand-ins for gh and yarn. */
  beforeEach(async () => {
    scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-pick-local-')));
    repo = path.join(scratch, 'repo');
    const bin = path.join(scratch, 'bin');
    await fs.mkdir(bin);
    env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GH_LOG: path.join(scratch, 'gh.log') };
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main', path.join(scratch, 'origin.git')]);
    spawnSync('git', ['clone', '-q', path.join(scratch, 'origin.git'), repo]);
    git('config', 'user.email', 'maintainer@example.com');
    git('config', 'user.name', 'Maintainer');
    await fs.mkdir(path.join(repo, 'scripts'));
    for (const file of ['cherry-pick-stack.mjs', 'cherry-pick-commits.mjs']) {
      await fs.copyFile(path.join(__dirname, file), path.join(repo, 'scripts', file));
    }
    await fs.writeFile(path.join(repo, 'scripts', 'normalize-internal-versions.mjs'), '');
    await commit('shared.txt', 'start\n', 'start');
    git('push', '-q', 'origin', 'HEAD:refs/heads/main');
    git('checkout', '-q', '-b', 'release/1.0.x');
    const merged = await commit('shared.txt', 'changed by #7\n', 'fix: x (#7)');
    git('push', '-q', 'origin', 'release/1.0.x');
    git('fetch', '-q', 'origin');

    const pullRequest = {
      title: 'fix: x',
      merged_at: '2026-11-04T23:22:41Z',
      merge_commit_sha: merged,
      base: { ref: 'release/1.0.x' },
      head: { ref: 'fix/x' },
      user: { login: 'octocat', id: 583231 },
    };
    await fs.writeFile(path.join(scratch, 'pr.json'), JSON.stringify(pullRequest));
    const gh = [
      '#!/bin/sh',
      'echo "$1 $2" >> "$GH_LOG"',
      'case "$1 $2" in',
      '  "repo view") echo main ;;',
      `  "api "*) cat "${path.join(scratch, 'pr.json')}" ;;`,
      '  "pr list") ;;',
      '  "pr create") echo https://example.test/pull/8 ;;',
      '  "pr comment") ;;',
      '  *) echo "unexpected: gh $*" >&2; exit 1 ;;',
      'esac',
      '',
    ];
    await fs.writeFile(path.join(bin, 'gh'), gh.join('\n'), { mode: 0o755 });
    await fs.writeFile(path.join(bin, 'yarn'), '#!/bin/sh\n', { mode: 0o755 });
  });

  afterEach(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
  });

  async function changeMain(file, content) {
    git('checkout', '-q', '--detach', 'origin/main');
    await commit(file, content, `change ${file}`);
    git('push', '-q', 'origin', 'HEAD:refs/heads/main');
    git('checkout', '-q', 'release/1.0.x');
  }

  test('a rerun does not open a PR for a pushed branch that lacks what a fresh pick has', async () => {
    const first = localPr();
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout.trim(), 'https://example.test/pull/8');
    git('checkout', '-q', 'release/1.0.x');

    // The same picks: the PR of the pushed branch is opened. From another base: refused, and nothing is opened.
    const again = localPr();
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stderr, /origin already has fix\/x-cherry-pick-main with these picks/);
    git('checkout', '-q', 'release/1.0.x');
    await changeMain('other.txt', 'new on main\n');
    await fs.rm(env.GH_LOG);
    const refused = localPr();
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /it differs from a fresh cherry-pick of #7/);
    assert.ok(!(await fs.readFile(env.GH_LOG, 'utf8')).includes('pr create'));
    assert.equal(git('symbolic-ref', '--short', 'HEAD'), 'release/1.0.x');
  });

  for (const where of ['here', 'on origin']) {
    test(`a conflict leaves the picks on a branch of their own when the branch exists ${where}`, async () => {
      await changeMain('shared.txt', 'changed on main\n');
      const kept = git('rev-parse', 'origin/release/1.0.x');
      if (where === 'here') git('branch', branch, kept);
      else git('push', '-q', 'origin', `${kept}:refs/heads/${branch}`);

      const res = localPr();
      assert.equal(res.status, 1);
      assert.equal(git('symbolic-ref', '--short', 'HEAD'), `${branch}-retry`);
      assert.equal(git('rev-parse', where === 'here' ? branch : `origin/${branch}`), kept);
      assert.match(
        res.stderr,
        /fix\/x-cherry-pick-main already exists, so the picks so far are on fix\/x-cherry-pick-main-retry\./,
      );
      assert.match(res.stderr, /\n {2}git push origin fix\/x-cherry-pick-main-retry\n/);
      assert.match(res.stderr, / --head fix\/x-cherry-pick-main-retry /);
      assert.match(res.stderr, /git branch -D fix\/x-cherry-pick-main-retry\)/);
    });
  }

  test('a conflict on a branch that is new keeps its name', async () => {
    await changeMain('shared.txt', 'changed on main\n');
    const res = localPr();
    assert.equal(res.status, 1);
    assert.equal(git('symbolic-ref', '--short', 'HEAD'), branch);
    assert.match(res.stderr, /\n {2}git push origin fix\/x-cherry-pick-main\n/);
  });
});

describe('local runs: retries and quiet yarn', () => {
  const noWait = async () => {};

  test('tell a transient gh failure from one that would fail again', () => {
    assert.ok(isTransientFailure('gh pr create failed: Post "https://api.github.com/graphql": unexpected EOF'));
    assert.ok(isTransientFailure('HTTP 502: Bad Gateway'));
    assert.ok(isTransientFailure('read tcp: i/o timeout'));
    assert.ok(!isTransientFailure('a pull request for branch "x" into branch "main" already exists'));
    assert.ok(!isTransientFailure('HTTP 422: Validation Failed'));
  });

  test('retry a transient failure up to three tries in all', async () => {
    const calls = [];
    const waits = [];
    const logs = [];
    const result = await withRetry(
      (attempt) => {
        calls.push(attempt);
        if (attempt < 3) throw new Error('gh pr create failed: unexpected EOF');
        return 'https://example.test/pull/2';
      },
      { wait: async (ms) => waits.push(ms), log: (line) => logs.push(line), label: 'gh pr create', delayMs: 10 },
    );
    assert.equal(result, 'https://example.test/pull/2');
    assert.deepEqual(calls, [1, 2, 3]);
    assert.deepEqual(waits, [10, 20]);
    assert.deepEqual(logs, [
      'gh pr create failed (unexpected EOF); trying again, 2 of 3',
      'gh pr create failed (unexpected EOF); trying again, 3 of 3',
    ]);
  });

  test('give up after three transient failures, and at once on any other', async () => {
    let calls = 0;
    await assert.rejects(
      withRetry(
        () => {
          calls += 1;
          throw new Error('unexpected EOF');
        },
        { wait: noWait, log: () => {} },
      ),
      /unexpected EOF/,
    );
    assert.equal(calls, 3);
    calls = 0;
    await assert.rejects(
      withRetry(
        () => {
          calls += 1;
          throw new Error('HTTP 422: Validation Failed');
        },
        { wait: noWait, log: () => {} },
      ),
      /422/,
    );
    assert.equal(calls, 1);
  });

  test("keep yarn's output back, and print one line about the lockfile", () => {
    const peerWarnings = Array.from({ length: 90 }, (_, i) => `➤ YN0002: peer warning ${i}`).join('\n');
    for (const [diffStatus, line] of [
      [0, 'lockfile unchanged'],
      [1, 'lockfile updated'],
    ]) {
      const calls = [];
      const logs = [];
      const runner = (command, args) => {
        calls.push([command, ...args].join(' '));
        return command === 'yarn' ? { status: 0, stdout: peerWarnings, stderr: '' } : { status: diffStatus };
      };
      assert.equal(refreshLockfile({ runner, log: (text) => logs.push(text) }), diffStatus === 1);
      assert.deepEqual(logs, [line]);
      assert.deepEqual(calls, ['yarn install --mode=update-lockfile', 'git diff --quiet -- yarn.lock']);
    }
  });

  test("show yarn's output when it fails", () => {
    const runner = () => ({ status: 1, stdout: '➤ YN0002: peer warning\n', stderr: '➤ YN0001: RequestError\n' });
    assert.throws(
      () => refreshLockfile({ runner, log: () => assert.fail('nothing is logged on a failure') }),
      /yarn install --mode=update-lockfile failed:\n➤ YN0002: peer warning\n➤ YN0001: RequestError$/,
    );
    assert.deepEqual(
      runQuietly('true', [], () => ({ status: 0, stdout: 'hidden' })),
      { status: 0, stdout: 'hidden' },
    );
  });
});

test('--help says where to run the local commands', () => {
  const res = spawnSync(process.execPath, [scriptPath, '--help'], { cwd: os.tmpdir(), encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /local-pr <pr-number> \[--dry-run\]/);
  assert.match(
    res.stdout,
    /Run them from the root of a clean checkout of agentfront\/frontmcp, on a branch that already has the merged change \(for example an up-to-date release\/<line>\.x\)/,
  );
});

describe('the cherry-pick branch on origin', () => {
  const url = 'https://github.com/agentfront/frontmcp/pull/1727';
  const sha = '1f672e5d7c837f72bb5495a37721a4fc62fe47fd';
  const other = 'maintainer@example.com';

  test('make the branch when origin has none', () => {
    assert.deepEqual(decideExistingBranch({ sha: '' }), { action: 'create' });
    assert.deepEqual(decideExistingBranch({}), { action: 'create' });
  });

  test('leave a branch an open PR uses alone, whoever made its commits (#1727)', () => {
    const open = [{ url, state: 'OPEN', headRefOid: sha }];
    const keep = { action: 'keep', reason: 'open-pull-request', pullRequest: url };
    assert.deepEqual(decideExistingBranch({ sha, pullRequests: open, committers: [other] }), keep);
    assert.deepEqual(decideExistingBranch({ sha, pullRequests: open, committers: [WORKFLOW_COMMITTER] }), keep);
    assert.deepEqual(decideExistingBranch({ sha, pullRequests: open, committers: [] }), keep);
    const closedThenOpen = [{ url: 'https://example.test/pull/1', state: 'CLOSED', headRefOid: 'a' }, ...open];
    assert.deepEqual(decideExistingBranch({ sha, pullRequests: closedThenOpen, committers: [other] }), keep);
  });

  test('leave a branch an open PR is based on alone, whatever became of its own PR', () => {
    const basedOnBranch = [{ url, state: 'OPEN', headRefOid: 'its own' }];
    const keep = { action: 'keep', reason: 'base-of-pull-request', pullRequest: url };
    const merged = [{ url: `${url}1`, state: 'MERGED', headRefOid: sha }];
    assert.deepEqual(decideExistingBranch({ sha, basedOnBranch, committers: [] }), keep);
    assert.deepEqual(decideExistingBranch({ sha, basedOnBranch, committers: [WORKFLOW_COMMITTER] }), keep);
    assert.deepEqual(decideExistingBranch({ sha, basedOnBranch, pullRequests: merged, committers: [other] }), keep);
  });

  test('start over on a branch with no open PR whose commits nothing needs', () => {
    assert.deepEqual(decideExistingBranch({ sha, committers: [] }), { action: 'replace', reason: 'on-base' });
    assert.deepEqual(
      decideExistingBranch({ sha, pullRequests: [{ url, state: 'MERGED', headRefOid: sha }], committers: [other] }),
      { action: 'replace', reason: 'merged' },
    );
    assert.deepEqual(
      decideExistingBranch({
        sha,
        pullRequests: [{ url, state: 'CLOSED', headRefOid: sha }],
        committers: [WORKFLOW_COMMITTER, WORKFLOW_COMMITTER],
      }),
      { action: 'replace', reason: 'leftover' },
    );
  });

  test('leave a branch with no open PR and commits the workflow did not make', () => {
    const leave = { action: 'leave', reason: 'other-commits' };
    assert.deepEqual(decideExistingBranch({ sha, committers: [WORKFLOW_COMMITTER, other] }), leave);
    assert.deepEqual(
      decideExistingBranch({ sha, pullRequests: [{ url, state: 'CLOSED', headRefOid: sha }], committers: [other] }),
      leave,
    );
    // A merged PR from an older head says nothing about the commits pushed since.
    assert.deepEqual(
      decideExistingBranch({ sha, pullRequests: [{ url, state: 'MERGED', headRefOid: 'older' }], committers: [other] }),
      leave,
    );
  });

  test("the workflow's own commits are the ones it makes", async () => {
    const workflow = await fs.readFile(workflowPath, 'utf8');
    const emails = [...workflow.matchAll(/git config user\.email "([^"]+)"/g)].map((match) => match[1]);
    assert.equal(emails.length, 2);
    assert.deepEqual([...new Set(emails)], [WORKFLOW_COMMITTER]);
  });

  test('the comment names the open PR, or the branch and how to go on', () => {
    const stack = { kind: 'stack', number: 1724, branch: 'cherry-pick/stack-1724-main', base: 'main' };
    assert.equal(
      renderBranchLeftAlone({ action: 'keep', pullRequest: url }, stack),
      [
        '## Cherry-pick PR already open',
        '',
        `${url} already uses \`cherry-pick/stack-1724-main\`, so this run left that branch and its PR as they are: it did not cherry-pick stack #1724 again, push, or open an issue.`,
        '',
        'If that PR is missing changes of stack #1724, merge or close it first, then run the **Cherry-pick to main** workflow by hand with `stack: 1724`.',
      ].join('\n'),
    );
    const single = { kind: 'pull-request', number: 1686, branch: 'fix/x-cherry-pick-main', base: 'main' };
    assert.equal(
      renderBranchLeftAlone({ action: 'keep', reason: 'base-of-pull-request', pullRequest: url }, single),
      [
        '## Cherry-pick branch left as it is',
        '',
        `${url} is open against \`fix/x-cherry-pick-main\`, and deleting that branch would close it, so this run left the branch alone: it did not cherry-pick #1686, push, or open an issue.`,
        '',
        'If `main` still needs #1686, merge or close that PR first, or give it another base, then run `node scripts/cherry-pick-stack.mjs local-pr 1686` from a checkout of the release branch.',
      ].join('\n'),
    );
    assert.equal(
      renderBranchLeftAlone({ action: 'leave' }, single),
      [
        '## Cherry-pick branch left as it is',
        '',
        '`fix/x-cherry-pick-main` is already on origin with commits this workflow did not make, and no open PR uses it, so this run left it alone: it did not cherry-pick #1686, push, or open an issue.',
        '',
        'If it holds the cherry-pick, open its PR against `main`. If nothing on it is needed, delete it (`git push origin --delete fix/x-cherry-pick-main`), then run `node scripts/cherry-pick-stack.mjs local-pr 1686` from a checkout of the release branch.',
      ].join('\n'),
    );
  });

  test('a stack PR left out of the cherry-pick says to merge or close it before a run by hand', () => {
    const picked = [{ number: 1709, title: 'fix(sdk): errors', author: 'octocat', commits: ['a'] }];
    const result = { stack: 1724, releaseBranch: 'release/1.15.x', pullRequests: picked, picked, alreadyApplied: [] };
    Object.assign(result, { open: [1726], closed: [] });
    assert.match(
      renderPullRequest(result, 'main').body,
      /To cherry-pick them once they merge, merge or close this PR, then run the \*\*Cherry-pick to main\*\* workflow by hand with `stack: 1724`\./,
    );
  });

  test('both jobs ask the script before they delete the branch, and delete only the head they checked', async () => {
    const workflow = await fs.readFile(workflowPath, 'utf8');
    assert.ok(!workflow.includes('git push origin --delete'), 'an unguarded delete of the cherry-pick branch');
    assert.equal(workflow.match(/node "\$CHERRY_PICK_STACK" branch (stack|pull-request) /g).length, 2);
    const deletes = workflow.match(/^.*--delete "\$CHERRY_BRANCH".*$/gm);
    assert.equal(deletes.length, 2);
    for (const line of deletes) {
      assert.match(
        line,
        /git push --force-with-lease="refs\/heads\/\$CHERRY_BRANCH:\$\(jq -r \.sha "\$BRANCH_STATE"\)" origin --delete/,
      );
    }
    assert.equal(workflow.match(/outputs\.left_alone == 'true'/g).length, 2);
  });

  test("both jobs run this revision's copy of the script, kept before they check out another revision", async () => {
    const workflow = await fs.readFile(workflowPath, 'utf8');
    for (const job of ['cherry-pick', 'cherry-pick-stack']) {
      const start = workflow.indexOf(`\n  ${job}:\n`);
      assert.ok(start >= 0, `job ${job}`);
      const next = workflow.slice(start + 1).search(/\n  [a-z-]+:\n/);
      const body = next < 0 ? workflow.slice(start) : workflow.slice(start, start + 1 + next);
      const pin = body.indexOf(
        'cp scripts/cherry-pick-stack.mjs scripts/cherry-pick-commits.mjs "$RUNNER_TEMP/cherry-pick-scripts/"',
      );
      assert.ok(pin >= 0, `${job} keeps its own copy of the scripts`);
      assert.ok(pin < body.indexOf('git checkout'), `${job} keeps the copy before it checks out another revision`);
      assert.ok(!/^\s*[^#\s].*node scripts\/cherry-pick-stack\.mjs /m.test(body), `${job} runs the checked-out script`);
      assert.ok(body.includes('node "$CHERRY_PICK_STACK" '), `${job} runs the kept copy`);
    }
  });

  test('the kept copy runs from a folder of its own', async () => {
    const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-pick-scripts-')));
    try {
      for (const file of ['cherry-pick-stack.mjs', 'cherry-pick-commits.mjs']) {
        await fs.copyFile(path.join(__dirname, file), path.join(folder, file));
      }
      const res = spawnSync(process.execPath, [path.join(folder, 'cherry-pick-stack.mjs'), 'mode', 'abc'], {
        cwd: folder,
        encoding: 'utf8',
      });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /Expected a stack or pull request number, got "abc"/);
    } finally {
      await fs.rm(folder, { recursive: true, force: true });
    }
  });

  describe('the branch command', () => {
    let scratch;
    let origin;
    let repo;
    let bin;

    function git(cwd, ...args) {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout.trim();
    }

    function commitAs(email, file) {
      git(repo, '-c', `user.email=${email}`, '-c', 'user.name=Someone', 'commit', '-q', '--allow-empty', '-m', file);
      return git(repo, 'rev-parse', 'HEAD');
    }

    function branch(pullRequests = [], basedOnBranch = [], kind = 'stack') {
      const res = spawnSync(
        process.execPath,
        [scriptPath, 'branch', kind, '1724', 'cherry-pick/stack-1724-main', 'main'],
        {
          cwd: repo,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH}`,
            FAKE_BRANCH: 'cherry-pick/stack-1724-main',
            // GitHub answers with one page, the newest first
            FAKE_PRS: JSON.stringify(pullRequests.slice(0, 100)),
            FAKE_OPEN_PRS: JSON.stringify(pullRequests.filter(({ state }) => state === 'OPEN')),
            FAKE_BASED_PRS: JSON.stringify(basedOnBranch),
          },
        },
      );
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout);
    }

    before(async () => {
      scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-pick-branch-'));
      origin = path.join(scratch, 'origin.git');
      repo = path.join(scratch, 'repo');
      bin = path.join(scratch, 'bin');
      git(scratch, 'init', '-q', '--bare', '-b', 'main', origin);
      git(scratch, 'clone', '-q', origin, repo);
      commitAs('test@example.com', 'start');
      git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
      // A stand-in for gh: `gh pr list` prints the PRs the test gives it, those from the branch (all of them or the
      // open ones) or those onto it.
      await fs.mkdir(bin);
      const answers = [
        '#!/bin/sh',
        'case "$*" in',
        '  "pr list --head $FAKE_BRANCH --state all "*) printf "%s" "$FAKE_PRS" ;;',
        '  "pr list --head $FAKE_BRANCH --state open "*) printf "%s" "$FAKE_OPEN_PRS" ;;',
        '  "pr list --base $FAKE_BRANCH --state open "*) printf "%s" "$FAKE_BASED_PRS" ;;',
        '  *) echo "unexpected: gh $*" >&2; exit 1 ;;',
        'esac',
        '',
      ];
      await fs.writeFile(path.join(bin, 'gh'), answers.join('\n'), { mode: 0o755 });
    });

    after(async () => {
      await fs.rm(scratch, { recursive: true, force: true });
    });

    test('a branch whose name only ends the same is not the branch', () => {
      git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/old/cherry-pick/stack-1724-main');
      assert.deepEqual(branch(), { action: 'create', sha: '', comment: '' });
    });

    test('keep the branch of an open PR made by hand, and print the comment naming it', () => {
      git(repo, 'checkout', '-q', '-B', 'by-hand', 'origin/main');
      const sha = commitAs('maintainer@example.com', 'picked by hand');
      git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/cherry-pick/stack-1724-main');
      const url = 'https://github.com/agentfront/frontmcp/pull/1727';
      const out = branch([{ url, state: 'OPEN', headRefOid: sha }]);
      assert.equal(out.action, 'keep');
      assert.equal(out.sha, sha);
      assert.match(
        out.comment,
        /^## Cherry-pick PR already open\n\nhttps:\/\/github\.com\/agentfront\/frontmcp\/pull\/1727 already uses/,
      );
      assert.deepEqual(branch([], [], 'pull-request').action, 'leave');
    });

    test('keep a branch whose open PR is older than a page of its closed ones', () => {
      git(repo, 'checkout', '-q', '-B', 'leftover', 'origin/main');
      const sha = commitAs(WORKFLOW_COMMITTER, 'picked by the workflow');
      git(repo, 'push', '-q', '-f', 'origin', 'HEAD:refs/heads/cherry-pick/stack-1724-main');
      const closed = Array.from({ length: 100 }, (_, i) => ({
        url: `closed ${i}`,
        state: 'CLOSED',
        headRefOid: 'old',
      }));
      const url = 'https://github.com/agentfront/frontmcp/pull/1727';
      const out = branch([...closed, { url, state: 'OPEN', headRefOid: sha }]);
      assert.deepEqual([out.action, out.reason, out.pullRequest], ['keep', 'open-pull-request', url]);
    });

    test('keep the branch an open PR is based on, and print the comment naming that PR', () => {
      const url = 'https://github.com/agentfront/frontmcp/pull/1727';
      const out = branch([], [{ url, state: 'OPEN', headRefOid: 'its own' }]);
      assert.deepEqual([out.action, out.reason, out.pullRequest], ['keep', 'base-of-pull-request', url]);
      assert.ok(
        out.comment.startsWith(
          `## Cherry-pick branch left as it is\n\n${url} is open against \`cherry-pick/stack-1724-main\``,
        ),
      );
    });

    test("replace the workflow's own leftover with no PR, naming the head to delete", () => {
      git(repo, 'checkout', '-q', '-B', 'leftover', 'origin/main');
      commitAs(WORKFLOW_COMMITTER, 'picked by the workflow');
      const sha = commitAs(WORKFLOW_COMMITTER, 're-pin');
      git(repo, 'push', '-q', '-f', 'origin', 'HEAD:refs/heads/cherry-pick/stack-1724-main');
      assert.deepEqual(branch(), { action: 'replace', reason: 'leftover', sha, comment: '' });
    });

    test('replace a branch main already has', () => {
      const sha = git(repo, 'rev-parse', 'origin/main');
      git(repo, 'push', '-q', '-f', 'origin', `${sha}:refs/heads/cherry-pick/stack-1724-main`);
      assert.deepEqual(branch(), { action: 'replace', reason: 'on-base', sha, comment: '' });
    });
  });
});
