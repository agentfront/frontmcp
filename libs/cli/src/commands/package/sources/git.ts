/**
 * Git source: clone repo to temp directory, at the tag, branch or commit after `#` when one is given.
 */

import * as path from 'path';

import { runCmd } from '@frontmcp/utils';

/** A tag, branch or commit: no leading dash, no `..` range and no `:`, so npm's `semver:` and `path:` are refused. */
const COMMITTISH = /^(?!.*\.\.)[\w@][\w.@+/-]*$/;

interface GitSource {
  repository: string;
  committish?: string;
}

/** Splits `repository#committish`, refusing a ref git could read as an option or that it does not name. */
function splitCommittish(source: string): GitSource {
  const hashIndex = source.indexOf('#');
  if (hashIndex === -1) return { repository: source };
  const committish = source.slice(hashIndex + 1);
  if (!COMMITTISH.test(committish)) {
    throw new Error(`Unsupported git ref "${committish}". Name a tag, a branch or a commit after #.`);
  }
  return { repository: source.slice(0, hashIndex), committish };
}

export async function fetchFromGit(url: string, tmpDir: string): Promise<string> {
  const { repository, committish } = splitCommittish(url);

  // Normalize URL
  let gitUrl = repository;
  if (gitUrl.startsWith('github:')) {
    const slug = gitUrl.slice('github:'.length).replace(/\.git$/i, '');
    gitUrl = `https://github.com/${slug}.git`;
  }
  if (gitUrl.startsWith('git+')) {
    gitUrl = gitUrl.slice(4);
  }

  // Validate URL scheme to prevent argument injection (e.g., --upload-pack)
  const ALLOWED_PREFIXES = ['https://', 'http://', 'git://', 'ssh://'];
  // scp-style SSH: user@host:path (e.g., git@github.com:org/repo.git)
  const SCP_PATTERN = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+:/;
  if (!ALLOWED_PREFIXES.some((prefix) => gitUrl.startsWith(prefix)) && !SCP_PATTERN.test(gitUrl)) {
    throw new Error(
      `Invalid git URL. URL must start with one of: ${ALLOWED_PREFIXES.join(', ')}, or be an scp-style SSH remote (user@host:path)`,
    );
  }

  const cloneDir = path.join(tmpDir, 'package');
  if (!committish) {
    await runCmd('git', ['clone', '--depth', '1', '--', gitUrl, cloneDir]);
    return cloneDir;
  }

  // A full clone, so a commit that no branch or tag points at can be checked out too.
  await runCmd('git', ['clone', '--no-checkout', '--', gitUrl, cloneDir]);
  await checkoutCommittish(cloneDir, committish);
  return cloneDir;
}

/** Checks out `committish` detached: a tag or a commit, else a branch of the cloned repository. */
async function checkoutCommittish(cloneDir: string, committish: string): Promise<void> {
  try {
    await runCmd('git', ['-C', cloneDir, 'checkout', '--quiet', '--detach', committish, '--']);
  } catch {
    try {
      await runCmd('git', ['-C', cloneDir, 'checkout', '--quiet', '--detach', `origin/${committish}`, '--']);
    } catch (cause) {
      throw new Error(`The repository has no tag, branch or commit named "${committish}".`, { cause });
    }
  }
}
