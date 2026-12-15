/**
 * Install source parsing and types.
 */

import { registryAddonSpecOf } from './install-manifest';

export type InstallSourceType = 'npm' | 'local' | 'git' | 'esm';

export interface InstallSource {
  type: InstallSourceType;
  ref: string;
}

export interface FrontmcpRegistry {
  version: 1;
  apps: Record<
    string,
    {
      version: string;
      installDir: string;
      installedAt: string;
      runner: string;
      bundle: string;
      storage: 'sqlite' | 'redis' | 'none';
      /** Server port. Optional because CLI builds (no network) don't bind a port. */
      port?: number;
      source?: { type: InstallSourceType; ref: string };
      /** Resolved ESM version (for ESM-loaded apps) */
      esmVersion?: string;
      /** Path to cached ESM bundle */
      esmCachePath?: string;
      /** ISO timestamp of last update check */
      lastUpdateCheck?: string;
    }
  >;
}

/**
 * Parse an install source string into a typed source object.
 *
 * - `.`, `..`, or starts with `./ | ../ | /` (or a Windows drive / backslash form)  → local
 * - Starts with `github:` or `git+` or ends with `.git`  → git
 * - A registry package (`name`, `name@range`, `name@tag`, `alias@npm:name`) or a tarball  → npm
 * - What npm would fetch from git (`owner/repo`, a `git://`, `ssh://` or `http(s)://` URL, `user@host:path`)  → git,
 *   so it is cloned rather than prepared by npm
 * - Anything else  → npm, which fetches it without running its scripts (see `isRegistryOrTarballSource`)
 */
const LOCAL_PATH_PATTERN = /^(?:\.{1,2}(?:[\\/]|$)|[\\/]|[A-Za-z]:[\\/])/;

export function parseInstallSource(source: string): InstallSource {
  if (LOCAL_PATH_PATTERN.test(source)) {
    return { type: 'local', ref: source };
  }

  // ESM sources: explicit esm.sh URL or esm: prefix (checked before git to avoid esm:...pkg.git misclassification)
  if (source.startsWith('https://esm.sh/') || source.startsWith('esm:')) {
    return { type: 'esm', ref: source.replace(/^esm:/, '') };
  }

  if (source.startsWith('github:') || source.startsWith('git+') || source.endsWith('.git')) {
    return { type: 'git', ref: source };
  }

  return npmOrGitSource(source);
}

const ARCHIVE_PATH = /\.(?:tgz|tar|tar\.gz)$/i;
const URL_SCHEME = /^[a-z][\w+.-]*:/i;
const TARBALL_SCHEME = /^(?:https?|file):/i;
/** npm's shorthand for a GitHub repository. */
const GITHUB_SHORTHAND = /^[\w.-]+\/[\w.-]+$/;
const GIT_PROTOCOL_URL = /^(?:git|ssh):\/\//i;
const HTTP_URL = /^https?:\/\//i;
/** Hosts whose repository URLs npm reads as git; other http(s) URLs, release downloads included, are tarballs. */
const HOSTED_GIT_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org', 'gist.github.com', 'git.sr.ht']);
const SCP_REMOTE = /^[\w.-]+@[\w-]+(?:\.[\w-]+)+:/;

/** Whether npm reads `source` as a git repository: a repository path on one of the hosts it knows. */
function isHostedGitUrl(source: string): boolean {
  if (!HTTP_URL.test(source)) return false;
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return false;
  }
  const hostname = url.hostname.toLowerCase();
  const host = hostname.startsWith('www.') ? hostname.slice('www.'.length) : hostname;
  return HOSTED_GIT_HOSTS.has(host) && isHostedRepositoryPath(host, url.pathname);
}

/** Whether npm's hosted-git parser reads `pathname` on `host` as a repository, not as a download such as a release. */
function isHostedRepositoryPath(host: string, pathname: string): boolean {
  if (host === 'gitlab.com') return isGitLabRepositoryPath(pathname);
  const [user, rawProject, kind] = pathname.split('/').slice(1);
  const project = rawProject?.replace(/\.git$/, '');
  switch (host) {
    case 'github.com':
      return Boolean(user && project) && (!kind || kind === 'tree');
    case 'bitbucket.org':
      return Boolean(user && project) && kind !== 'get';
    case 'gist.github.com':
      return Boolean(user || project) && kind !== 'raw';
    case 'git.sr.ht':
      return Boolean(user && project) && kind !== 'archive';
    default:
      return false;
  }
}

/** GitLab's rule: a group path and a project, outside the `/-/` pages and archive downloads. */
function isGitLabRepositoryPath(pathname: string): boolean {
  const repositoryPath = pathname.slice(1);
  if (repositoryPath.includes('/-/') || repositoryPath.includes('/archive.tar.gz')) return false;
  const segments = repositoryPath.split('/');
  const project = (segments.pop() ?? '').replace(/\.git$/, '');
  return Boolean(segments.join('/') && project);
}

/** A GitHub `/tree/<ref>` page as `https://github.com/<user>/<repo>.git#<ref>`, the repository and ref npm reads in it. */
function githubTreeAsRef(source: string): string {
  const url = new URL(source);
  const hostname = url.hostname.toLowerCase();
  if (hostname !== 'github.com' && hostname !== 'www.github.com') return source;
  const [user, project, kind, ...refSegments] = url.pathname.split('/').slice(1);
  if (kind !== 'tree') return source;
  const repository = `https://github.com/${user}/${project.replace(/\.git$/, '')}.git`;
  const committish = refSegments.filter(Boolean).map(decodePathSegment).join('/');
  return committish ? `${repository}#${committish}` : repository;
}

/** Decodes a percent-encoded path segment once; a malformed one is kept as is, so the git ref check refuses it. */
function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Whether npm reads `source` as a tarball: an http(s) URL that is not a hosted repository, or an archive. */
function isTarball(source: string): boolean {
  if (source.startsWith('-')) return false;
  if (isHostedGitUrl(source) || SCP_REMOTE.test(source)) return false;
  if (HTTP_URL.test(source)) return true;
  const pathPart = source.split(/[?#]/)[0];
  if (!ARCHIVE_PATH.test(pathPart)) return false;
  return !URL_SCHEME.test(source) || TARBALL_SCHEME.test(source);
}

/** Whether `source` is `alias@npm:<registry package>`. */
function isRegistryAlias(source: string): boolean {
  const at = source.indexOf('@npm:', 1);
  return (
    at > 0 &&
    registryAddonSpecOf(source.slice(0, at)) !== undefined &&
    registryAddonSpecOf(source.slice(at + 5)) !== undefined
  );
}

/** Whether npm reads `source` as a registry package (`name`, `name@range`, `alias@npm:name`) or a tarball. */
export function isRegistryOrTarballSource(source: string): boolean {
  return registryAddonSpecOf(source) !== undefined || isRegistryAlias(source) || isTarball(source);
}

/**
 * A source that is not local, esm or marked as git. What npm would fetch from git is cloned, since npm prepares a git
 * dependency by running its scripts; npm packs the rest with `--ignore-scripts`.
 */
function npmOrGitSource(source: string): InstallSource {
  if (source.startsWith('-')) {
    throw new Error(
      `Unsupported install source "${source}". Use a package name (name or name@version), a tarball, a local path, ` +
        'github:owner/repo, or a git URL.',
    );
  }
  if (isRegistryOrTarballSource(source)) return { type: 'npm', ref: source };
  if (GITHUB_SHORTHAND.test(source)) return { type: 'git', ref: `github:${source}` };
  if (isHostedGitUrl(source)) return { type: 'git', ref: githubTreeAsRef(source) };
  if (GIT_PROTOCOL_URL.test(source) || SCP_REMOTE.test(source)) {
    return { type: 'git', ref: source };
  }
  return { type: 'npm', ref: source };
}
