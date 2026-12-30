#!/usr/bin/env node
/**
 * Prints the npm dist-tag and GitHub "Latest" flag of a release as $GITHUB_OUTPUT lines, for publish-release.yml.
 * Usage: node scripts/release-dist-tag.mjs <version> <npm package>
 *
 * Only the highest stable version takes `latest` (and GitHub's Latest release). The highest of an older major takes
 * `latest-<major>`, any older line `latest-<major>.<minor>` (npm refuses range-like tags such as `1.x`). An rc or beta
 * takes `rc` or `beta` on the newest line, `rc-<major>` on the newest line of an older major, and `rc-<major>.<minor>`
 * on any older line; the lines are those with a stable version or a pre-release of the same kind. The versions are
 * origin's `v` tags and the package's versions on the npm registry, read when the script runs, so a re-run or a higher
 * release published without its tag is seen.
 */
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const STABLE = /^(\d+)\.(\d+)\.(\d+)$/;
const PRERELEASE = /^(\d+)\.(\d+)\.\d+-(rc|beta)\.\d+$/;

function parseStable(version) {
  const match = STABLE.exec(version);
  return match ? match.slice(1, 4).map(Number) : undefined;
}

function parsePrerelease(version) {
  const match = PRERELEASE.exec(version);
  return match ? { line: match.slice(1, 3).map(Number), kind: match[3] } : undefined;
}

function prereleaseTag({ line, kind }, versions) {
  const stableLines = versions.map(parseStable).filter(Boolean);
  const sameKind = versions.map(parsePrerelease).filter((other) => other?.kind === kind);
  const lines = [...stableLines, ...sameKind.map((other) => other.line)];
  const [major, minor] = line;
  const isNewestOf = (others) => others.every((other) => (major - other[0] || minor - other[1]) >= 0);

  if (isNewestOf(lines)) return kind;
  return isNewestOf(lines.filter((other) => other[0] === major)) ? `${kind}-${major}` : `${kind}-${major}.${minor}`;
}

function compare(left, right) {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

/** The tags `version` is published with, given the repository's tag names and the versions on the npm registry. */
export function releaseDistTag(version, tags, publishedVersions = []) {
  const tagVersions = tags.filter((tag) => tag.startsWith('v')).map((tag) => tag.slice(1));
  const versions = [...tagVersions, ...publishedVersions];
  const prerelease = parsePrerelease(version);
  if (prerelease) return { isPrerelease: true, npmTag: prereleaseTag(prerelease, versions), makeLatest: false };

  const current = parseStable(version);
  if (!current) throw new Error(`Expected a version like 1.2.3, 1.2.3-rc.1 or 1.2.3-beta.1, got "${version}"`);

  const stableVersions = versions.map(parseStable).filter(Boolean);
  const isHighestOf = (versions) => versions.every((other) => compare(current, other) >= 0);
  const [major, minor] = current;

  if (isHighestOf(stableVersions)) return { isPrerelease: false, npmTag: 'latest', makeLatest: true };
  if (isHighestOf(stableVersions.filter((other) => other[0] === major))) {
    return { isPrerelease: false, npmTag: `latest-${major}`, makeLatest: false };
  }
  return { isPrerelease: false, npmTag: `latest-${major}.${minor}`, makeLatest: false };
}

function run(command, args) {
  return spawnSync(command, args, { encoding: 'utf8' });
}

/** origin's tag names, so a job without the tags fetched (publish) sees them all. */
function remoteTags() {
  const res = run('git', ['ls-remote', '--tags', '--refs', 'origin', 'v*']);
  if (res.status !== 0) throw new Error(`git ls-remote failed: ${(res.stderr || res.stdout).trim()}`);
  return res.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t')[1].replace(/^refs\/tags\//, ''));
}

/** The package's versions on the registry; none for a package npm has never seen (E404). */
function registryVersions(packageName) {
  const res = run('npm', ['view', packageName, 'versions', '--json']);
  if (res.status !== 0) {
    if (/\bE404\b/.test(`${res.stdout}${res.stderr}`)) return [];
    throw new Error(`npm view ${packageName} versions failed: ${(res.stderr || res.stdout).trim()}`);
  }
  // One version comes back as a string, more as an array
  const versions = JSON.parse(res.stdout || '[]');
  return Array.isArray(versions) ? versions : [versions];
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [version, packageName] = process.argv.slice(2);
  if (!version || !packageName) {
    console.error('Usage: node scripts/release-dist-tag.mjs <version> <npm package>');
    process.exit(2);
  }
  try {
    const { isPrerelease, npmTag, makeLatest } = releaseDistTag(version, remoteTags(), registryVersions(packageName));
    console.log(`is_prerelease=${isPrerelease}\nnpm_tag=${npmTag}\nmake_latest=${makeLatest}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
