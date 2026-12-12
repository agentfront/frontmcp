import { existsSync, readFileSync } from 'fs';
import * as path from 'path';

import { compareVersions, UpgradeError } from './versions';

export interface BreakingChangeEntry {
  id: string;
  title: string;
  package: string;
  category: string;
  severity: string;
  /** The first release with the change. */
  since: string;
  old: string;
  new: string;
  migration: string;
  /** The id of the automatic fix `frontmcp upgrade` applies for it, when there is one. */
  autoFix?: string;
  /** `planned`: a stub of a 2.0 entry, written in full by the change's own pull request. */
  status?: 'planned';
  /** Peers the change takes at a higher range, by package name: `frontmcp upgrade` raises those a project lists. */
  peerRanges?: Record<string, string>;
}

/** One catalog per major, oldest first: 1.x then 2.x entries, so a move across majors applies the fixes in release order. */
export const CATALOG_FILES = ['breaking-changes.v1.json', 'breaking-changes.v2.json'] as const;
const REPOSITORY_FILE_URL = 'https://github.com/agentfront/frontmcp/blob/main';

/**
 * The catalogs, oldest major first. They ship next to the CLI's package.json; in the repo they sit at the root.
 * Both come from the first directory up from `startDir` that holds either one.
 */
export function findCatalogFiles(startDir: string = __dirname): string[] {
  let dir = startDir;
  while (!CATALOG_FILES.some((file) => existsSync(path.join(dir, file)))) {
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new UpgradeError(`${CATALOG_FILES.join(' and ')} are missing from this frontmcp install.`);
    }
    dir = parent;
  }
  const missing = CATALOG_FILES.filter((file) => !existsSync(path.join(dir, file)));
  if (missing.length > 0) throw new UpgradeError(`${missing.join(' and ')} is missing from this frontmcp install.`);
  return CATALOG_FILES.map((file) => path.join(dir, file));
}

/** The upgrade guide of this CLI's major, shipped beside the catalogs. */
export const UPGRADE_GUIDE_FILE = 'UPGRADE_GUIDE.v2.md';

/** The upgrade guide: next to the CLI's package.json, or at the repository root, the first directory up that holds it. */
export function findUpgradeGuide(startDir: string = __dirname): string {
  let dir = startDir;
  while (!existsSync(path.join(dir, UPGRADE_GUIDE_FILE))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new UpgradeError(`${UPGRADE_GUIDE_FILE} is missing from this frontmcp install.`);
    dir = parent;
  }
  return path.join(dir, UPGRADE_GUIDE_FILE);
}

/** The entries of every catalog, in the order of the files: 1.x entries, then 2.x entries. */
export function loadBreakingChanges(
  catalogFiles: string | readonly string[] = findCatalogFiles(),
): BreakingChangeEntry[] {
  const files = typeof catalogFiles === 'string' ? [catalogFiles] : catalogFiles;
  return files.flatMap((file) => JSON.parse(readFileSync(file, 'utf8')) as BreakingChangeEntry[]);
}

/**
 * Entries first released after `fromVersion`, up to and including `toVersion` (a pre-release counts as its release),
 * in catalog order. A 1.x project moving to 2.x gets the 1.x entries it crosses, then the 2.x ones; a project already on
 * 2.0.0 or later gets none of the `since: 2.0.0` entries again, while one on a 2.0.0 pre-release gets them all (each
 * automatic fix leaves code it already changed as it is).
 */
export function entriesBetween(
  entries: BreakingChangeEntry[],
  fromVersion: string,
  toVersion: string,
): BreakingChangeEntry[] {
  const ceiling = toVersion.split('-')[0];
  return entries.filter(
    (entry) => compareVersions(entry.since, fromVersion) > 0 && compareVersions(entry.since, ceiling) <= 0,
  );
}

/** The anchor GitHub gives the entry's `## <id>: <title>` heading. */
export function entryAnchor(entry: Pick<BreakingChangeEntry, 'id' | 'title'>): string {
  return `${entry.id}: ${entry.title}`
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/** The markdown file of an entry's major, from its id: `BC-001` is in `BREAKING_CHANGES.v1.md`, `BC2-001` in `.v2.md`. */
export function breakingChangesFile(entry: Pick<BreakingChangeEntry, 'id'>): string {
  const major = /^BC(\d*)-/.exec(entry.id)?.[1] || '1';
  return `BREAKING_CHANGES.v${major}.md`;
}

export function entryLink(entry: Pick<BreakingChangeEntry, 'id' | 'title'>): string {
  return `${REPOSITORY_FILE_URL}/${breakingChangesFile(entry)}#${entryAnchor(entry)}`;
}
