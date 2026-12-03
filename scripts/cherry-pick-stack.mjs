#!/usr/bin/env node
/**
 * Makes the one cherry-pick to main that `.github/workflows/cherry-pick-prompt.yml` opens for a GitHub native
 * stack of PRs merged to a release branch, in place of one cherry-pick PR per PR.
 *
 * Usage:
 *   node scripts/cherry-pick-stack.mjs mode <pr-number>
 *   node scripts/cherry-pick-stack.mjs plan <stack-number> [--pull-requests <numbers>] [--wait <seconds>]
 *   node scripts/cherry-pick-stack.mjs apply <plan.json>
 *   node scripts/cherry-pick-stack.mjs render <pull-request|issue> <result.json> <default-branch> <branch> [--not-pushed]
 *   node scripts/cherry-pick-stack.mjs render comment <stack-number> <default-branch> <pr-url>
 *   node scripts/cherry-pick-stack.mjs workflow-files <base-ref>
 *   node scripts/cherry-pick-stack.mjs render workflow-files <stack|pull-request> <number> <base> <branch> <files.txt>
 *     [--pull-requests <numbers>]
 *   node scripts/cherry-pick-stack.mjs local <stack-number> [--pull-requests <numbers>] [--dry-run]
 *   node scripts/cherry-pick-stack.mjs local-pr <pr-number> [--dry-run]
 *
 * `mode` prints `mode=`, `stack=` and `top=` lines for $GITHUB_OUTPUT. The mode is `single` for a PR in no stack
 * of two or more PRs (it gets its own cherry-pick), `stack-top` for the stack's top PR, whose run makes the stack's
 * cherry-pick, `stack-member` for the PRs below it, and `skip` for a stack that is not on a release/* or next/*
 * branch.
 *
 * `plan` prints the stack's merged PRs as JSON, bottom to top, each with the commits that hold its change
 * (scripts/cherry-pick-commits.mjs). `--pull-requests` keeps only those PRs; `--wait` first waits up to that many
 * seconds for the stack's open PRs to merge. It only reads, so it is also the dry run.
 *
 * `apply` cherry-picks the plan onto HEAD, one commit per PR, and stops at the first conflict. It skips a PR HEAD
 * already has: a commit says "Cherry-picked from #<number>", or picking it changes nothing. It prints the result as
 * JSON and never pushes. `render` prints the title and body of the
 * cherry-pick PR, or of the issue for a conflict, as JSON; `render comment` prints the comment for the stack's top PR.
 *
 * `workflow-files` prints the files under .github/workflows/ that HEAD changes compared with the base ref, one per
 * line. GitHub Actions' own token can't push those, so the workflow then posts `render workflow-files` instead of
 * pushing: it names the files and gives the one command a maintainer runs to finish the cherry-pick.
 *
 * `local` and `local-pr` are that command. They do what the workflow does for a stack, or for a single PR, with the
 * maintainer's own git and `gh` login: plan, cherry-pick onto a new branch, re-pin the internal versions, push, open
 * the cherry-pick PR with the same branch name, text and labels, and comment on the PR as the workflow does. They
 * refuse a dirty working tree and a cherry-pick branch that already exists, never force-push, and stop at a conflict.
 * `--dry-run` prints the steps without running them.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { cherryPickCommits } from './cherry-pick-commits.mjs';

const RELEASE_BRANCH = /^(release|next)\//;
const POLL_INTERVAL_MS = 10_000;
const WORKFLOW_NAME = 'Cherry-pick to main';
const WORKFLOWS_DIR = '.github/workflows/';
const SCRIPT = 'node scripts/cherry-pick-stack.mjs';
const LABELS = ['cherry-pick', 'auto-cherry-pick'];

function run(command, args) {
  const res = spawnSync(command, args, { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed: ${(res.stderr || res.stdout).trim()}`);
  }
  return res.stdout.trim();
}

function parseNumber(text = '') {
  const match = /^#?(\d+)$/.exec(text.trim());
  if (!match) throw new Error(`Expected a stack or pull request number, got "${text}"`);
  return Number(match[1]);
}

export function parsePullRequestList(text = '') {
  return text
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(parseNumber);
}

function isClosedUnmerged(pullRequest) {
  return pullRequest.state === 'closed' && !pullRequest.merged_at;
}

export function stackMode(stacks, prNumber) {
  const stack = stacks.find((candidate) => candidate.pull_requests.some((entry) => entry.number === prNumber));
  if (!stack || stack.pull_requests.length < 2) return { mode: 'single' };
  if (!RELEASE_BRANCH.test(stack.base.ref)) return { mode: 'skip', stack: stack.number };
  const mergeable = stack.pull_requests.filter((entry) => entry.number === prNumber || !isClosedUnmerged(entry));
  const top = mergeable[mergeable.length - 1].number;
  return { mode: top === prNumber ? 'stack-top' : 'stack-member', stack: stack.number, top };
}

export function planStack(stack, selected = []) {
  if (!RELEASE_BRANCH.test(stack.base.ref)) {
    throw new Error(`Stack #${stack.number} merges into ${stack.base.ref}, not a release/* or next/* branch`);
  }
  const outside = selected.filter((number) => !stack.pull_requests.some((entry) => entry.number === number));
  if (outside.length > 0) throw new Error(`Not in stack #${stack.number}: #${outside.join(', #')}`);

  const chosen = stack.pull_requests.filter((entry) => selected.length === 0 || selected.includes(entry.number));
  const top = stack.pull_requests.filter((entry) => !isClosedUnmerged(entry)).pop();
  return {
    stack: stack.number,
    releaseBranch: stack.base.ref,
    top: top ? top.number : null,
    pullRequests: chosen
      .filter((entry) => entry.merged_at)
      .map(({ number, title, user }) => ({ number, title, author: user.login, authorId: user.id })),
    open: chosen.filter((entry) => entry.state === 'open').map((entry) => entry.number),
    closed: chosen.filter(isClosedUnmerged).map((entry) => entry.number),
  };
}

function fetchStack(stackNumber) {
  return JSON.parse(run('gh', ['api', `repos/{owner}/{repo}/stacks/${stackNumber}`]));
}

function mergeCommitOf(prNumber) {
  return run('gh', ['api', `repos/{owner}/{repo}/pulls/${prNumber}`, '--jq', '.merge_commit_sha']);
}

async function planWithCommits(stackNumber, selected, waitSeconds) {
  const deadline = Date.now() + waitSeconds * 1000;
  let plan = planStack(fetchStack(stackNumber), selected);
  while (plan.open.length > 0 && Date.now() < deadline) {
    console.error(`Waiting for #${plan.open.join(', #')} to merge`);
    await sleep(POLL_INTERVAL_MS);
    plan = planStack(fetchStack(stackNumber), selected);
  }
  if (plan.pullRequests.length === 0) throw new Error(`Stack #${stackNumber} has no merged PR to cherry-pick`);

  const pullRequests = plan.pullRequests.map((pullRequest) => ({
    ...pullRequest,
    commits: cherryPickCommits(mergeCommitOf(pullRequest.number), pullRequest.number),
  }));
  return { ...plan, pullRequests };
}

function printMode(prNumber) {
  let stacks = [];
  try {
    stacks = JSON.parse(run('gh', ['api', `repos/{owner}/{repo}/stacks?pull_request=${prNumber}`]));
  } catch (err) {
    console.error(
      `::warning::Could not read the stack of #${prNumber}, so it gets its own cherry-pick: ${err.message}`,
    );
  }
  const { mode, stack = '', top = '' } = stackMode(stacks, prNumber);
  console.log(`mode=${mode}\nstack=${stack}\ntop=${top}`);
}

function isMergeCommit(sha) {
  return run('git', ['rev-list', '--parents', '-n1', sha]).split(/\s+/).length > 2;
}

function commitMessage(pullRequest, releaseBranch) {
  return [
    `Cherry-pick: ${pullRequest.title}`,
    '',
    `Cherry-picked from #${pullRequest.number} (merged to ${releaseBranch})`,
    `Original commit: ${pullRequest.commits.join(' ')}`,
    '',
    `Co-Authored-By: ${pullRequest.author} <${pullRequest.authorId}+${pullRequest.author}@users.noreply.github.com>`,
  ].join('\n');
}

function hasCherryPickOf(prNumber) {
  const grep = `--grep=Cherry-picked from #${prNumber} (`;
  return run('git', ['log', '-n1', '--format=%H', '--fixed-strings', grep, 'HEAD']) !== '';
}

export function applyPlan(plan) {
  const picked = [];
  const alreadyApplied = [];
  for (const [index, pullRequest] of plan.pullRequests.entries()) {
    if (hasCherryPickOf(pullRequest.number)) {
      console.error(`#${pullRequest.number} was cherry-picked already`);
      alreadyApplied.push(pullRequest);
      continue;
    }
    const mainline = isMergeCommit(pullRequest.commits[0]) ? ['-m', '1'] : [];
    const pick = spawnSync('git', ['cherry-pick', '--no-commit', ...mainline, ...pullRequest.commits], {
      encoding: 'utf8',
    });
    if (pick.status !== 0) {
      console.error(`#${pullRequest.number} conflicts: ${(pick.stderr || pick.stdout).trim()}`);
      spawnSync('git', ['cherry-pick', '--abort']);
      run('git', ['reset', '--hard', '--quiet', 'HEAD']);
      return { ...plan, picked, alreadyApplied, conflict: pullRequest, remaining: plan.pullRequests.slice(index) };
    }
    if (spawnSync('git', ['diff', '--cached', '--quiet']).status === 0) {
      console.error(`#${pullRequest.number} is already applied`);
      alreadyApplied.push(pullRequest);
      continue;
    }
    run('git', ['commit', '--quiet', '--message', commitMessage(pullRequest, plan.releaseBranch)]);
    console.error(`#${pullRequest.number} picked`);
    picked.push(pullRequest);
  }
  return { ...plan, picked, alreadyApplied, conflict: null, remaining: [] };
}

function pullRequestRange(pullRequests) {
  const first = pullRequests[0].number;
  const last = pullRequests[pullRequests.length - 1].number;
  return first === last ? `#${first}` : `#${first}–#${last}`;
}

function pullRequestTitle(result) {
  return `Cherry-pick: stack #${result.stack} (${pullRequestRange(result.pullRequests)})`;
}

function listOf(pullRequests) {
  return pullRequests.map((pullRequest) => `- #${pullRequest.number} ${pullRequest.title} (@${pullRequest.author})`);
}

function rerunHint(stack) {
  return `run the **${WORKFLOW_NAME}** workflow by hand with \`stack: ${stack}\``;
}

export function renderPullRequest(result, defaultBranch) {
  const notMerged = [...result.open, ...result.closed];
  const body = [
    `## Cherry-pick to ${defaultBranch}`,
    '',
    `This PR cherry-picks stack #${result.stack}, merged to \`${result.releaseBranch}\`: one commit per PR, bottom to top.`,
    '',
    '### Pull requests',
    ...listOf(result.picked),
  ];
  if (result.alreadyApplied.length > 0) {
    body.push('', `### Already on \`${defaultBranch}\`, skipped`, ...listOf(result.alreadyApplied));
  }
  if (notMerged.length > 0) {
    body.push(
      '',
      '### Not merged when this ran, left out',
      ...notMerged.map((number) => `- #${number}`),
      '',
      `To cherry-pick them once they merge, ${rerunHint(result.stack)}.`,
    );
  }
  body.push(
    '',
    '### Action Required',
    `Please review this cherry-pick to ensure it applies correctly to \`${defaultBranch}\`.`,
    '',
    `If the changes are NOT needed in \`${defaultBranch}\`, close this PR.`,
    '',
    '---',
    '_This PR was automatically created by the cherry-pick workflow._',
  );
  return { title: pullRequestTitle(result), body: body.join('\n') };
}

export function renderIssue(result, defaultBranch, branch, { pushed = true } = {}) {
  const { conflict } = result;
  const pickedSoFar = result.picked.map((pullRequest) => `#${pullRequest.number}`).join(', ') || 'none';
  const body = [
    '## Manual Cherry-pick Required',
    '',
    `The automatic cherry-pick of stack #${result.stack} to \`${defaultBranch}\` stopped at a merge conflict on #${conflict.number}.`,
    '',
    '### Stack',
    `- **Stack:** #${result.stack}, merged to \`${result.releaseBranch}\``,
    `- **Conflict:** #${conflict.number} ${conflict.title} (@${conflict.author})`,
    pushed
      ? `- **Picked so far:** ${pickedSoFar}, on the branch \`${branch}\`, with no PR opened`
      : `- **Picked so far:** ${pickedSoFar}, not pushed: the picks change workflow files, which GitHub Actions' own token can't push`,
  ];
  if (result.alreadyApplied.length > 0) {
    const skipped = result.alreadyApplied.map((pullRequest) => `#${pullRequest.number}`).join(', ');
    body.push(`- **Already on \`${defaultBranch}\`, skipped:** ${skipped}`);
  }
  body.push(
    '',
    '### Manual Cherry-pick Instructions',
    '',
    '```bash',
    ...(pushed
      ? ['# Start from what was picked so far', 'git fetch origin', `git checkout -b ${branch} origin/${branch}`]
      : [`# Start from ${defaultBranch}`, 'git fetch origin', `git checkout -b ${branch} origin/${defaultBranch}`]),
    '',
    `# Cherry-pick the ${pushed ? 'remaining ' : ''}PRs in order (use -m 1 for a merge commit)`,
    ...(pushed ? result.remaining : [...result.picked, ...result.remaining]).map(
      (pullRequest) => `git cherry-pick ${pullRequest.commits.join(' ')}  # #${pullRequest.number}`,
    ),
    '# After resolving a conflict: git add . && git cherry-pick --continue',
    '',
    `# Re-pin internal versions to the ${defaultBranch} line, and commit what it changes`,
    'node scripts/normalize-internal-versions.mjs',
    'yarn install --mode=update-lockfile',
    `git add -A && (git diff --cached --quiet || git commit -m "chore: re-pin internal versions to the ${defaultBranch} line")`,
    '',
    '# Push and create PR',
    `git push origin ${branch}`,
    `gh pr create --base ${defaultBranch} --title ${shellQuote(pullRequestTitle(result))}`,
    '```',
    '',
    pushed
      ? `Or fix the conflict on \`${defaultBranch}\`, then ${rerunHint(result.stack)}: it starts again from \`${defaultBranch}\` and skips the PRs \`${defaultBranch}\` already has.`
      : `Or fix the conflict on \`${defaultBranch}\`, then run \`${localCommand('stack', result.stack)}\`: it starts again from \`${defaultBranch}\` and skips the PRs \`${defaultBranch}\` already has.`,
    '',
    '### Decision Required',
    '- [ ] Cherry-pick is needed - resolve conflicts and apply',
    '- [ ] Cherry-pick is NOT needed - close this issue',
    '',
    '---',
    '_This issue was automatically created by the cherry-pick workflow._',
  );
  const range = pullRequestRange(result.pullRequests);
  return { title: `Manual cherry-pick needed: stack #${result.stack} (${range})`, body: body.join('\n') };
}

export function renderCreatedComment(stack, defaultBranch, prUrl) {
  return [
    '## Cherry-pick Created',
    '',
    `One cherry-pick PR to \`${defaultBranch}\` carries the merged PRs of stack #${stack}: ${prUrl}`,
    '',
    `**Please review and merge if these changes should also be in \`${defaultBranch}\`.**`,
    '',
    'If the cherry-pick is not needed, close the PR.',
  ].join('\n');
}

/** The branch the stack's cherry-pick is made on. */
export function stackBranch(stack, defaultBranch) {
  return `cherry-pick/stack-${stack}-${defaultBranch}`;
}

// The single-PR job's texts (the `cherry-pick` job of .github/workflows/cherry-pick-prompt.yml), for `local-pr`.

/** The branch a single PR's cherry-pick is made on, named after the PR's head branch as the workflow names it. */
export function singleBranch(headRef) {
  return `${headRef}-cherry-pick-main`.replace(/[^a-zA-Z0-9._/-]/g, '-').slice(0, 100);
}

export function singleStackNote(cherryBase, defaultBranch, number) {
  if (cherryBase === defaultBranch) return '';
  return `It is based on \`${cherryBase}\`, the open cherry-pick of the PR #${number} was stacked on: merge that one first.`;
}

export function renderSinglePullRequest({ number, title, author, releaseBranch, defaultBranch, stackNote }) {
  const body = [
    '## Cherry-pick to main',
    '',
    `This PR cherry-picks the changes from #${number} which was merged to \`${releaseBranch}\`.`,
    '',
    '### Original PR',
    `- **PR:** #${number}`,
    `- **Title:** ${title}`,
    `- **Author:** @${author}`,
    `- **Merged to:** \`${releaseBranch}\``,
    '',
    '### Action Required',
    `Please review this cherry-pick to ensure it applies correctly to \`${defaultBranch}\`.`,
    stackNote,
    '',
    `If the changes are NOT needed in \`${defaultBranch}\`, close this PR.`,
    '',
    '---',
    '_This PR was automatically created by the cherry-pick workflow._',
  ];
  return { title: `Cherry-pick: ${title}`, body: body.join('\n') };
}

export function renderSingleCreatedComment(defaultBranch) {
  return [
    '## Cherry-pick Created',
    '',
    `A cherry-pick PR to \`${defaultBranch}\` has been automatically created.`,
    '',
    `**Please review and merge if this change should also be in \`${defaultBranch}\`.**`,
    '',
    'If the cherry-pick is not needed, close the PR.',
  ].join('\n');
}

// Workflow files: GitHub Actions' own token can't create or update files under .github/workflows/, and no
// `permissions:` key grants that. A cherry-pick that changes them is handed to a maintainer instead.

/** `text` as one single-quoted shell word, so a PR title can't run anything when a maintainer pastes a command. */
export function shellQuote(text) {
  return `'${String(text).replaceAll("'", "'\\''")}'`;
}

/** The paths under .github/workflows/, sorted and without repeats. */
export function workflowFiles(paths) {
  const found = paths.map((file) => file.trim()).filter((file) => file.startsWith(WORKFLOWS_DIR));
  return [...new Set(found)].sort();
}

/** The workflow files HEAD changes compared with `baseRef`, renames listed under both names. */
function changedWorkflowFiles(baseRef) {
  return workflowFiles(
    run('git', ['diff', '-z', '--name-only', '--no-renames', `${baseRef}...HEAD`, '--', WORKFLOWS_DIR]).split('\0'),
  );
}

/** The one command a maintainer runs to finish a cherry-pick: `kind` is `stack` or `pull-request`. */
export function localCommand(kind, number, selected = []) {
  if (kind === 'pull-request') return `${SCRIPT} local-pr ${number}`;
  const only = selected.length > 0 ? ` --pull-requests ${selected.join(',')}` : '';
  return `${SCRIPT} local ${number}${only}`;
}

export function renderWorkflowFilesHandoff({ kind, number, base, branch, files, selected = [] }) {
  const subject = kind === 'stack' ? `stack #${number}` : `#${number}`;
  const commented = kind === 'stack' ? "the stack's top PR" : `#${number}`;
  // A run for some of a stack's PRs makes no comment, as the workflow run by hand makes none.
  const commentClause = kind === 'stack' && selected.length > 0 ? '' : ` and comments on ${commented}`;
  return [
    '## Cherry-pick needs a maintainer',
    '',
    `The cherry-pick of ${subject} onto \`${base}\` changes workflow files:`,
    '',
    ...files.map((file) => `- \`${file}\``),
    '',
    `GitHub Actions' own token can't push changes to workflow files, so this run did not push \`${branch}\` or open its PR.`,
    '',
    'To finish it, a maintainer runs this from a clean checkout of the repository, signed in to git and `gh`:',
    '',
    '```bash',
    localCommand(kind, number, selected),
    '```',
    '',
    `It makes the same branch from \`${base}\`, cherry-picks the same commits, re-pins the internal versions, pushes the branch, opens the cherry-pick PR${commentClause}, as this workflow would have.`,
  ].join('\n');
}

// Local runs: `local` and `local-pr`.

/** Why a local run can't start, or null. */
export function localPreflight({ dirty = '', remoteBranchExists = false, localBranchExists = false, branch }) {
  if (dirty) {
    return `The working tree has changes. Commit or discard them first, then run this again:\n${dirty}`;
  }
  if (remoteBranchExists) {
    return [
      `origin already has the branch ${branch}.`,
      'If its cherry-pick PR is open, review that one instead.',
      `To start over, check that nothing on it is needed, delete it with \`git push origin --delete ${branch}\`, and run this again.`,
    ].join('\n');
  }
  if (localBranchExists) {
    return `A local branch ${branch} already exists. If nothing on it is needed, delete it with \`git branch -D ${branch}\`, then run this again.`;
  }
  return null;
}

function repinMessage(defaultBranch, releaseBranch) {
  return [
    `Cherry-pick: re-pin internal versions to the ${defaultBranch} line`,
    `The cherry-picked commits carry the @frontmcp/* versions of ${releaseBranch}.`,
  ];
}

/** What to do when a local run stops at a conflict: nothing was pushed, and HEAD is the cherry-pick branch. */
export function renderLocalConflict({ kind, number, branch, base, defaultBranch, result, title, selected = [] }) {
  const { conflict } = result;
  const picked = result.picked.map((pullRequest) => `#${pullRequest.number}`).join(', ');
  const repin =
    kind === 'stack'
      ? `git add -A && (git diff --cached --quiet || git commit -m ${shellQuote(repinMessage(defaultBranch, result.releaseBranch)[0])})`
      : 'git add -A && (git diff --cached --quiet || git commit --amend --no-edit)';
  return [
    `#${conflict.number} ${conflict.title} conflicts with \`${base}\`. Nothing was pushed.`,
    ...(picked ? [`Picked so far, on the local branch ${branch}: ${picked}`] : []),
    '',
    `To finish by hand, on ${branch}:`,
    '',
    '  # Cherry-pick the remaining PRs in order (use -m 1 for a merge commit)',
    ...result.remaining.map(
      (pullRequest) => `  git cherry-pick ${pullRequest.commits.join(' ')}  # #${pullRequest.number}`,
    ),
    '  # After resolving a conflict: git add . && git cherry-pick --continue',
    '',
    `  # Re-pin internal versions to the ${defaultBranch} line, and commit what it changes`,
    '  node scripts/normalize-internal-versions.mjs',
    '  yarn install --mode=update-lockfile',
    `  ${repin}`,
    '',
    `  git push origin ${branch}`,
    `  gh pr create --base ${base} --head ${branch} --title ${shellQuote(title)} ${LABELS.map((label) => `--label ${label}`).join(' ')}`,
    '',
    `Or fix the conflict on \`${base}\`, delete this branch (git checkout - && git branch -D ${branch}), and run \`${localCommand(kind, number, selected)}\` again.`,
  ].join('\n');
}

/** The steps a local run takes, for `--dry-run`. */
export function localSteps(kind, { number, defaultBranch, selected = [] }) {
  const labels = LABELS.map((label) => `--label ${label}`).join(' ');
  if (kind === 'stack') {
    const branch = stackBranch(number, defaultBranch);
    return [
      'Refuse unless `git status --porcelain` is empty',
      'git fetch origin',
      `${SCRIPT} plan ${number} --pull-requests "${selected.join(',')}" --wait 0`,
      `Refuse if origin or this clone already has the branch ${branch}`,
      `git checkout -b ${branch} origin/${defaultBranch}`,
      `${SCRIPT} apply <plan>   (stop at a conflict, print what to do, push nothing)`,
      'node scripts/normalize-internal-versions.mjs && yarn install --mode=update-lockfile   (commit only if anything changed)',
      `git push origin ${branch}`,
      `gh pr create --base ${defaultBranch} --head ${branch} --title <render pull-request> --body <render pull-request> ${labels}`,
      selected.length > 0
        ? 'No comment on the top PR: a run for some of the stack only, as the workflow run by hand'
        : `gh pr comment <the stack's top PR> --body <render comment>`,
      'Print the PR URL',
    ];
  }
  const branch = `<head branch of #${number}>-cherry-pick-main`;
  return [
    'Refuse unless `git status --porcelain` is empty',
    'git fetch origin',
    `gh api repos/{owner}/{repo}/pulls/${number}   (refuse unless merged into a release/* or next/* line)`,
    `node scripts/cherry-pick-commits.mjs <merge commit> ${number}`,
    `Refuse if origin or this clone already has the branch ${branch}`,
    `git checkout -b ${branch} origin/<${defaultBranch}, or the open cherry-pick of the PR #${number} was stacked on>`,
    'git cherry-pick --no-commit <commits> && git commit   (stop at a conflict, print what to do, push nothing)',
    'node scripts/normalize-internal-versions.mjs && yarn install --mode=update-lockfile   (amend the commit only if anything changed)',
    `git push origin ${branch}`,
    `gh pr create --base <base> --head ${branch} --title "Cherry-pick: <title>" --body <the workflow's body> ${labels}`,
    `gh pr comment ${number} --body <the workflow's "Cherry-pick Created" comment>`,
    'Print the PR URL',
  ];
}

function progress(text) {
  console.error(`\n> ${text}`);
}

function succeeds(command, args) {
  return spawnSync(command, args, { encoding: 'utf8' }).status === 0;
}

function defaultBranchOf(dryRun) {
  if (!dryRun) return run('gh', ['repo', 'view', '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name']);
  const head = spawnSync('git', ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], {
    encoding: 'utf8',
  });
  return head.status === 0 && head.stdout.trim() ? head.stdout.trim().replace(/^origin\//, '') : 'main';
}

function startLocal() {
  process.chdir(run('git', ['rev-parse', '--show-toplevel']));
  const dirty = run('git', ['status', '--porcelain']);
  const refusal = localPreflight({ dirty });
  if (refusal) throw new Error(refusal);
  progress('git fetch origin');
  run('git', ['fetch', '--quiet', 'origin']);
}

function checkoutBranch(branch, base) {
  if (!succeeds('git', ['check-ref-format', '--branch', branch])) throw new Error(`Invalid branch name: ${branch}`);
  const refusal = localPreflight({
    branch,
    remoteBranchExists: run('git', ['ls-remote', '--heads', 'origin', branch]) !== '',
    localBranchExists: succeeds('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]),
  });
  if (refusal) throw new Error(refusal);
  progress(`git checkout -b ${branch} origin/${base}`);
  run('git', ['checkout', '--quiet', '-b', branch, `origin/${base}`]);
}

/** Re-pins the internal versions; returns whether that changed anything (staged, not committed). */
function repin() {
  progress('node scripts/normalize-internal-versions.mjs && yarn install --mode=update-lockfile');
  for (const [command, args] of [
    ['node', ['scripts/normalize-internal-versions.mjs']],
    ['yarn', ['install', '--mode=update-lockfile']],
  ]) {
    const res = spawnSync(command, args, { stdio: ['ignore', 2, 2] });
    if (res.status !== 0) throw new Error(`${command} ${args.join(' ')} failed`);
  }
  if (run('git', ['status', '--porcelain']) === '') {
    console.error('No version drift introduced by this cherry-pick.');
    return false;
  }
  run('git', ['add', '-A']);
  return true;
}

function pushAndOpen({ branch, base, title, body }) {
  progress(`git push origin ${branch}`);
  const push = spawnSync('git', ['push', 'origin', branch], { stdio: ['ignore', 2, 2] });
  if (push.status !== 0) throw new Error(`git push origin ${branch} failed`);
  progress(`gh pr create --base ${base} --head ${branch}`);
  const labels = LABELS.flatMap((label) => ['--label', label]);
  return run('gh', ['pr', 'create', '--base', base, '--head', branch, '--title', title, '--body', body, ...labels]);
}

function comment(prNumber, body) {
  progress(`gh pr comment ${prNumber}`);
  run('gh', ['pr', 'comment', String(prNumber), '--body', body]);
}

function stopAtConflict(details) {
  console.error(`\n${renderLocalConflict(details)}`);
  process.exitCode = 1;
}

async function localStack(stackNumber, selected, dryRun) {
  const defaultBranch = defaultBranchOf(dryRun);
  if (dryRun) {
    console.log(localSteps('stack', { number: stackNumber, defaultBranch, selected }).join('\n'));
    return;
  }
  startLocal();
  progress(`${SCRIPT} plan ${stackNumber} --pull-requests "${selected.join(',')}" --wait 0`);
  const plan = await planWithCommits(stackNumber, selected, 0);
  const branch = stackBranch(plan.stack, defaultBranch);
  checkoutBranch(branch, defaultBranch);

  progress(`${SCRIPT} apply <plan>`);
  const result = applyPlan(plan);
  const pullRequest = renderPullRequest(result, defaultBranch);
  if (result.conflict) {
    const base = defaultBranch;
    stopAtConflict({
      kind: 'stack',
      number: plan.stack,
      branch,
      base,
      defaultBranch,
      result,
      selected,
      ...pullRequest,
    });
    return;
  }
  if (result.picked.length === 0) {
    const applied = result.alreadyApplied.map((entry) => `#${entry.number}`).join(', ');
    console.error(`\n${defaultBranch} already has the changes of ${applied} (stack #${plan.stack}): nothing to push.`);
    return;
  }
  if (repin()) {
    run('git', ['commit', '--quiet', ...repinMessage(defaultBranch, plan.releaseBranch).flatMap((m) => ['-m', m])]);
  }

  const prUrl = pushAndOpen({ branch, base: defaultBranch, ...pullRequest });
  if (selected.length === 0 && plan.pullRequests.some((entry) => entry.number === plan.top)) {
    comment(plan.top, renderCreatedComment(plan.stack, defaultBranch, prUrl));
  }
  console.log(prUrl);
}

function singleTarget(pullRequest, defaultBranch) {
  if (RELEASE_BRANCH.test(pullRequest.base.ref)) {
    return { releaseBranch: pullRequest.base.ref, cherryBase: defaultBranch };
  }
  // A PR stacked on another PR's branch: its release line is where its merge commit landed, and its cherry-pick
  // builds on the parent's while that one is open, as the workflow's "Resolve target branches" step does.
  const landed = run('git', [
    'for-each-ref',
    '--contains',
    pullRequest.merge_commit_sha,
    '--format=%(refname:lstrip=3)',
    'refs/remotes/origin/release',
    'refs/remotes/origin/next',
  ])
    .split('\n')
    .filter(Boolean);
  if (landed.length !== 1) {
    throw new Error(
      `Merge commit ${pullRequest.merge_commit_sha} is on ${landed.length || 'no'} release/next branch(es); nothing to cherry-pick.`,
    );
  }
  const parent = singleBranch(pullRequest.base.ref);
  const open = run('gh', ['pr', 'list', '--head', parent, '--state', 'open', '--json', 'number', '--jq', 'length']);
  return { releaseBranch: landed[0], cherryBase: open !== '0' ? parent : defaultBranch };
}

async function localPullRequest(prNumber, dryRun) {
  const defaultBranch = defaultBranchOf(dryRun);
  if (dryRun) {
    console.log(localSteps('pull-request', { number: prNumber, defaultBranch }).join('\n'));
    return;
  }
  startLocal();
  progress(`gh api repos/{owner}/{repo}/pulls/${prNumber}`);
  const pr = JSON.parse(run('gh', ['api', `repos/{owner}/{repo}/pulls/${prNumber}`]));
  if (!pr.merged_at) throw new Error(`#${prNumber} is not merged.`);
  if (pr.base.ref === defaultBranch)
    throw new Error(`#${prNumber} merged into ${defaultBranch}: nothing to cherry-pick.`);
  const { releaseBranch, cherryBase } = singleTarget(pr, defaultBranch);
  const commits = cherryPickCommits(pr.merge_commit_sha, prNumber);
  console.error(`Commits holding the change of #${prNumber}: ${commits.join(' ')}`);
  const branch = singleBranch(pr.head.ref);
  checkoutBranch(branch, cherryBase);

  progress(`git cherry-pick --no-commit ${commits.join(' ')}`);
  const entry = { number: prNumber, title: pr.title, author: pr.user.login, authorId: pr.user.id, commits };
  const result = applyPlan({ releaseBranch, pullRequests: [entry] });
  const stackNote = singleStackNote(cherryBase, defaultBranch, prNumber);
  const pullRequest = renderSinglePullRequest({ ...entry, releaseBranch, defaultBranch, stackNote });
  if (result.conflict) {
    const details = { kind: 'pull-request', number: prNumber, branch, base: cherryBase, defaultBranch, result };
    stopAtConflict({ ...details, title: pullRequest.title });
    return;
  }
  if (result.picked.length === 0) {
    console.error(`\n${cherryBase} already has the changes of #${prNumber}: nothing to push.`);
    return;
  }
  if (repin()) run('git', ['commit', '--quiet', '--amend', '--no-edit']);

  const prUrl = pushAndOpen({ branch, base: cherryBase, ...pullRequest });
  comment(prNumber, renderSingleCreatedComment(defaultBranch));
  console.log(prUrl);
}

function readLines(file) {
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n') : [];
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      'pull-requests': { type: 'string', default: '' },
      wait: { type: 'string', default: '0' },
      'not-pushed': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  const [command, ...args] = positionals;
  const selected = parsePullRequestList(values['pull-requests']);
  if (command === 'mode') {
    printMode(parseNumber(args[0]));
  } else if (command === 'plan') {
    print(await planWithCommits(parseNumber(args[0]), selected, parseNumber(values.wait)));
  } else if (command === 'apply') {
    print(applyPlan(readJson(args[0])));
  } else if (command === 'render' && (args[0] === 'pull-request' || args[0] === 'issue')) {
    const [kind, resultFile, defaultBranch, branch] = args;
    const result = readJson(resultFile);
    print(
      kind === 'issue'
        ? renderIssue(result, defaultBranch, branch, { pushed: !values['not-pushed'] })
        : renderPullRequest(result, defaultBranch),
    );
  } else if (command === 'render' && args[0] === 'comment') {
    const [, stack, defaultBranch, prUrl] = args;
    console.log(renderCreatedComment(parseNumber(stack), defaultBranch, prUrl));
  } else if (command === 'render' && args[0] === 'workflow-files' && ['stack', 'pull-request'].includes(args[1])) {
    const [, kind, number, base, branch, filesFile] = args;
    const files = workflowFiles(readLines(filesFile));
    console.log(renderWorkflowFilesHandoff({ kind, number: parseNumber(number), base, branch, files, selected }));
  } else if (command === 'workflow-files' && args[0]) {
    process.stdout.write(
      changedWorkflowFiles(args[0])
        .map((file) => `${file}\n`)
        .join(''),
    );
  } else if (command === 'local') {
    await localStack(parseNumber(args[0]), selected, values['dry-run']);
  } else if (command === 'local-pr') {
    await localPullRequest(parseNumber(args[0]), values['dry-run']);
  } else {
    console.error(
      'Usage: node scripts/cherry-pick-stack.mjs <mode|plan|apply|render|workflow-files|local|local-pr> ... (see the file header)',
    );
    process.exit(2);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
