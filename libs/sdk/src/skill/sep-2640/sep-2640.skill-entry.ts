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
import { parseSkillMdFrontmatter } from '../skill-md-parser';
import type { SkillInstance } from '../skill.instance';
import {
  getSepServedSkills,
  loadExternalProviderSkill,
  readSkillFileByPath,
  renderSkillMd,
  type SkillFileReadResult,
} from './sep-2640.resource-helpers';
import { buildSkillUri } from './sep-2640.uri';

/** Per-skill limits hosts must accept and servers should not exceed (SEP-2640). */
export const SKILL_LIMITS = Object.freeze({ files: 512, bytes: 16 * 1024 * 1024 });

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

/** Whether the scope serves `skill://` resources, which SEP-2640 entries point at (`skillsConfig.mcpResources`). */
export function servesSkillResources(scope: Pick<ScopeEntry, 'metadata'>): boolean {
  return scope.metadata?.skillsConfig?.mcpResources !== false;
}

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

/** The bytes a `resources/read` result for a skill file carries. */
function bytesOf(result: SkillFileReadResult): Uint8Array {
  return result.kind === 'text' ? new TextEncoder().encode(result.content) : base64Decode(result.blob);
}

function fileEntry(uri: string, bytes: Uint8Array): SkillFileEntry {
  return { uri, digest: `sha256:${sha256Hex(bytes)}`, size: bytes.byteLength };
}

/** Paths of the files below `dir`, relative to it and `/`-separated; none when it does not exist. */
async function filesBelow(dir: string): Promise<string[]> {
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
      for (const child of await filesBelow(path)) files.push(`${name}/${child}`);
    } else if (info.isFile() || (info.isSymbolicLink() && (await isLinkedFile(path)))) {
      files.push(name);
    }
  }
  return files;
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
 */
export async function listSkillFilePaths(instance: SkillInstance, content: SkillContent): Promise<string[]> {
  const paths = new Set<string>();
  for (const kind of RESOURCE_DIRECTORIES) {
    const dir = resourceDirectoryOf(instance, kind);
    if (!dir) continue;
    for (const file of await filesBelow(dir)) paths.add(`${kind}/${file}`);
  }
  const publishedDir = instance.getPublishedDir();
  if (publishedDir) {
    for (const file of await filesBelow(publishedDir)) {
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

/** The entry for a skill whose `SKILL.md` is `skillMd`, served at `uri` with `files` beside it. */
function entryOf(uri: string, skillMd: string, files: SkillFileEntry[]): SkillsExtensionEntry {
  return {
    uri,
    frontmatter: parseSkillMdFrontmatter(skillMd).frontmatter,
    resources: [fileEntry(uri, new TextEncoder().encode(skillMd)), ...files],
  };
}

/**
 * The entry for a registered skill, built from the bytes this caller reads: the `SKILL.md` rendered for
 * `authInfo` (a plugin's skill source may list only the actions the caller may run) and each other file
 * as `resources/read` serves it. A file listed but not served is left out.
 */
export async function buildRegisteredSkillEntry(
  scope: ScopeEntry,
  skill: SkillEntry,
  content: SkillContent,
  authInfo: unknown,
): Promise<SkillsExtensionEntry> {
  const instance = skill as SkillInstance;
  const uri = skillMdUriOf(skill);
  const files: SkillFileEntry[] = [];
  for (const path of await listSkillFilePaths(instance, content)) {
    let result: SkillFileReadResult;
    try {
      result = await readSkillFileByPath(instance, path);
    } catch (error) {
      if (error instanceof ResourceNotFoundError) continue;
      throw error;
    }
    files.push(fileEntry(buildSkillUri(skill.getSkillPathSegments(), path), bytesOf(result)));
  }
  const entry = entryOf(uri, await renderSkillMd(scope, content, authInfo), files);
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
 * The entry for a skill a read-only external provider serves at `skill://<name>/SKILL.md`, its only file;
 * undefined when the provider serves no skill by that name there.
 */
export async function providerSkillEntry(
  scope: ScopeEntry,
  name: string,
  authInfo: unknown,
): Promise<SkillsExtensionEntry | undefined> {
  const content = await loadExternalProviderSkill(scope, name);
  if (!content) return undefined;
  return entryOf(buildSkillUri([content.name], 'SKILL.md'), await renderSkillMd(scope, content, authInfo), []);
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
