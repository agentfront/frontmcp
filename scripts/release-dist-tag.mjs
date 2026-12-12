#!/usr/bin/env node
/**
 * Prints the npm dist-tag and GitHub "Latest" flag of a release as $GITHUB_OUTPUT lines, for publish-release.yml.
 * Usage: node scripts/release-dist-tag.mjs <version>
 *
 * Only the highest stable `vX.Y.Z` tag takes `latest` (and GitHub's Latest release). The highest of an older major
 * takes `latest-<major>`, any older line `latest-<major>.<minor>` (npm refuses range-like tags such as `1.x`).
 * An rc or beta keeps `rc` or `beta`.
 */
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const STABLE = /^(\d+)\.(\d+)\.(\d+)$/;
const PRERELEASE = /^\d+\.\d+\.\d+-(rc|beta)\.\d+$/;

function parseStable(version) {
  const match = STABLE.exec(version);
  return match ? match.slice(1, 4).map(Number) : undefined;
}

function compare(left, right) {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

/** The tags `version` is published with, given the repository's tag names. */
export function releaseDistTag(version, tags) {
  const prerelease = PRERELEASE.exec(version);
  if (prerelease) return { isPrerelease: true, npmTag: prerelease[1], makeLatest: false };

  const current = parseStable(version);
  if (!current) throw new Error(`Expected a version like 1.2.3, 1.2.3-rc.1 or 1.2.3-beta.1, got "${version}"`);

  const stableTags = tags
    .filter((tag) => tag.startsWith('v'))
    .map((tag) => parseStable(tag.slice(1)))
    .filter(Boolean);
  const isHighestOf = (versions) => versions.every((other) => compare(current, other) >= 0);
  const [major, minor] = current;

  if (isHighestOf(stableTags)) return { isPrerelease: false, npmTag: 'latest', makeLatest: true };
  if (isHighestOf(stableTags.filter((other) => other[0] === major))) {
    return { isPrerelease: false, npmTag: `latest-${major}`, makeLatest: false };
  }
  return { isPrerelease: false, npmTag: `latest-${major}.${minor}`, makeLatest: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const version = process.argv[2];
  if (!version) {
    console.error('Usage: node scripts/release-dist-tag.mjs <version>');
    process.exit(2);
  }
  const res = spawnSync('git', ['tag', '--list', 'v*'], { encoding: 'utf8' });
  if (res.status !== 0) {
    console.error(`git tag --list failed: ${(res.stderr || res.stdout).trim()}`);
    process.exit(1);
  }
  try {
    const { isPrerelease, npmTag, makeLatest } = releaseDistTag(version, res.stdout.split('\n').filter(Boolean));
    console.log(`is_prerelease=${isPrerelease}\nnpm_tag=${npmTag}\nmake_latest=${makeLatest}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
