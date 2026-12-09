#!/usr/bin/env node
// Writes a workflow's commit or tag through the GitHub API, which signs it, instead of pushing unsigned objects.
// Usage: commit <branch> [--mode update|force|create]  |  tag <tag> <commit-sha> <message>
//        applied <commit> <ref>  |  deps-digest
// update fast-forwards a branch that must point at HEAD's parent; force and create commit on a temporary branch, then move the ref once.
// Needs GH_TOKEN or GITHUB_TOKEN and GITHUB_REPOSITORY. Exit 1: nothing written; exit 3: commit written but its tree differs.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The commit is on the branch, but its tree is not the local one. */
export class CommitDiffersError extends Error {}

function git(args, options = {}) {
  const res = spawnSync('git', args, { encoding: options.encoding ?? 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (res.status !== 0) {
    const stderr = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : res.stderr;
    throw new Error(`git ${args.join(' ')} failed: ${(stderr || '').trim()}`);
  }
  return res.stdout;
}

/** The file changes of a commit against its parent, in createCommitOnBranch's shape. */
export function fileChanges(parent, commit) {
  const raw = git(['diff', '--raw', '-z', '--no-renames', '--no-abbrev', parent, commit]);
  const fields = raw.split('\0');
  const additions = [];
  const deletions = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, , newSha, status] = fields[i].replace(/^:/, '').split(' ');
    const path = fields[i + 1];
    if (status === 'D') {
      deletions.push({ path });
      continue;
    }
    if (status !== 'A' && status !== 'M') throw new Error(`${path}: change type ${status} cannot be sent`);
    // createCommitOnBranch writes regular files only, so any other mode would be lost.
    if (newMode !== '100644' || (status === 'M' && oldMode !== newMode)) {
      throw new Error(`${path}: mode ${newMode} cannot be sent, only regular non-executable files`);
    }
    const contents = git(['cat-file', 'blob', newSha], { encoding: 'buffer' }).toString('base64');
    additions.push({ path, contents });
  }
  return { additions, deletions };
}

/** The commit message, split as createCommitOnBranch takes it. */
export function commitMessage(commit) {
  const message = git(['log', '-1', '--format=%B', commit]).trimEnd();
  const [headline, ...rest] = message.split('\n');
  const body = rest.join('\n').replace(/^\n+/, '');
  return body ? { headline, body } : { headline };
}

function settings(env) {
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  const repository = env.GITHUB_REPOSITORY;
  if (!token) throw new Error('GH_TOKEN or GITHUB_TOKEN is not set');
  if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('GITHUB_REPOSITORY is not owner/name');
  const api = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
  return { token, repository, api, graphqlUrl: env.GITHUB_GRAPHQL_URL || `${api}/graphql` };
}

function client({ token, repository, api, graphqlUrl }) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'content-type': 'application/json',
    'user-agent': 'frontmcp-release-workflow',
    'x-github-api-version': '2022-11-28',
  };
  async function rest(method, path, body) {
    const res = await fetch(`${api}/repos/${repository}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    return { status: res.status, data };
  }
  async function graphql(query, variables) {
    const res = await fetch(graphqlUrl, { method: 'POST', headers, body: JSON.stringify({ query, variables }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.errors?.length) {
      const reason = data.errors?.map((e) => e.message).join('; ') || data.message || `HTTP ${res.status}`;
      throw new Error(`createCommitOnBranch failed: ${reason}`);
    }
    return data.data;
  }
  return { rest, graphql };
}

const refPath = (ref) => ref.split('/').map(encodeURIComponent).join('/');

async function expectStatus(promise, ok, what) {
  const { status, data } = await promise;
  if (!ok.includes(status)) throw new Error(`${what} failed: HTTP ${status} ${data?.message ?? ''}`.trim());
  return data;
}

const CREATE_COMMIT = `mutation ($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid tree { oid } signature { isValid state } } }
}`;

function validBranch(branch) {
  return git(['check-ref-format', '--branch', branch]).trim() === branch;
}

export async function commitToBranch(branch, mode, env = process.env, log = console.error) {
  if (!['update', 'force', 'create'].includes(mode)) throw new Error(`unknown mode ${mode}`);
  if (branch.startsWith('-') || !validBranch(branch)) throw new Error(`invalid branch name ${branch}`);
  const parents = git(['rev-list', '--parents', '-n1', 'HEAD']).trim().split(/\s+/).slice(1);
  if (parents.length !== 1) throw new Error('HEAD must be a commit with exactly one parent');
  const [base] = parents;
  const localTree = git(['rev-parse', 'HEAD^{tree}']).trim();
  const input = { expectedHeadOid: base, message: commitMessage('HEAD'), fileChanges: fileChanges(base, 'HEAD') };

  const config = settings(env);
  const { rest, graphql } = client(config);
  const create = async (branchName) => {
    const data = await graphql(CREATE_COMMIT, {
      input: { ...input, branch: { repositoryNameWithOwner: config.repository, branchName } },
    });
    return data.createCommitOnBranch.commit;
  };

  let commit;
  if (mode === 'update') {
    commit = await create(branch);
  } else {
    const temporary = `signed-commit/tmp-${env.GITHUB_RUN_ID || Date.now()}-${randomBytes(4).toString('hex')}`;
    await expectStatus(
      rest('POST', '/git/refs', { ref: `refs/heads/${temporary}`, sha: base }),
      [201],
      `creating ${temporary}`,
    );
    try {
      commit = await create(temporary);
      if (commit.tree.oid !== localTree)
        throw new Error(`${commit.oid} differs from the local commit; ${branch} not moved`);
      if (mode === 'create') {
        await expectStatus(
          rest('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: commit.oid }),
          [201],
          `creating ${branch}`,
        );
      } else {
        const existing = await rest('GET', `/git/ref/heads/${refPath(branch)}`);
        if (existing.status === 404) {
          await expectStatus(
            rest('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: commit.oid }),
            [201],
            `creating ${branch}`,
          );
        } else {
          await expectStatus(
            rest('PATCH', `/git/refs/heads/${refPath(branch)}`, { sha: commit.oid, force: true }),
            [200],
            `updating ${branch}`,
          );
        }
      }
    } finally {
      const removed = await rest('DELETE', `/git/refs/heads/${refPath(temporary)}`).catch(() => ({ status: 0 }));
      if (removed.status !== 204) log(`::warning::Could not delete the temporary branch ${temporary}`);
    }
  }

  if (commit.tree.oid !== localTree) {
    throw new CommitDiffersError(
      `${commit.oid} on ${branch} has tree ${commit.tree.oid}, the local commit ${localTree}`,
    );
  }
  if (commit.signature?.isValid) log(`${commit.oid} on ${branch}: signed by GitHub (${commit.signature.state})`);
  else log(`::warning::${commit.oid} on ${branch} is not signed (${commit.signature?.state ?? 'no signature'})`);
  return commit.oid;
}

export async function createTag(tag, sha, message, env = process.env, log = console.error) {
  try {
    if (tag.startsWith('-')) throw new Error();
    git(['check-ref-format', `refs/tags/${tag}`]);
  } catch {
    throw new Error(`invalid tag name ${tag}`);
  }
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`not a full commit sha: ${sha}`);
  if (!message) throw new Error('the tag message is empty');
  const { rest } = client(settings(env));
  const object = await expectStatus(
    rest('POST', '/git/tags', { tag, message, object: sha, type: 'commit' }),
    [201],
    `creating the tag object ${tag}`,
  );
  await expectStatus(
    rest('POST', '/git/refs', { ref: `refs/tags/${tag}`, sha: object.sha }),
    [201],
    `creating refs/tags/${tag}`,
  );
  const verification = object.verification ?? {};
  log(
    `${tag} -> ${sha}: tag object ${object.sha}, ${verification.verified ? 'signed' : `not signed (${verification.reason ?? 'no verification'})`}`,
  );
  return object.sha;
}

/**
 * The sha of ref when every path that commit changes has the same content at ref, else null.
 * After a rebase drops a local commit as already upstream (a rerun, or a write whose response was lost),
 * this tells that the same change is on the branch, so it is not written again.
 */
export function changesApplied(commit, ref) {
  if (commit.startsWith('-') || ref.startsWith('-')) throw new Error('a commit or ref cannot start with -');
  const sha = git(['rev-parse', '--verify', `${ref}^{commit}`]).trim();
  const paths = git(['diff', '--name-only', '-z', '--no-renames', `${commit}^`, commit])
    .split('\0')
    .filter(Boolean);
  if (paths.length === 0) return sha;
  const res = spawnSync('git', ['diff', '--quiet', '--no-renames', commit, sha, '--', ...paths]);
  if (res.status === 0) return sha;
  if (res.status === 1) return null;
  throw new Error(`git diff ${commit} ${sha} failed`);
}

const DEPENDENCY_FILE = /(^|\/)package\.json$|^yarn\.lock$|^\.yarnrc\.yml$/;

/** A digest of the working tree's dependency inputs: every package.json, yarn.lock and .yarnrc.yml, tracked or new. */
export function dependencyDigest() {
  const listed = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0');
  const files = [...new Set(listed.filter((p) => p && DEPENDENCY_FILE.test(p)))].sort();
  const digest = createHash('sha256');
  for (const file of files) {
    let content;
    try {
      content = createHash('sha256').update(readFileSync(file)).digest('hex');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      content = 'deleted';
    }
    digest.update(`${file}\0${content}\n`);
  }
  return digest.digest('hex');
}

async function main(argv) {
  const [command, ...args] = argv;
  if (command === 'commit') {
    const [branch, flag, mode = 'update'] = args;
    if (!branch || (flag !== undefined && flag !== '--mode'))
      throw new Error('usage: commit <branch> [--mode update|force|create]');
    return commitToBranch(branch, mode);
  }
  if (command === 'tag') {
    const [tag, sha, message] = args;
    if (!tag || !sha || !message) throw new Error('usage: tag <tag> <commit-sha> <message>');
    return createTag(tag, sha, message);
  }
  if (command === 'applied') {
    const [commit, ref] = args;
    if (!commit || !ref) throw new Error('usage: applied <commit> <ref>');
    return changesApplied(commit, ref) ?? '';
  }
  if (command === 'deps-digest') return dependencyDigest();
  throw new Error(
    'usage: signed-commit.mjs commit <branch> [--mode m] | tag <tag> <sha> <message> | applied <commit> <ref> | deps-digest',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (sha) => console.log(sha),
    (error) => {
      console.error(`::error::${error.message}`);
      process.exit(error instanceof CommitDiffersError ? 3 : 1);
    },
  );
}
