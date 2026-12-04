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
}

export const CATALOG_FILE = 'breaking-changes.v1.json';
export const BREAKING_CHANGES_URL = 'https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v1.md';

/** The catalog ships next to the CLI's package.json; in the repo it sits at the root. */
export function findCatalogFile(startDir: string = __dirname): string {
  let dir = startDir;
  while (!existsSync(path.join(dir, CATALOG_FILE))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new UpgradeError(`${CATALOG_FILE} is missing from this frontmcp install.`);
    dir = parent;
  }
  return path.join(dir, CATALOG_FILE);
}

export function loadBreakingChanges(catalogFile: string = findCatalogFile()): BreakingChangeEntry[] {
  return JSON.parse(readFileSync(catalogFile, 'utf8')) as BreakingChangeEntry[];
}

/** Entries first released after `fromVersion`, up to and including `toVersion` (a pre-release counts as its release). */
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

export function entryLink(entry: Pick<BreakingChangeEntry, 'id' | 'title'>): string {
  return `${BREAKING_CHANGES_URL}#${entryAnchor(entry)}`;
}
