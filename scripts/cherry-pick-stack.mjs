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
 *   node scripts/cherry-pick-stack.mjs branch <stack|pull-request> <number> <branch> <base>
 *   node scripts/cherry-pick-stack.mjs workflow-files <base-ref>
 *   node scripts/cherry-pick-stack.mjs render <workflow-files|handoff> <stack|pull-request> <number> <base> <branch>
 *     <files.txt> [--pull-requests <numbers>] [--release-branch <branch>] [--open-issues <issues.json>]
 *   node scripts/cherry-pick-stack.mjs local <stack-number> [--pull-requests <numbers>] [--dry-run]
 *   node scripts/cherry-pick-stack.mjs local-pr <pr-number> [--dry-run]
 *   node scripts/cherry-pick-stack.mjs --help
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
 * `branch` says, as JSON, what the workflow does with its cherry-pick branch when origin has it already (see
 * `decideExistingBranch`): it never deletes a branch an open PR uses or is based on, and prints the comment for a
 * branch it leaves alone. `<base>` is the branch the pick is made onto, fetched as origin/<base>.
 *
 * `workflow-files` prints the files under .github/workflows/ that HEAD changes compared with the base ref, one per
 * line. GitHub Actions' own token can't push those, so the workflow then hands the cherry-pick to a maintainer
 * instead of pushing. `render handoff` prints, as JSON, the comment (also `render workflow-files`), the warning
 * annotation and the issue that name the files and the one command that finishes the cherry-pick, and the URL of an
 * open hand-off issue for the same PR or stack among `--open-issues`, so a second run doesn't open another.
 *
 * `local` and `local-pr` are that command. They do what the workflow does for a stack, or for a single PR, with the
 * maintainer's own git and `gh` login: plan, cherry-pick onto a new branch, re-pin the internal versions, push, open
 * the cherry-pick PR with the same branch name, text and labels, and comment on the PR as the workflow does. They
 * work in the checkout this script is in: run them from the root of a clean checkout of agentfront/frontmcp, on a
 * branch that already has the merged change (for example an up-to-date release/<line>.x). They refuse a dirty
 * working tree, pick onto a detached HEAD, and then: push a new branch; push a leftover local branch that holds the
 * same picks; open the PR for a pushed branch that holds exactly them and has no PR yet; or refuse a branch that
 * differs, saying how to remove it. They never force-push. A conflict stops them, with the picks so far on a branch
 * the run made. They try `gh pr create` and `gh pr comment` up to three times on a failure that looks transient, and
 * show yarn's output only when it fails. `--dry-run` prints the steps without running them.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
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
      // A run leaves an open PR's branch alone, so this PR has to be merged or closed first.
      `To cherry-pick them once they merge, merge or close this PR, then ${rerunHint(result.stack)}.`,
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

/** Where the local commands run: they and the scripts they call live in this repository. */
export const WHERE_TO_RUN =
  'Run it from the root of a clean checkout of agentfront/frontmcp, on a branch that already has the merged change';

function whereToRun(releaseBranch) {
  const example = releaseBranch ? `an up-to-date \`${releaseBranch}\`` : 'an up-to-date `release/<line>.x`';
  return `${WHERE_TO_RUN} (for example ${example}), signed in to git and \`gh\`:`;
}

/** The command as the hand-off prints it: the `cd` makes a paste in another directory fail at once, not halfway. */
export function handoffCommand(kind, number, selected = []) {
  return `cd <path-to-your-frontmcp-checkout> && ${localCommand(kind, number, selected)}`;
}

export function renderWorkflowFilesHandoff({ kind, number, base, branch, files, selected = [], releaseBranch = '' }) {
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
    `To finish it, a maintainer runs one command. ${whereToRun(releaseBranch)}`,
    '',
    '```bash',
    handoffCommand(kind, number, selected),
    '```',
    '',
    `It makes the same branch from \`${base}\`, cherry-picks the same commits, re-pins the internal versions, pushes the branch, opens the cherry-pick PR${commentClause}, as this workflow would have.`,
  ].join('\n');
}

/** A workflow command's message: `%`, CR and LF escaped, so the whole text stays one annotation. */
function annotationData(text) {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

/** The warning annotation the hand-off prints: it shows at the top of the run page and on the PR's checks. */
export function renderHandoffWarning({ kind, number, base, files, selected = [] }) {
  const subject = kind === 'stack' ? `stack #${number}` : `#${number}`;
  const message = [
    `The cherry-pick of ${subject} onto ${base} changes ${files.join(', ')}.`,
    "GitHub Actions' own token can't push workflow files, so nothing was pushed and no PR was opened.",
    `To finish it, from the root of a clean agentfront/frontmcp checkout: ${localCommand(kind, number, selected)}`,
  ].join(' ');
  return `::warning title=Cherry-pick not pushed::${annotationData(message)}`;
}

/** What marks the hand-off issue of one PR or stack, so a second run finds it instead of opening another. */
export function handoffIssueKey(kind, number) {
  return `<!-- cherry-pick-handoff: ${kind} ${number} -->`;
}

export function handoffIssueTitle(kind, number, base) {
  const subject = kind === 'stack' ? `stack #${number}` : `#${number}`;
  return `Cherry-pick of ${subject} to ${base} needs a maintainer (workflow files)`;
}

export function renderHandoffIssue(handoff) {
  const body = [
    renderWorkflowFilesHandoff(handoff),
    '',
    '### Decision Required',
    '- [ ] Cherry-pick is needed - run the command above',
    '- [ ] Cherry-pick is NOT needed - close this issue',
    '',
    '---',
    '_This issue was automatically created by the cherry-pick workflow._',
    '',
    handoffIssueKey(handoff.kind, handoff.number),
  ];
  return { title: handoffIssueTitle(handoff.kind, handoff.number, handoff.base), body: body.join('\n') };
}

/** The open hand-off issue for this PR or stack among `issues` (`gh issue list --json number,title,body,url`). */
export function findHandoffIssue(issues, { kind, number, base }) {
  const key = handoffIssueKey(kind, number);
  const title = handoffIssueTitle(kind, number, base);
  return issues.find((issue) => (issue.body ?? '').includes(key) || issue.title === title) ?? null;
}

/** Everything the workflow's hand-off step posts, as one JSON object. */
export function renderHandoff(handoff, openIssues = []) {
  const existing = findHandoffIssue(openIssues, handoff);
  return {
    comment: renderWorkflowFilesHandoff(handoff),
    warning: renderHandoffWarning(handoff),
    issue: renderHandoffIssue(handoff),
    existingIssue: existing ? existing.url : null,
  };
}

// The cherry-pick branch on origin, before the workflow picks: `branch`.

/** The committer of the workflow's own commits (its "Configure git user" steps). */
export const WORKFLOW_COMMITTER = 'agentfront[bot]@users.noreply.github.com';

/**
 * What the workflow does with its cherry-pick branch when origin may have it already. `sha` is the branch's head on
 * origin ('' for none), `pullRequests` the PRs from it, `basedOnBranch` the open PRs onto it (`gh pr list --json
 * url,state,headRefOid`) and `committers` the committer emails of its commits the base lacks.
 *
 * `create`: no such branch. `keep`: an open PR uses it (a cherry-pick opened with `local`, or by an earlier run) or is
 * stacked on it, so the run leaves it and that PR alone. `replace`: nothing on it would be lost, as the base has its
 * commits, its merged PR carried them, or they are all the workflow's own leftover picks, so the run deletes it and
 * starts over, as it always did. `leave`: it holds someone else's commits and no open PR, so the run leaves it alone
 * too.
 */
export function decideExistingBranch({ sha = '', pullRequests = [], basedOnBranch = [], committers = [] }) {
  if (!sha) return { action: 'create' };
  const open = pullRequests.find((pullRequest) => pullRequest.state === 'OPEN');
  if (open) return { action: 'keep', reason: 'open-pull-request', pullRequest: open.url };
  if (basedOnBranch.length > 0) {
    return { action: 'keep', reason: 'base-of-pull-request', pullRequest: basedOnBranch[0].url };
  }
  if (committers.length === 0) return { action: 'replace', reason: 'on-base' };
  if (pullRequests.some((pullRequest) => pullRequest.state === 'MERGED' && pullRequest.headRefOid === sha)) {
    return { action: 'replace', reason: 'merged' };
  }
  if (committers.every((email) => email === WORKFLOW_COMMITTER)) return { action: 'replace', reason: 'leftover' };
  return { action: 'leave', reason: 'other-commits' };
}

/** The comment a run that left the branch alone posts on the merged PR, or on the stack's top PR. */
export function renderBranchLeftAlone({ action, reason, pullRequest = null }, { kind, number, branch, base }) {
  const subject = kind === 'stack' ? `stack #${number}` : `#${number}`;
  const rerun =
    kind === 'stack'
      ? rerunHint(number)
      : `run \`${localCommand('pull-request', number)}\` from a checkout of the release branch`;
  if (reason === 'base-of-pull-request') {
    return [
      '## Cherry-pick branch left as it is',
      '',
      `${pullRequest} is open against \`${branch}\`, and deleting that branch would close it, so this run left the branch alone: it did not cherry-pick ${subject}, push, or open an issue.`,
      '',
      `If \`${base}\` still needs ${subject}, merge or close that PR first, or give it another base, then ${rerun}.`,
    ].join('\n');
  }
  if (action === 'keep') {
    return [
      '## Cherry-pick PR already open',
      '',
      `${pullRequest} already uses \`${branch}\`, so this run left that branch and its PR as they are: it did not cherry-pick ${subject} again, push, or open an issue.`,
      '',
      `If that PR is missing changes of ${subject}, merge or close it first, then ${rerun}.`,
    ].join('\n');
  }
  return [
    '## Cherry-pick branch left as it is',
    '',
    `\`${branch}\` is already on origin with commits this workflow did not make, and no open PR uses it, so this run left it alone: it did not cherry-pick ${subject}, push, or open an issue.`,
    '',
    `If it holds the cherry-pick, open its PR against \`${base}\`. If nothing on it is needed, delete it (\`git push origin --delete ${branch}\`), then ${rerun}.`,
  ].join('\n');
}

/** The head of `branch` on origin, or '' when origin has no such branch. */
function remoteHead(branch) {
  const ref = `refs/heads/${branch}`;
  const line = run('git', ['ls-remote', 'origin', ref])
    .split('\n')
    .find((entry) => entry.endsWith(`\t${ref}`));
  return line ? line.split('\t')[0] : '';
}

/** The PRs from a branch (`--head`) or onto it (`--base`) in one state, the newest 100. */
function listPullRequests(side, branch, state) {
  const fields = 'url,state,headRefOid';
  const listed = run('gh', ['pr', 'list', side, branch, '--state', state, '--limit', '100', '--json', fields]);
  return JSON.parse(listed || '[]');
}

/** What `decideExistingBranch` needs, read from origin and GitHub. Any failure stops the run before it deletes. */
function existingBranchFacts(branch, base) {
  const sha = remoteHead(branch);
  if (!sha) return { sha };
  run('git', ['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  const committers = run('git', ['log', '--format=%ce', `origin/${base}..${sha}`])
    .split('\n')
    .filter(Boolean);
  return {
    sha,
    committers,
    // The open ones are asked for on their own: a page of every PR ever made from the branch may lack one of them
    pullRequests: [...listPullRequests('--head', branch, 'open'), ...listPullRequests('--head', branch, 'all')],
    basedOnBranch: listPullRequests('--base', branch, 'open'),
  };
}

// Local runs: `local` and `local-pr`.

/** Why a local run can't start, or null. */
export function localPreflight({ dirty = '' }) {
  if (dirty) {
    return `The working tree has changes. Commit or discard them first, then run this again:\n${dirty}`;
  }
  return null;
}

/**
 * What a local run does with the cherry-pick branch. `remote` is origin's branch ({ tree }) or null, `local` the
 * local branch ({ tree }) or null, `openPullRequest` the URL of an open PR from the branch or null, and `fresh` the
 * tree of the fresh pick, undefined before the pick.
 */
export function decideLocalRun({ remote = null, local = null, openPullRequest = null, fresh }) {
  if (remote && openPullRequest) return { action: 'done', url: openPullRequest };
  if (fresh === undefined) return { action: 'pick' };
  if (remote) {
    // A run whose push worked and whose `gh pr create` failed: open the PR for what is already pushed. Only when it
    // is what this run picked: a branch pushed for other PRs, or from an older base, lacks some of it.
    return remote.tree === fresh ? { action: 'open-pull-request' } : { action: 'refuse', reason: 'remote-differs' };
  }
  if (local) {
    // A run interrupted before its push: the leftover branch holds the same picks.
    return local.tree === fresh ? { action: 'push', from: 'local' } : { action: 'refuse', reason: 'local-differs' };
  }
  return { action: 'push', from: 'fresh' };
}

/** The worktree that has `branch` checked out, from `git worktree list --porcelain`, or null. */
export function worktreeHolding(porcelain, branch) {
  let path = null;
  for (const line of porcelain.split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}`) return path;
  }
  return null;
}

export function renderRefusal({ reason, branch, subject, command, worktree = null, releaseBranch }) {
  if (reason === 'remote-differs') {
    return [
      `origin already has the branch ${branch}, no open PR uses it, and it differs from a fresh cherry-pick of ${subject}.`,
      'Check that nothing on it is needed, then delete it and run this again:',
      `  git push origin --delete ${branch}`,
      `  ${command}`,
    ].join('\n');
  }
  return [
    `A local branch ${branch} already exists, and it differs from a fresh cherry-pick of ${subject}.`,
    'If nothing on it is needed, delete it and run this again:',
    ...(worktree
      ? [
          `  git -C ${shellQuote(worktree)} checkout --detach origin/${releaseBranch}   # the worktree that has it checked out`,
        ]
      : []),
    `  git branch -D ${branch}`,
    `  ${command}`,
    `To keep it, rename it instead: git branch -m ${branch} ${branch}-old`,
  ].join('\n');
}

const TRANSIENT_FAILURE =
  /unexpected EOF|timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|connection reset|TLS handshake|HTTP 50[0234]|Bad Gateway|Service Unavailable|Gateway Timeout/i;

/** Whether a failed `gh` call looks like it could pass when tried again. */
export function isTransientFailure(message = '') {
  return TRANSIENT_FAILURE.test(message);
}

/** The last line of a failure, without the command that failed. */
function failureReason(message) {
  const lines = message.trim().split('\n');
  return lines[lines.length - 1].split('failed: ').pop();
}

/** `gh` with a short error: the command's own arguments (a PR body, say) stay out of the message. */
function gh(label, args) {
  const res = spawnSync('gh', args, { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`${label} failed: ${(res.stderr || res.stdout).trim()}`);
  return res.stdout.trim();
}

/** Runs `action(attempt)`, again up to `attempts` times in all while it fails in a way that looks transient. */
export async function withRetry(
  action,
  { attempts = 3, delayMs = 2000, wait = sleep, log = console.error, label = '' } = {},
) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action(attempt);
    } catch (err) {
      if (attempt >= attempts || !isTransientFailure(err.message)) throw err;
      log(`${label} failed (${failureReason(err.message)}); trying again, ${attempt + 1} of ${attempts}`);
      await wait(delayMs * attempt);
    }
  }
}

function capture(command, args) {
  return spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

/** Runs a command with its output kept back, and shows that output only when the command fails. */
export function runQuietly(command, args, runner = capture) {
  const res = runner(command, args);
  if (res.status !== 0) {
    const output = `${res.stdout ?? ''}${res.stderr ?? ''}`.trim();
    throw new Error(`${command} ${args.join(' ')} failed:\n${output}`);
  }
  return res;
}

/** `yarn install --mode=update-lockfile`, reported in one line unless it fails. Returns whether yarn.lock changed. */
export function refreshLockfile({ runner = capture, log = console.error } = {}) {
  runQuietly('yarn', ['install', '--mode=update-lockfile'], runner);
  const changed = runner('git', ['diff', '--quiet', '--', 'yarn.lock']).status !== 0;
  log(changed ? 'lockfile updated' : 'lockfile unchanged');
  return changed;
}

function repinMessage(defaultBranch, releaseBranch) {
  return [
    `Cherry-pick: re-pin internal versions to the ${defaultBranch} line`,
    `The cherry-picked commits carry the @frontmcp/* versions of ${releaseBranch}.`,
  ];
}

/** The branch a run that stops at a conflict leaves its picks on: `branch`, or a name like it when that is taken. */
export function conflictBranch(branch, isTaken) {
  let name = branch;
  for (let attempt = 1; isTaken(name); attempt += 1) name = `${branch}-retry${attempt === 1 ? '' : `-${attempt}`}`;
  return name;
}

/** What to do when a local run stops at a conflict: nothing was pushed, and HEAD is `branch`, which this run made. */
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
  const stack = kind === 'stack';
  const branch = stack ? stackBranch(number, defaultBranch) : `<head branch of #${number}>-cherry-pick-main`;
  const base = stack
    ? defaultBranch
    : `<${defaultBranch}, or the open cherry-pick of the PR #${number} was stacked on>`;
  const repinCommit = stack ? 'commit only if anything changed' : 'amend the commit only if anything changed';
  return [
    'Work in the agentfront/frontmcp checkout this script is in; refuse unless `git status --porcelain` is empty',
    'git fetch origin',
    ...(stack
      ? [`${SCRIPT} plan ${number} --pull-requests "${selected.join(',')}" --wait 0`]
      : [
          `gh api repos/{owner}/{repo}/pulls/${number}   (refuse unless merged into a release/* or next/* line)`,
          `node scripts/cherry-pick-commits.mjs <merge commit> ${number}`,
        ]),
    `If origin has ${branch} and an open PR uses it: print that PR and stop`,
    `git checkout --detach origin/${base}`,
    stack
      ? `${SCRIPT} apply <plan>   (stop at a conflict, print what to do, push nothing)`
      : 'git cherry-pick --no-commit <commits> && git commit   (stop at a conflict, print what to do, push nothing)',
    `node scripts/normalize-internal-versions.mjs && yarn install --mode=update-lockfile   (yarn's output only if it fails; ${repinCommit})`,
    `Compare the result with ${branch}: on origin and the same, open its PR without pushing; only local and the same, push it; different, stop and say how to delete it; neither, git switch -c ${branch}`,
    `git push origin ${branch}`,
    `gh pr create --base ${stack ? defaultBranch : '<base>'} --head ${branch} --title ${stack ? '<render pull-request>' : '"Cherry-pick: <title>"'} --body ${stack ? '<render pull-request>' : "<the workflow's body>"} ${labels}   (up to 3 tries on a transient failure)`,
    stack
      ? selected.length > 0
        ? 'No comment on the top PR: a run for some of the stack only, as the workflow run by hand'
        : "gh pr comment <the stack's top PR> --body <render comment>   (up to 3 tries)"
      : `gh pr comment ${number} --body <the workflow's "Cherry-pick Created" comment>   (up to 3 tries)`,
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

/** The repository this script is in: the local commands work there, wherever they are started from. */
function repositoryRoot() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const top = spawnSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0 || realpathSync(top.stdout.trim()) !== realpathSync(root)) {
    throw new Error(`${root} is not the root of a git checkout. ${WHERE_TO_RUN}.`);
  }
  return root;
}

function startLocal() {
  process.chdir(repositoryRoot());
  const refusal = localPreflight({ dirty: run('git', ['status', '--porcelain']) });
  if (refusal) throw new Error(refusal);
  progress('git fetch origin');
  run('git', ['fetch', '--quiet', '--prune', 'origin']);
}

function treeOf(ref) {
  const res = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{tree}`], { encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim() : null;
}

function findOpenPullRequest(branch) {
  return (
    run('gh', ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url // ""']) || null
  );
}

/** The cherry-pick branch as it is before the pick: on origin, here, and with an open PR or not. */
function branchState(branch) {
  if (!succeeds('git', ['check-ref-format', '--branch', branch])) throw new Error(`Invalid branch name: ${branch}`);
  const onOrigin = run('git', ['ls-remote', '--heads', 'origin', branch]) !== '';
  if (onOrigin) run('git', ['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  const localTree = treeOf(`refs/heads/${branch}`);
  return {
    remote: onOrigin ? { tree: treeOf(`refs/remotes/origin/${branch}`) } : null,
    local: localTree ? { tree: localTree } : null,
    openPullRequest: onOrigin ? findOpenPullRequest(branch) : null,
  };
}

/** Where HEAD is now, to come back to when a run stops before it pushes. */
function currentRef() {
  const res = spawnSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim() : run('git', ['rev-parse', 'HEAD']);
}

/** Re-pins the internal versions; returns whether that changed anything (staged, not committed). */
function repin() {
  progress('node scripts/normalize-internal-versions.mjs && yarn install --mode=update-lockfile');
  const normalize = spawnSync('node', ['scripts/normalize-internal-versions.mjs'], { stdio: ['ignore', 2, 2] });
  if (normalize.status !== 0) throw new Error('node scripts/normalize-internal-versions.mjs failed');
  refreshLockfile();
  if (run('git', ['status', '--porcelain']) === '') {
    console.error('No version drift introduced by this cherry-pick.');
    return false;
  }
  run('git', ['add', '-A']);
  return true;
}

/**
 * Picks onto a detached HEAD at the base, then pushes, reuses or refuses the cherry-pick branch as
 * `decideLocalRun` says. Returns the URL of the PR to comment on, or null when the run stopped.
 */
async function pickAndPublish({ kind, number, selected = [], branch, base, defaultBranch, releaseBranch, pick }) {
  const before = branchState(branch);
  const first = decideLocalRun(before);
  if (first.action === 'done') {
    console.error(`\nThe cherry-pick PR is already open: ${first.url}`);
    console.log(first.url);
    return null;
  }

  const startedOn = currentRef();
  progress(`git checkout --detach origin/${base}`);
  run('git', ['checkout', '--quiet', '--detach', `origin/${base}`]);
  const picked = pick();
  if (picked.conflict) {
    const pickedOn = conflictBranch(
      branch,
      (name) => treeOf(`refs/heads/${name}`) || treeOf(`refs/remotes/origin/${name}`),
    );
    run('git', ['switch', '--quiet', '-c', pickedOn]);
    if (pickedOn !== branch) console.error(`\n${branch} already exists, so the picks so far are on ${pickedOn}.`);
    const conflict = { kind, number, branch: pickedOn, base, defaultBranch, selected, ...picked };
    console.error(`\n${renderLocalConflict(conflict)}`);
    process.exitCode = 1;
    return null;
  }
  if (picked.nothing) {
    run('git', ['checkout', '--quiet', startedOn]);
    console.error(`\n${picked.nothing}`);
    return null;
  }

  const decision = decideLocalRun({ ...before, fresh: treeOf('HEAD') });
  const subject = kind === 'stack' ? `stack #${number}` : `#${number}`;
  if (decision.action === 'refuse') {
    run('git', ['checkout', '--quiet', startedOn]);
    const worktree = worktreeHolding(run('git', ['worktree', 'list', '--porcelain']), branch);
    const command = localCommand(kind, number, selected);
    throw new Error(renderRefusal({ reason: decision.reason, branch, subject, command, worktree, releaseBranch }));
  }
  if (decision.action === 'open-pull-request') {
    console.error(`\norigin already has ${branch} with these picks and no open PR: opening the PR without pushing.`);
  } else {
    if (decision.from === 'fresh') {
      run('git', ['switch', '--quiet', '-c', branch]);
    } else {
      console.error(`\nThe local branch ${branch} holds the same picks: pushing it.`);
    }
    progress(`git push origin ${branch}`);
    const push = spawnSync('git', ['push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], {
      stdio: ['ignore', 2, 2],
    });
    if (push.status !== 0) throw new Error(`git push origin ${branch} failed`);
  }

  if (decision.action === 'open-pull-request' || decision.from === 'local') {
    console.error(`HEAD is detached at the fresh pick; \`git checkout ${startedOn}\` goes back to where you were.`);
  }

  progress(`gh pr create --base ${base} --head ${branch}`);
  const labels = LABELS.flatMap((label) => ['--label', label]);
  const { title, body } = picked.pullRequest;
  try {
    return await withRetry(
      (attempt) =>
        // A create that failed after GitHub made the PR leaves it open: use it instead of making a second one.
        (attempt > 1 && findOpenPullRequest(branch)) ||
        gh('gh pr create', [
          'pr',
          'create',
          '--base',
          base,
          '--head',
          branch,
          '--title',
          title,
          '--body',
          body,
          ...labels,
        ]),
      { label: 'gh pr create' },
    );
  } catch (err) {
    const command = localCommand(kind, number, selected);
    throw new Error(`${err.message}\n\n${branch} is pushed. Run \`${command}\` again to open its PR.`);
  }
}

async function comment(prNumber, body) {
  progress(`gh pr comment ${prNumber}`);
  await withRetry(() => gh('gh pr comment', ['pr', 'comment', String(prNumber), '--body', body]), {
    label: 'gh pr comment',
  });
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

  const prUrl = await pickAndPublish({
    kind: 'stack',
    number: plan.stack,
    selected,
    branch,
    base: defaultBranch,
    defaultBranch,
    releaseBranch: plan.releaseBranch,
    pick: () => {
      progress(`${SCRIPT} apply <plan>`);
      const result = applyPlan(plan);
      const pullRequest = renderPullRequest(result, defaultBranch);
      if (result.conflict) return { conflict: true, result, title: pullRequest.title };
      if (result.picked.length === 0) {
        const applied = result.alreadyApplied.map((entry) => `#${entry.number}`).join(', ');
        return {
          nothing: `${defaultBranch} already has the changes of ${applied} (stack #${plan.stack}): nothing to push.`,
        };
      }
      if (repin()) {
        run('git', ['commit', '--quiet', ...repinMessage(defaultBranch, plan.releaseBranch).flatMap((m) => ['-m', m])]);
      }
      return { pullRequest };
    },
  });
  if (!prUrl) return;
  if (selected.length === 0 && plan.pullRequests.some((entry) => entry.number === plan.top)) {
    await comment(plan.top, renderCreatedComment(plan.stack, defaultBranch, prUrl));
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
  const entry = { number: prNumber, title: pr.title, author: pr.user.login, authorId: pr.user.id, commits };
  const stackNote = singleStackNote(cherryBase, defaultBranch, prNumber);
  const pullRequest = renderSinglePullRequest({ ...entry, releaseBranch, defaultBranch, stackNote });

  const prUrl = await pickAndPublish({
    kind: 'pull-request',
    number: prNumber,
    branch: singleBranch(pr.head.ref),
    base: cherryBase,
    defaultBranch,
    releaseBranch,
    pick: () => {
      progress(`git cherry-pick --no-commit ${commits.join(' ')}`);
      const result = applyPlan({ releaseBranch, pullRequests: [entry] });
      if (result.conflict) return { conflict: true, result, title: pullRequest.title };
      if (result.picked.length === 0)
        return { nothing: `${cherryBase} already has the changes of #${prNumber}: nothing to push.` };
      if (repin()) run('git', ['commit', '--quiet', '--amend', '--no-edit']);
      return { pullRequest };
    },
  });
  if (!prUrl) return;
  await comment(prNumber, renderSingleCreatedComment(defaultBranch));
  console.log(prUrl);
}

const USAGE = [
  'Usage:',
  `  ${SCRIPT} local <stack-number> [--pull-requests <numbers>] [--dry-run]`,
  `  ${SCRIPT} local-pr <pr-number> [--dry-run]`,
  '',
  `  ${WHERE_TO_RUN.replace('Run it', 'Run them')} (for example an up-to-date release/<line>.x), signed in to git and gh.`,
  '  They make the cherry-pick to the default branch that the Cherry-pick to main workflow makes, and open its PR.',
  '',
  `  The workflow's own commands (mode, plan, apply, render, workflow-files) are described in scripts/cherry-pick-stack.mjs.`,
].join('\n');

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
      'release-branch': { type: 'string', default: '' },
      'open-issues': { type: 'string', default: '' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [command, ...args] = positionals;
  if (values.help || command === 'help') {
    console.log(USAGE);
    return;
  }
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
  } else if (
    command === 'render' &&
    (args[0] === 'workflow-files' || args[0] === 'handoff') &&
    ['stack', 'pull-request'].includes(args[1])
  ) {
    const [format, kind, number, base, branch, filesFile] = args;
    const files = workflowFiles(readLines(filesFile));
    const releaseBranch = values['release-branch'];
    const handoff = { kind, number: parseNumber(number), base, branch, files, selected, releaseBranch };
    if (format === 'workflow-files') {
      console.log(renderWorkflowFilesHandoff(handoff));
    } else {
      print(renderHandoff(handoff, values['open-issues'] ? readJson(values['open-issues']) : []));
    }
  } else if (command === 'branch' && ['stack', 'pull-request'].includes(args[0]) && args.length === 4) {
    const [kind, number, branch, base] = args;
    const facts = existingBranchFacts(branch, base);
    const decision = decideExistingBranch(facts);
    const left = decision.action === 'keep' || decision.action === 'leave';
    const context = { kind, number: parseNumber(number), branch, base };
    print({ ...decision, sha: facts.sha, comment: left ? renderBranchLeftAlone(decision, context) : '' });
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
    console.error(USAGE);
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
