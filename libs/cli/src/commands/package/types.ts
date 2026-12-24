/**
 * Install source parsing and types.
 */

import * as path from 'path';

import { registryAddonSpecOf } from './install-manifest';

export type InstallSourceType = 'npm' | 'local' | 'git' | 'esm';

export interface InstallSource {
  type: InstallSourceType;
  ref: string;
  /** Whether the next major version refuses the form this source was given in. */
  refusedByNextMajor?: true;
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
 * - Its other git forms (`owner/repo#ref`, `gitlab:owner/repo`, `name@<git source>`)  → git, with a notice
 * - Another path or http(s) URL  → npm, which fetches it without running its scripts, with a notice
 * - Anything else is refused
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

  if (source.startsWith('github:') || source.startsWith('git+')) return { type: 'git', ref: source };
  if (source.endsWith('.git')) {
    const repository = GIT_REMOTE.test(source) ? undefined : repositoryOf(specPartOf(source));
    return repository ? { type: 'git', ref: repository, refusedByNextMajor: true } : { type: 'git', ref: source };
  }

  return npmOrGitSource(source);
}

const ARCHIVE_PATH = /\.(?:tgz|tar|tar\.gz)$/i;
const FILE_URL = /^file:/i;
/** A path that starts with a drive letter, such as `C:/apps`: npm reads it as one on every system. */
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
/** npm's shorthand for a GitHub repository. */
const GITHUB_SHORTHAND = /^[\w.-]+\/[\w.-]+$/;
/** The same shorthand as npm matches it: any name, and with or without a ref after `#`. */
const NPM_GITHUB_SHORTHAND = /^(?!~\/)[^\s.@:/#][^\s@:/#]*\/[^\s@:/#]+(?:#|$)/;
const GIT_PROTOCOL_URL = /^(?:git|ssh):\/\//i;
const HTTP_URL = /^https?:\/\//i;
/** Hosts whose repository URLs npm reads as git; other http(s) URLs, release downloads included, are tarballs. */
const HOSTED_GIT_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org', 'gist.github.com', 'git.sr.ht']);
const SCP_REMOTE = /^[\w.-]+@[\w-]+(?:\.[\w-]+)+:/;
/** What git clones as it is: a URL, or `user@host:path`, whose host can be a name from the user's SSH configuration. */
const GIT_REMOTE = /^(?:(?:https?|git|ssh):\/\/|[\w.-]+@[\w.-]+:(?!\/\/))/i;
/** npm's shorthands for the other hosts it knows, such as `gitlab:owner/repo#ref`. */
const HOST_SHORTHAND = /^(gitlab|bitbucket|gist|sourcehut):([^/@:#][^@:#]*)(#.*)?$/;

/** `source` as a URL when it is a well-formed http(s) one. */
function httpUrlOf(source: string): URL | undefined {
  if (!HTTP_URL.test(source)) return undefined;
  try {
    return new URL(source);
  } catch {
    return undefined;
  }
}

/** Whether npm reads `source` as a git repository: a repository path on one of the hosts it knows. */
function isHostedGitUrl(source: string): boolean {
  const url = httpUrlOf(source);
  if (!url) return false;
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

/** Where npm fetches the package from in `name@<spec>`; all of `source` when no package name comes before the `@`. */
function specPartOf(source: string): string {
  const at = source.indexOf('@', 1);
  if (at < 0) return source;
  const name = source.slice(0, at);
  const isUrlOrPath = name.includes(':') || (!name.startsWith('@') && (/[\\/]/.test(name) || ARCHIVE_PATH.test(name)));
  return isUrlOrPath ? source : source.slice(at + 1);
}

/** Whether `spec` is a path: not a URL, a remote or the shorthand of a repository. */
function isPathSpec(spec: string): boolean {
  return FILE_URL.test(spec) || DRIVE_PATH.test(spec) || !(spec.includes(':') || NPM_GITHUB_SHORTHAND.test(spec));
}

/** The path `spec` in a form npm always reads as a path. */
function asPath(spec: string): string {
  return path.isAbsolute(spec) || DRIVE_PATH.test(spec) || /^(?:\.|~\/|file:)/i.test(spec) ? spec : `./${spec}`;
}

/** What npm fetches when `source` is a tarball: an http(s) URL that is not a hosted repository, or an archive's path. */
function tarballOf(source: string): string | undefined {
  if (source.startsWith('-')) return undefined;
  if (HTTP_URL.test(source)) return httpUrlOf(source) && !isHostedGitUrl(source) ? source : undefined;
  const spec = specPartOf(source);
  if (!ARCHIVE_PATH.test(spec.split(/[?#]/)[0])) return undefined;
  if (httpUrlOf(spec)) return isHostedGitUrl(spec) ? undefined : source;
  return isPathSpec(spec) ? asPath(spec) : undefined;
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

/** `gitlab:owner/repo` and npm's other host shorthands as the https URL npm clones. */
function hostShorthandAsUrl(spec: string): string | undefined {
  const match = HOST_SHORTHAND.exec(spec);
  if (!match) return undefined;
  const [, host, path, ref = ''] = match;
  const repository = path.replace(/\.git$/, '');
  switch (host) {
    case 'gitlab':
      return `https://gitlab.com/${repository}.git${ref}`;
    case 'bitbucket':
      return `https://bitbucket.org/${repository}.git${ref}`;
    case 'gist':
      // A gist is named by its id; npm drops an owner before it.
      return `https://gist.github.com/${repository.slice(repository.lastIndexOf('/') + 1)}.git${ref}`;
    default:
      return `https://git.sr.ht/${repository}${ref}`;
  }
}

/** What `fetchFromGit` clones when npm reads `spec` as a git repository; `undefined` for any other. */
function repositoryOf(spec: string): string | undefined {
  if (NPM_GITHUB_SHORTHAND.test(spec)) return `github:${spec}`;
  if (isHostedGitUrl(spec)) return githubTreeAsRef(spec);
  const isGitUrl = spec.startsWith('github:') || spec.startsWith('git+') || GIT_PROTOCOL_URL.test(spec);
  if (isGitUrl || SCP_REMOTE.test(spec) || (HTTP_URL.test(spec) && spec.endsWith('.git'))) return spec;
  return hostShorthandAsUrl(spec);
}

/** The SSH remote of a git source cloned over https from a host npm knows, with its ref; `undefined` for any other. */
export function sshRemoteOf(ref: string): string | undefined {
  const url = ref.replace(/^github:/, 'https://github.com/').replace(/^git\+/, '');
  if (!url.startsWith('https:') || !isHostedGitUrl(url)) return undefined;
  const { hostname, pathname, hash } = new URL(url);
  const repository = pathname.slice(1);
  const suffix = hostname === 'git.sr.ht' || repository.endsWith('.git') ? '' : '.git';
  return `git@${hostname.replace(/^www\./, '')}:${repository}${suffix}${hash}`;
}

function unsupportedSource(source: string): Error {
  return new Error(
    `Unsupported install source "${source}". Use a package name (name or name@version), a tarball, a local path, ` +
      'github:owner/repo, or a git URL.',
  );
}

/**
 * A source that is not local, esm or marked as git: npm packs registry packages, tarballs and paths with
 * `--ignore-scripts`. What npm would fetch from git is cloned instead, since npm prepares a git dependency by running
 * its scripts.
 */
function npmOrGitSource(source: string): InstallSource {
  if (source.startsWith('-')) throw unsupportedSource(source);
  if (registryAddonSpecOf(source) !== undefined || isRegistryAlias(source)) return { type: 'npm', ref: source };
  const tarball = tarballOf(source);
  if (tarball) return { type: 'npm', ref: tarball };
  if (GITHUB_SHORTHAND.test(source)) return { type: 'git', ref: `github:${source}` };
  if (isHostedGitUrl(source)) return { type: 'git', ref: githubTreeAsRef(source) };
  if (GIT_PROTOCOL_URL.test(source) || SCP_REMOTE.test(source)) {
    return { type: 'git', ref: source };
  }

  const spec = specPartOf(source);
  const repository = repositoryOf(spec);
  if (repository) return { type: 'git', ref: repository, refusedByNextMajor: true };
  const isRegistryPackage = source.startsWith('npm:') && registryAddonSpecOf(source.slice('npm:'.length)) !== undefined;
  if (isRegistryPackage || httpUrlOf(spec)) return { type: 'npm', ref: source, refusedByNextMajor: true };
  if (!isPathSpec(spec)) throw unsupportedSource(source);
  return { type: 'npm', ref: /[\\/]/.test(spec) ? asPath(spec) : source, refusedByNextMajor: true };
}
