// file: libs/sdk/src/skill/sep-2640/sep-2640.skill-entry.ts

/**
 * SEP-2640 skill entries, as `skills/list` and `skills/get` carry them: the skill's `SKILL.md` URI, its
 * frontmatter verbatim, and a manifest of every file it serves with the SHA-256 digest and size of the
 * exact bytes `resources/read` returns for that caller.
 */

import { base64Decode, isAbsolute, joinPath, lstat, pathResolve, readdir, sha256Hex, stat } from '@frontmcp/utils';

import type { FrontMcpLogger, ScopeEntry, SkillEntry } from '../../common';
import type { SkillContent } from '../../common/interfaces';
import { ResourceNotFoundError } from '../../errors';
import { filterSkillsByAuthorities } from '../skill-authorities.helper';
import { isSkillServable } from '../skill-filter.helper';
import { parseSkillMdFrontmatter } from '../skill-md-parser';
import type { SkillInstance } from '../skill.instance';
import { SKILL_MD_MIME_TYPE } from './sep-2640.constants';
import {
  findExternalProviderSkill,
  getSepServedSkills,
  readSkillFileByPath,
  renderSkillMd,
  type SkillFileReadResult,
} from './sep-2640.resource-helpers';
import { SKILL_LIMITS } from './sep-2640.serving';
import { buildSkillUri } from './sep-2640.uri';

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

/** Paths of the files below `dir`, relative to it and `/`-separated; none when it does not exist. */
async function filesBelow(dir: string, watched: Map<string, string>): Promise<string[]> {
  watched.set(dir, await stampOf(dir));
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const files: string[] = [];
  for (const name of names.sort()) {
    const path = joinPath(dir, name);
    const info = await lstat(path);
    // A linked file is served when it stays inside the skill; a linked directory is not followed.
    if (info.isDirectory()) {
      for (const child of await filesBelow(path, watched)) files.push(`${name}/${child}`);
    } else if (info.isFile() || (info.isSymbolicLink() && (await isLinkedFile(path)))) {
      watched.set(path, await stampOf(path));
      files.push(name);
    }
  }
  return files;
}

/** What a file or directory looks like now: its modification time and size, or that it is missing. */
async function stampOf(path: string): Promise<string> {
  try {
    const info = await stat(path);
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
    return (await stat(path)).isFile();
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

/**
 * The paths, relative to the skill directory, of every file a skill serves besides its `SKILL.md`: its
 * resource directories, a skill directory's other files, and the references and examples its content carries.
 * Each directory and file read from disk is recorded in `watched` with its stamp.
 */
export async function listSkillFilePaths(
  instance: SkillInstance,
  content: SkillContent,
  watched = new Map<string, string>(),
): Promise<string[]> {
  const paths = new Set<string>();
  for (const kind of RESOURCE_DIRECTORIES) {
    const dir = resourceDirectoryOf(instance, kind);
    if (!dir) continue;
    for (const file of await filesBelow(dir, watched)) paths.add(`${kind}/${file}`);
  }
  const publishedDir = instance.getPublishedDir();
  if (publishedDir) {
    for (const file of await filesBelow(publishedDir, watched)) {
      const top = file.split('/')[0];
      if (file.toLowerCase() === 'skill.md' || (RESOURCE_DIRECTORIES as readonly string[]).includes(top)) continue;
      paths.add(file);
    }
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
}

/**
 * The files besides `SKILL.md` each skill serves, kept while its content (its registration or load) is the same and
 * none of the files and directories they were read from changed.
 */
const otherFilesCache = new WeakMap<
  SkillEntry,
  { version: unknown; files: Promise<ServedSkillFile[]>; watched: ReadonlyMap<string, string> }
>();

function servedFile(path: string, uri: string, mimeType: string, bytes: Uint8Array): ServedSkillFile {
  return { path, uri, mimeType, digest: `sha256:${sha256Hex(bytes)}`, size: bytes.byteLength };
}

/** Each file besides `SKILL.md` a registered skill serves, as `resources/read` serves it; one not served is left out. */
async function readOtherFiles(
  skill: SkillEntry,
  content: SkillContent,
  watched: Map<string, string>,
): Promise<ServedSkillFile[]> {
  const instance = skill as SkillInstance;
  const files: ServedSkillFile[] = [];
  for (const path of await listSkillFilePaths(instance, content, watched)) {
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
  return files;
}

/**
 * The files besides `SKILL.md` of a registered skill, read once per version of its content: a new registration (a
 * bundle swap re-registers), a reload of the skill, or a change to a file or directory they were read from gives a
 * new version, and only then are its files read again. A check stats what was read, and reads nothing.
 * The list is built from the version it is kept under, the content `resources/read` serves the files from.
 */
async function otherFilesOf(skill: SkillEntry): Promise<ServedSkillFile[]> {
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
  const skillMd = await renderSkillMd(scope, content, authInfo);
  const skillMdFile = servedFile('SKILL.md', skillMdUriOf(skill), SKILL_MD_MIME_TYPE, textBytes(skillMd));
  return { skillMd, files: [skillMdFile, ...(await otherFilesOf(skill))] };
}

function entryOf({ skillMd, files }: ServedSkill): SkillsExtensionEntry {
  return {
    uri: files[0].uri,
    frontmatter: parseSkillMdFrontmatter(skillMd).frontmatter,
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
 * The entry of a listed skill whose files could not be read: its `SKILL.md` URI, the frontmatter its metadata gives,
 * and `"dynamic"` files, which a host reads without a manifest to check them against.
 */
export function degradedSkillEntry(
  skill: SkillEntry | undefined,
  metadata: { name: string; description?: string },
): SkillsExtensionEntry {
  const segments = skill?.getSkillPathSegments() ?? [metadata.name];
  return {
    uri: buildSkillUri(segments, 'SKILL.md'),
    frontmatter: { name: segments[segments.length - 1], description: metadata.description ?? '' },
    resources: 'dynamic',
  };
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
