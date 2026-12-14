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
/** The hosts whose http(s) URLs npm reads as git repositories; it reads other http(s) URLs as tarballs. */
const HOSTED_GIT_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org', 'gist.github.com', 'git.sr.ht']);
const SCP_REMOTE = /^[\w.-]+@[\w-]+(?:\.[\w-]+)+:/;

/** Whether npm reads `source` as a git repository: an http(s) URL on one of the hosts it knows. */
function isHostedGitUrl(source: string): boolean {
  if (!HTTP_URL.test(source)) return false;
  try {
    const hostname = new URL(source).hostname.toLowerCase();
    return HOSTED_GIT_HOSTS.has(hostname.startsWith('www.') ? hostname.slice('www.'.length) : hostname);
  } catch {
    return false;
  }
}

/** Whether npm reads `source` as a tarball: an http(s) URL off the git hosts, or an archive path or URL. */
function isTarball(source: string): boolean {
  if (source.startsWith('-')) return false;
  if (HTTP_URL.test(source) && !isHostedGitUrl(source)) return true;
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
  if (GIT_PROTOCOL_URL.test(source) || isHostedGitUrl(source) || SCP_REMOTE.test(source)) {
    return { type: 'git', ref: source };
  }
  return { type: 'npm', ref: source };
}
