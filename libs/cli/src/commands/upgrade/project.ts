import { existsSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import * as path from 'path';

import { loadYaml, trimTrailing } from '@frontmcp/utils';

import type { BreakingChangeEntry } from './breaking-changes';
import { compareVersions, parseRange, UpgradeError } from './versions';

export const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const;
export type DependencyField = (typeof DEPENDENCY_FIELDS)[number];

export type ManifestJson = Record<string, unknown> & Partial<Record<DependencyField, Record<string, string>>>;

export interface FrontMcpDependency {
  manifest: string;
  field: DependencyField;
  name: string;
  spec: string;
}

export interface PackageBump extends FrontMcpDependency {
  from: string;
  to: string;
}

export interface BumpPlan {
  /** The lowest version a FrontMCP package of the project is at. */
  currentVersion?: string;
  bumps: PackageBump[];
  /** Specs this command does not rewrite (`workspace:*`, `latest`, `>=1.2.0`), left as they are. */
  skipped: FrontMcpDependency[];
  /** Packages already past the target. */
  newer: FrontMcpDependency[];
}

const IGNORED_DIRECTORIES = new Set(['node_modules', 'dist', 'build', 'coverage', 'out']);
const SOURCE_FILE_PATTERN = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

export function isFrontMcpPackage(name: string): boolean {
  return name === 'frontmcp' || name.startsWith('@frontmcp/');
}

/** Reads files through the changes made so far, so a dry run can show them without writing. */
export class FileOverlay {
  private readonly changes = new Map<string, string>();

  read(file: string): string {
    return this.changes.get(file) ?? readFileSync(file, 'utf8');
  }

  write(file: string, text: string): void {
    if (text !== this.read(file)) this.changes.set(file, text);
  }

  changedFiles(): string[] {
    return [...this.changes.keys()];
  }

  flush(): void {
    for (const [file, text] of this.changes) writeFileSync(file, text);
  }
}

/** The root package.json and those of the workspaces it (or pnpm-workspace.yaml) names. */
export function findManifests(root: string): string[] {
  const rootManifest = path.join(root, 'package.json');
  if (!existsSync(rootManifest)) throw new UpgradeError(`No package.json in ${root}.`);
  const rootJson = readManifest(rootManifest);
  const workspaceDirs = expandWorkspacePatterns(root, readWorkspacePatterns(root, rootJson));
  const workspaceManifests = workspaceDirs
    .map((dir) => path.join(dir, 'package.json'))
    .filter((manifest) => manifest !== rootManifest && existsSync(manifest));
  return [rootManifest, ...new Set(workspaceManifests)];
}

export function readManifest(file: string, text = readFileSync(file, 'utf8')): ManifestJson {
  try {
    return JSON.parse(text) as ManifestJson;
  } catch (error) {
    throw new UpgradeError(`${file} is not valid JSON: ${(error as Error).message}`);
  }
}

/** JSON in the indentation the file already uses, with its final newline kept. */
export function stringifyManifest(json: ManifestJson, originalText: string): string {
  const indent = /^([ \t]+)"/m.exec(originalText)?.[1] ?? '  ';
  const finalNewline = originalText.endsWith('\n') ? '\n' : '';
  return JSON.stringify(json, null, indent) + finalNewline;
}

export function readWorkspacePatterns(root: string, rootJson: ManifestJson): string[] {
  const workspaces = rootJson['workspaces'];
  const fromPackageJson = Array.isArray(workspaces)
    ? workspaces
    : ((workspaces as { packages?: unknown } | undefined)?.packages ?? []);
  const patterns = (fromPackageJson as unknown[]).filter((pattern): pattern is string => typeof pattern === 'string');
  const pnpmWorkspace = path.join(root, 'pnpm-workspace.yaml');
  if (existsSync(pnpmWorkspace)) patterns.push(...readPnpmWorkspacePatterns(readFileSync(pnpmWorkspace, 'utf8')));
  return patterns;
}

/** The `packages:` list of a pnpm-workspace.yaml. */
export function readPnpmWorkspacePatterns(yaml: string): string[] {
  let parsed: unknown;
  try {
    parsed = loadYaml(yaml);
  } catch (error) {
    throw new UpgradeError(`pnpm-workspace.yaml is not valid YAML: ${(error as Error).message}`);
  }
  const packages = (parsed as { packages?: unknown } | null)?.packages;
  if (!Array.isArray(packages)) return [];
  return packages.filter((pattern): pattern is string => typeof pattern === 'string');
}

/** Directories matching workspace globs (`packages/*`, `apps/**`, `packages/{api,web}`, `libs/core`); `!` patterns exclude. */
export function expandWorkspacePatterns(root: string, workspacePatterns: string[]): string[] {
  const patterns = workspacePatterns.flatMap(expandBraces);
  const excluded = new Set(
    patterns
      .filter((pattern) => pattern.startsWith('!'))
      .flatMap((pattern) => matchDirectories(root, pattern.slice(1))),
  );
  const included = patterns
    .filter((pattern) => !pattern.startsWith('!'))
    .flatMap((pattern) => matchDirectories(root, pattern));
  return [...new Set(included)].filter((dir) => !excluded.has(dir));
}

/** The path segments of a workspace glob, without a leading `./` or trailing slashes. */
export function workspacePatternSegments(pattern: string): string[] {
  const relative = pattern.startsWith('./') ? pattern.slice(2) : pattern;
  return trimTrailing(relative, '/').split('/').filter(Boolean);
}

function matchDirectories(root: string, pattern: string): string[] {
  const segments = workspacePatternSegments(pattern);
  let current = [root];
  for (const segment of segments) {
    current = current.flatMap((dir) => matchSegment(dir, segment));
  }
  return current.map((dir) => path.resolve(dir));
}

/** `packages/{api,web}` as `packages/api` and `packages/web`, nested braces included, as npm, yarn and pnpm read it. */
export function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf('{');
  if (open === -1) return [pattern];
  const separators = [open];
  let depth = 0;
  for (let index = open; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '{') depth++;
    if (char === '}') depth--;
    if (char === ',' && depth === 1) separators.push(index);
    if (depth > 0) continue;
    if (separators.length === 1) return [pattern];
    separators.push(index);
    const prefix = pattern.slice(0, open);
    const suffix = pattern.slice(index + 1);
    return separators
      .slice(1)
      .flatMap((end, position) => expandBraces(prefix + pattern.slice(separators[position] + 1, end) + suffix));
  }
  return [pattern];
}

function matchSegment(dir: string, segment: string): string[] {
  if (segment === '**') return [dir, ...descendantDirectories(dir)];
  if (!/[*?]/.test(segment)) {
    const next = path.join(dir, segment);
    return existsSync(next) ? [next] : [];
  }
  const segmentPattern = new RegExp(`^${[...segment].map(segmentCharacterPattern).join('')}$`);
  return childDirectories(dir).filter((child) => segmentPattern.test(path.basename(child)));
}

function segmentCharacterPattern(char: string): string {
  if (char === '*') return '[^/]*';
  if (char === '?') return '[^/]';
  return char.replace(/[.+?^${}()|[\]\\*]/g, '\\$&');
}

function childDirectories(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !IGNORED_DIRECTORIES.has(entry.name) && !entry.name.startsWith('.'))
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
}

function descendantDirectories(dir: string): string[] {
  return childDirectories(dir).flatMap((child) => [child, ...descendantDirectories(child)]);
}

/** Every `@frontmcp/*` and `frontmcp` dependency the manifests declare, in any dependency field. */
export function findFrontMcpDependencies(manifests: string[], overlay: FileOverlay): FrontMcpDependency[] {
  const found: FrontMcpDependency[] = [];
  for (const manifest of manifests) {
    const json = readManifest(manifest, overlay.read(manifest));
    for (const field of DEPENDENCY_FIELDS) {
      for (const [name, spec] of Object.entries(json[field] ?? {})) {
        if (isFrontMcpPackage(name)) found.push({ manifest, field, name, spec });
      }
    }
  }
  return found;
}

export function planBumps(dependencies: FrontMcpDependency[], target: string): BumpPlan {
  const plan: BumpPlan = { bumps: [], skipped: [], newer: [] };
  for (const dependency of dependencies) {
    const range = parseRange(dependency.spec);
    if (!range) {
      plan.skipped.push(dependency);
      continue;
    }
    if (!plan.currentVersion || compareVersions(range.version, plan.currentVersion) < 0) {
      plan.currentVersion = range.version;
    }
    const order = compareVersions(range.version, target);
    if (order > 0) plan.newer.push(dependency);
    if (order < 0) plan.bumps.push({ ...dependency, from: dependency.spec, to: `${range.prefix}${target}` });
  }
  return plan;
}

/** A peer a project lists below the range the crossed entries take for it. */
export interface PeerBump extends PackageBump {
  /** The entries that take the peer at a higher range. */
  entries: string[];
}

export interface PeerPlan {
  bumps: PeerBump[];
  /** Specs this command does not rewrite (`5.x`, `>=5.0.0`), left as they are. */
  skipped: Array<FrontMcpDependency & { entries: string[] }>;
}

/**
 * The peers of `entries` (`peerRanges`) the manifests list below the version their range starts at, raised to it in
 * the spec's own form: `^5.4.0` to `^6.1.1`, `5.11.1` to `6.1.1`. A package the project doesn't list is not added.
 */
export function planPeerBumps(manifests: string[], overlay: FileOverlay, entries: BreakingChangeEntry[]): PeerPlan {
  const minimums = new Map<string, { version: string; entries: string[] }>();
  for (const entry of entries) {
    for (const [name, range] of Object.entries(entry.peerRanges ?? {})) {
      const version = parseRange(range)?.version;
      if (!version) continue;
      const known = minimums.get(name) ?? { version, entries: [] };
      if (compareVersions(version, known.version) > 0) known.version = version;
      known.entries.push(entry.id);
      minimums.set(name, known);
    }
  }
  const plan: PeerPlan = { bumps: [], skipped: [] };
  for (const manifest of manifests) {
    const json = readManifest(manifest, overlay.read(manifest));
    for (const field of DEPENDENCY_FIELDS) {
      for (const [name, spec] of Object.entries(json[field] ?? {})) {
        const minimum = minimums.get(name);
        if (!minimum) continue;
        const range = parseRange(spec);
        if (!range) plan.skipped.push({ manifest, field, name, spec, entries: minimum.entries });
        else if (compareVersions(range.version, minimum.version) < 0) {
          const to = `${range.prefix}${minimum.version}`;
          plan.bumps.push({ manifest, field, name, spec, from: spec, to, entries: minimum.entries });
        }
      }
    }
  }
  return plan;
}

export function applyBumps(bumps: PackageBump[], overlay: FileOverlay): void {
  const manifests = new Set(bumps.map((bump) => bump.manifest));
  for (const manifest of manifests) {
    const text = overlay.read(manifest);
    const json = readManifest(manifest, text);
    for (const bump of bumps.filter((candidate) => candidate.manifest === manifest)) {
      const dependencies = json[bump.field];
      if (dependencies) dependencies[bump.name] = bump.to;
    }
    overlay.write(manifest, stringifyManifest(json, text));
  }
}

/** Source files under `root`, skipping dependencies, build output and hidden directories. */
export function listSourceFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory() && !IGNORED_DIRECTORIES.has(entry.name)) visit(fullPath);
      if (entry.isFile() && SOURCE_FILE_PATTERN.test(entry.name) && !entry.name.endsWith('.d.ts')) files.push(fullPath);
    }
  };
  visit(root);
  return files.sort();
}
