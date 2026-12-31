// file: libs/sdk/src/skill/sep-2640/sep-2640.skill-entry.ts

/**
 * SEP-2640 skill entries, as `skills/list` and `skills/get` carry them: the skill's `SKILL.md` URI, its
 * frontmatter verbatim, and a manifest of every file it serves with the SHA-256 digest and size of the
 * exact bytes `resources/read` returns for that caller.
 */

import { base64Decode, isAbsolute, joinPath, pathResolve, sha256Hex } from '@frontmcp/utils';

import type { FrontMcpLogger, ScopeEntry, SkillEntry } from '../../common';
import type { SkillContent } from '../../common/interfaces';
import { InvalidSkillError, ResourceNotFoundError } from '../../errors';
import { filterSkillsByAuthorities } from '../skill-authorities.helper';
import { skillFiles } from '../skill-files';
import { isSkillServable } from '../skill-filter.helper';
import { isHiddenFile } from '../skill-hidden-files';
import { frontmatterSizeProblem, parseSkillMdFrontmatter } from '../skill-md-parser';
import type { SkillInstance } from '../skill.instance';
import { SKILL_MD_MIME_TYPE, SKILL_URI_SCHEME } from './sep-2640.constants';
import {
  findExternalProviderSkill,
  getSepServedSkills,
  readSkillFileByPath,
  renderServedSkillMd,
  renderSkillMd,
  type SkillFileReadResult,
} from './sep-2640.resource-helpers';
import { SKILL_LIMITS } from './sep-2640.serving';
import { buildSkillUri } from './sep-2640.uri';

/** The `mimeType` of a directory resource. */
export const DIRECTORY_MIME_TYPE = 'inode/directory';

/** One file of a skill, with what a host needs to verify it. */
export interface SkillFileEntry {
  uri: string;
  digest: string;
  size: number;
}

/** A skill as `skills/list` and `skills/get` describe it under SEP-2640. */
export interface SkillsExtensionEntry {
  uri: string;
  frontmatter: Record<string, unknown>;
  resources: SkillFileEntry[] | 'dynamic';
}

/** The resource directories a skill may declare; `readSkillFileByPath` serves each under its own name. */
const RESOURCE_DIRECTORIES = ['references', 'examples', 'scripts', 'assets'] as const;

/** Skills whose size was already reported, so each is warned about once per process. */
const reportedOverLimit = new Set<string>();
const reportedInvalid = new Set<string>();

/** The WHATWG form of a URI, which SEP-2640 compares URIs by; undefined when it does not parse. */
export function canonicalUri(uri: string): string | undefined {
  try {
    return new URL(uri).href;
  } catch {
    return undefined;
  }
}

/** The registered skill, hidden ones included, whose `SKILL.md` is served at `uri`. */
export function findSkillBySkillMdUri(scope: ScopeEntry, uri: string): SkillEntry | undefined {
  const canonical = canonicalUri(uri);
  if (canonical === undefined) return undefined;
  return getSepServedSkills(scope).find((skill) => canonicalUri(skillMdUriOf(skill)) === canonical);
}

/**
 * Whether the caller may see a skill: its authorities let it, and the `skills:filter` flow keeps it for
 * `filterCtx` (the request context, tagged with its surface).
 */
export async function isSkillShownTo(
  scope: ScopeEntry,
  skill: SkillEntry,
  authInfo: unknown,
  filterCtx: object,
): Promise<boolean> {
  const [authorized] = await filterSkillsByAuthorities(scope, [skill], (authInfo ?? {}) as Record<string, unknown>);
  return authorized !== undefined && (await isSkillServable(scope, skill, filterCtx));
}

/** The `skill://<skill-path>/SKILL.md` URI a registered skill is served at. */
export function skillMdUriOf(skill: SkillEntry): string {
  return buildSkillUri(skill.getSkillPathSegments(), 'SKILL.md');
}

function textBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** The bytes a `resources/read` result for a skill file carries. */
function bytesOf(result: SkillFileReadResult): Uint8Array {
  return result.kind === 'text' ? textBytes(result.content) : base64Decode(result.blob);
}

/**
 * Paths of the files and folders below `dir` that are not hidden, relative to it and `/`-separated, a folder's with a
 * `/` at its end; undefined when it does not exist.
 */
async function pathsBelow(dir: string, watched: Map<string, string>): Promise<string[] | undefined> {
  watched.set(dir, await stampOf(dir));
  let names: string[];
  try {
    names = await skillFiles.readdir(dir);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  const paths: string[] = [];
  for (const name of names.sort()) {
    if (name.startsWith('.')) continue;
    const path = joinPath(dir, name);
    const info = await skillFiles.lstat(path);
    // A linked file is served when it stays inside the skill; a linked directory is not followed.
    if (info.isDirectory()) {
      paths.push(`${name}/`);
      for (const child of (await pathsBelow(path, watched)) ?? []) paths.push(`${name}/${child}`);
    } else if (info.isFile() || (info.isSymbolicLink() && (await isLinkedFile(path)))) {
      watched.set(path, await stampOf(path));
      paths.push(name);
    }
  }
  return paths;
}

/** What a file or directory looks like now: its modification time and size, or that it is missing. */
async function stampOf(path: string): Promise<string> {
  try {
    const info = await skillFiles.stat(path);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return 'missing';
  }
}

/** Whether any of the files and directories a file list was read from changed since it was read. */
async function changedSince(watched: ReadonlyMap<string, string>): Promise<boolean> {
  for (const [path, stamp] of watched) {
    if ((await stampOf(path)) !== stamp) return true;
  }
  return false;
}

async function isLinkedFile(path: string): Promise<boolean> {
  try {
    return (await skillFiles.stat(path)).isFile();
  } catch {
    return false;
  }
}

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** The directory a skill serves `kind` from, resolved as `readSkillFileByPath` resolves it. */
function resourceDirectoryOf(instance: SkillInstance, kind: (typeof RESOURCE_DIRECTORIES)[number]): string | undefined {
  const configured = instance.getResources()?.[kind];
  const baseDir = instance.getBaseDir();
  if (configured) {
    if (isAbsolute(configured)) return configured;
    return baseDir ? pathResolve(baseDir, configured) : undefined;
  }
  const publishedDir = instance.getPublishedDir();
  return publishedDir ? joinPath(publishedDir, kind) : undefined;
}

/** Warn when folders a skill serves hold hidden files, which it does not publish: how many, and in which folder. */
export async function warnHiddenFiles(instance: SkillInstance, logger: FrontMcpLogger): Promise<void> {
  const publishedDir = instance.getPublishedDir();
  const dirs = publishedDir ? [publishedDir] : RESOURCE_DIRECTORIES.map((kind) => resourceDirectoryOf(instance, kind));
  for (const dir of dirs) {
    const hidden = dir ? await countHiddenFiles(dir) : 0;
    if (hidden === 0) continue;
    logger.warn(
      `Not published from the skill folder ${dir}: ${hidden} files or folders whose names begin with a dot, or links to ` +
        'them. Rename what clients of the skill need.',
    );
  }
}

/** How many files and folders below `dir` are hidden, a hidden folder counted once. */
async function countHiddenFiles(dir: string, root = dir): Promise<number> {
  const names = await skillFiles.readdir(dir).catch((): string[] => []);
  let hidden = 0;
  for (const name of names) {
    // macOS writes this one by itself
    if (name === '.DS_Store') continue;
    const path = joinPath(dir, name);
    if (await isHiddenFile(root, path)) {
      hidden++;
      continue;
    }
    // A file removed in the meantime is no reason to fail the start
    const info = await skillFiles.lstat(path).catch(() => undefined);
    if (info?.isDirectory()) hidden += await countHiddenFiles(path, root);
  }
  return hidden;
}

/**
 * The paths, relative to the skill directory, of every file a skill serves besides its `SKILL.md`: its
 * resource directories and a skill directory's other files, or for a skill declared in code, the references and
 * examples its content carries.
 */
export async function listSkillFilePaths(instance: SkillInstance, content: SkillContent): Promise<string[]> {
  return (await listSkillPaths(instance, content, new Map())).filter((path) => !path.endsWith('/'));
}

/**
 * The files of `listSkillFilePaths` and the folders on disk, whose paths end in `/`. Each one read is recorded in
 * `watched` with its stamp.
 */
async function listSkillPaths(
  instance: SkillInstance,
  content: SkillContent,
  watched: Map<string, string>,
): Promise<string[]> {
  const paths = new Set<string>();
  const publishedDir = instance.getPublishedDir();
  for (const kind of RESOURCE_DIRECTORIES) {
    const dir = resourceDirectoryOf(instance, kind);
    if (!dir || (publishedDir && (await isHiddenFile(publishedDir, dir)))) continue;
    const below = await pathsBelow(dir, watched);
    if (below) for (const path of ['', ...below]) paths.add(`${kind}/${path}`);
  }
  if (publishedDir) {
    for (const path of (await pathsBelow(publishedDir, watched)) ?? []) {
      const top = path.split('/')[0];
      if (path.toLowerCase() === 'skill.md' || (RESOURCE_DIRECTORIES as readonly string[]).includes(top)) continue;
      paths.add(path);
    }
    return [...paths].sort();
  }
  for (const reference of content.resolvedReferences ?? []) {
    if (reference.filename) paths.add(`references/${reference.filename}`);
  }
  for (const example of content.resolvedExamples ?? []) {
    if (example.filename) paths.add(`examples/${example.filename}`);
  }
  return [...paths].sort();
}

/** A file a skill serves, as `resources/read` returns it: its type, and the digest and size of its bytes. */
interface ServedSkillFile {
  /** Path relative to the skill directory, `/`-separated. */
  path: string;
  uri: string;
  mimeType: string;
  digest: string;
  size: number;
}

/** A skill's `SKILL.md` as one caller reads it, and every file the skill serves, its `SKILL.md` first. */
interface ServedSkill {
  skillMd: string;
  files: ServedSkillFile[];
  /** Paths of the folders on disk, each with a `/` at its end. */
  folders: string[];
}

type OtherFiles = Pick<ServedSkill, 'files' | 'folders'>;

/**
 * The files besides `SKILL.md` each skill serves, kept while its content (its registration or load) is the same and
 * none of the files and directories they were read from changed.
 */
const otherFilesCache = new WeakMap<
  SkillEntry,
  { version: unknown; files: Promise<OtherFiles>; watched: ReadonlyMap<string, string> }
>();

function servedFile(path: string, uri: string, mimeType: string, bytes: Uint8Array): ServedSkillFile {
  return { path, uri, mimeType, digest: `sha256:${sha256Hex(bytes)}`, size: bytes.byteLength };
}

/** Each file besides `SKILL.md` a registered skill serves, as `resources/read` serves it; one not served is left out. */
async function readOtherFiles(
  skill: SkillEntry,
  content: SkillContent,
  watched: Map<string, string>,
): Promise<OtherFiles> {
  const instance = skill as SkillInstance;
  const files: ServedSkillFile[] = [];
  const folders: string[] = [];
  for (const path of await listSkillPaths(instance, content, watched)) {
    if (path.endsWith('/')) {
      folders.push(path);
      continue;
    }
    let result: SkillFileReadResult;
    try {
      // The reader takes a URI path, so a name like `100%.txt` is encoded first
      result = await readSkillFileByPath(instance, path.split('/').map(encodeURIComponent).join('/'));
    } catch (error) {
      if (error instanceof ResourceNotFoundError) continue;
      throw error;
    }
    files.push(servedFile(path, buildSkillUri(skill.getSkillPathSegments(), path), result.mimeType, bytesOf(result)));
  }
  return { files, folders };
}

/**
 * The files besides `SKILL.md` of a registered skill, read once per version of its content: a new registration (a
 * bundle swap re-registers), a reload of the skill, or a change to a file or directory they were read from gives a
 * new version, and only then are its files read again. A check stats what was read, and reads nothing.
 * The list is built from the version it is kept under, the content `resources/read` serves the files from.
 */
async function otherFilesOf(skill: SkillEntry): Promise<OtherFiles> {
  const version = await skill.load();
  const cached = otherFilesCache.get(skill);
  if (cached?.version === version) {
    const files = await cached.files;
    if (!(await changedSince(cached.watched))) return files;
  }
  const watched = new Map<string, string>();
  const files = readOtherFiles(skill, version, watched);
  otherFilesCache.set(skill, { version, files, watched });
  files.catch(() => {
    if (otherFilesCache.get(skill)?.files === files) otherFilesCache.delete(skill);
  });
  return files;
}

/** The skills whose files below another skill's path were reported, as `<outer path> <inner path>`. */
const reportedOverlaps = new Set<string>();

/**
 * `others` without what lies at or below the path of another served skill: `findSkillOfFile` gives a URI there to the
 * skill with the longer path. Each pair of skills is warned about once per process.
 */
function withoutFilesOfOthers(scope: ScopeEntry, skill: SkillEntry, others: OtherFiles): OtherFiles {
  const root = `${skill.getSkillPath()}/`;
  let { files, folders } = others;
  for (const inner of getSepServedSkills(scope)) {
    const innerPath = inner.getSkillPath();
    if (!innerPath.startsWith(root)) continue;
    const isOwn = (path: string) => !path.startsWith(`${innerPath.slice(root.length)}/`);
    const own = { files: files.filter(({ path }) => isOwn(path)), folders: folders.filter(isOwn) };
    const pair = `${root} ${innerPath}`;
    if (own.files.length < files.length && !reportedOverlaps.has(pair)) {
      reportedOverlaps.add(pair);
      scope.logger.warn(
        `Skill "${skill.name}" is served without its files below skill://${innerPath}, which is the path of skill ` +
          `"${inner.name}". Give one of them another skillPath, or move the files.`,
      );
    }
    ({ files, folders } = own);
  }
  return { files, folders };
}

/**
 * A registered skill as this caller reads it: the `SKILL.md` rendered for `authInfo` (a plugin's skill source may
 * list only the actions the caller may run), digested on each request, and its other files from the cache.
 */
async function servedSkill(
  scope: ScopeEntry,
  skill: SkillEntry,
  content: SkillContent,
  authInfo: unknown,
): Promise<ServedSkill> {
  const skillMd = await renderServedSkillMd(scope, skill, content, authInfo);
  const skillMdFile = servedFile('SKILL.md', skillMdUriOf(skill), SKILL_MD_MIME_TYPE, textBytes(skillMd));
  const { files, folders } = withoutFilesOfOthers(scope, skill, await otherFilesOf(skill));
  return { skillMd, files: [skillMdFile, ...files], folders };
}

function entryOf({ skillMd, files }: Omit<ServedSkill, 'folders'>): SkillsExtensionEntry {
  const { frontmatter } = parseSkillMdFrontmatter(skillMd);
  const sizeProblem = frontmatterSizeProblem(frontmatter);
  if (sizeProblem) throw new InvalidSkillError(files[0].uri, sizeProblem);
  return {
    uri: files[0].uri,
    frontmatter,
    resources: files.map(({ uri, digest, size }) => ({ uri, digest, size })),
  };
}

/** The entry for a registered skill, built from the bytes this caller reads. */
export async function buildRegisteredSkillEntry(
  scope: ScopeEntry,
  skill: SkillEntry,
  content: SkillContent,
  authInfo: unknown,
): Promise<SkillsExtensionEntry> {
  const entry = entryOf(await servedSkill(scope, skill, content, authInfo));
  warnOverLimits(scope.logger, entry);
  await warnInvalid(scope.logger, entry);
  return entry;
}

/** The entry for a registered skill, loaded as `resources/read` loads it; undefined when it does not load. */
export async function registeredSkillEntry(
  scope: ScopeEntry,
  skill: SkillEntry,
  authInfo: unknown,
): Promise<SkillsExtensionEntry | undefined> {
  const loaded = await scope.skills?.loadSkill(skill.metadata.id ?? skill.name);
  return loaded ? buildRegisteredSkillEntry(scope, skill, loaded.skill, authInfo) : undefined;
}

/**
 * The entry for a skill a read-only external provider serves at `skill://<name>/SKILL.md`, its only file;
 * undefined when the provider serves no skill by that name there, or the caller may not see it.
 */
export async function providerSkillEntry(
  scope: ScopeEntry,
  name: string,
  authInfo: unknown,
  filterCtx: object,
): Promise<SkillsExtensionEntry | undefined> {
  const external = await findExternalProviderSkill(scope, name);
  if (!external) return undefined;
  // Judged as a registered skill is: its authorities, then `availableWhen` and the `skills:filter` flow
  const [authorized] = await filterSkillsByAuthorities(
    scope,
    [external.entry],
    (authInfo ?? {}) as Record<string, unknown>,
  );
  if (!authorized || !(await isSkillServable(scope, external.entry, filterCtx))) return undefined;
  const content = external.content;
  const skillMd = await renderSkillMd(scope, content, authInfo);
  const uri = buildSkillUri([content.name], 'SKILL.md');
  return entryOf({ skillMd, files: [servedFile('SKILL.md', uri, SKILL_MD_MIME_TYPE, textBytes(skillMd))] });
}

/** A child of a directory resource: a subdirectory, or a file with its type and size. */
export interface SkillDirectoryChild {
  uri: string;
  name: string;
  mimeType: string;
  size?: number;
}

/** The served skill a directory URI lies in, hidden ones included, and the directory's path inside it. */
export function findSkillDirectory(scope: ScopeEntry, uri: string): { skill: SkillEntry; path: string } | undefined {
  const parsed = canonicalUri(uri);
  if (parsed === undefined) return undefined;
  let canonical = parsed;
  while (canonical.endsWith('/')) canonical = canonical.slice(0, -1);
  let found: { skill: SkillEntry; path: string; rootLength: number } | undefined;
  for (const skill of getSepServedSkills(scope)) {
    const root = canonicalUri(buildSkillUri(skill.getSkillPathSegments()));
    if (root === undefined || (canonical !== root && !canonical.startsWith(`${root}/`))) continue;
    if (found && found.rootLength >= root.length) continue;
    const path = decodePath(canonical.slice(root.length + 1));
    if (path !== undefined) found = { skill, path, rootLength: root.length };
  }
  return found && { skill: found.skill, path: found.path };
}

/**
 * The children of the directory of a skill a read-only external provider serves, which holds its `SKILL.md` alone;
 * undefined when `uri` is no such directory, or the caller may not see the skill.
 */
export async function readProviderSkillDirectory(
  scope: ScopeEntry,
  uri: string,
  authInfo: unknown,
  filterCtx: object,
): Promise<SkillDirectoryChild[] | undefined> {
  const name = uri.startsWith(SKILL_URI_SCHEME) ? decodePath(uri.slice(SKILL_URI_SCHEME.length)) : undefined;
  const entry = name ? await providerSkillEntry(scope, name, authInfo, filterCtx) : undefined;
  if (!entry || entry.resources === 'dynamic') return undefined;
  return entry.resources.map(({ uri, size }) => ({ uri, name: 'SKILL.md', mimeType: SKILL_MD_MIME_TYPE, size }));
}

function decodePath(encoded: string): string | undefined {
  try {
    return encoded
      .split('/')
      .filter((segment) => segment.length > 0)
      .map(decodeURIComponent)
      .join('/');
  } catch {
    return undefined;
  }
}

/**
 * The direct children of the directory at `path` inside a registered skill (`''` for its root), as this
 * caller reads them, sorted by URI; undefined when the skill serves no directory there.
 */
export async function readSkillDirectory(
  scope: ScopeEntry,
  skill: SkillEntry,
  path: string,
  authInfo: unknown,
): Promise<SkillDirectoryChild[] | undefined> {
  const loaded = await scope.skills?.loadSkill(skill.metadata.id ?? skill.name);
  if (!loaded) return undefined;
  const prefix = path ? `${path}/` : '';
  const children = new Map<string, SkillDirectoryChild>();
  const { files, folders } = await servedSkill(scope, skill, loaded.skill, authInfo);
  const addFolder = (name: string) => {
    const uri = buildSkillUri(skill.getSkillPathSegments(), `${prefix}${name}`);
    children.set(name, { uri, name, mimeType: DIRECTORY_MIME_TYPE });
  };
  for (const folder of folders) {
    const [name, ...below] = folder.startsWith(prefix) ? folder.slice(prefix.length).split('/') : [];
    if (name && below.length > 0) addFolder(name);
  }
  for (const file of files) {
    if (!file.path.startsWith(prefix)) continue;
    const [name, ...below] = file.path.slice(prefix.length).split('/');
    if (below.length === 0) {
      children.set(name, { uri: file.uri, name, mimeType: file.mimeType, size: file.size });
    } else if (!children.has(name)) {
      addFolder(name);
    }
  }
  if (children.size === 0 && !folders.includes(prefix)) return undefined;
  return [...children.values()].sort((left, right) => (left.uri < right.uri ? -1 : left.uri > right.uri ? 1 : 0));
}

/** Warn, once per skill, about an entry that hosts refuse. */
async function warnInvalid(logger: FrontMcpLogger, entry: SkillsExtensionEntry): Promise<void> {
  if (reportedInvalid.has(entry.uri)) return;
  const { skillEntryProblems } = await import('../../skill-client/skills-client.js');
  const problems = skillEntryProblems(entry);
  if (problems.length === 0) return;
  reportedInvalid.add(entry.uri);
  logger.warn(`Hosts of the Skills extension may refuse ${entry.uri}: ${problems.join('; ')}`);
}

/** Warn, once per skill, when a skill serves more files or bytes than hosts must accept. */
function warnOverLimits(logger: FrontMcpLogger, entry: SkillsExtensionEntry): void {
  if (entry.resources === 'dynamic' || reportedOverLimit.has(entry.uri)) return;
  const files = entry.resources.length;
  const bytes = entry.resources.reduce((total, file) => total + file.size, 0);
  if (files <= SKILL_LIMITS.files && bytes <= SKILL_LIMITS.bytes) return;
  reportedOverLimit.add(entry.uri);
  logger.warn(
    `Skill ${entry.uri} serves ${files} files and ${bytes} bytes; SEP-2640 hosts need only accept ` +
      `${SKILL_LIMITS.files} files and ${SKILL_LIMITS.bytes} bytes per skill, so some may refuse it`,
  );
}
