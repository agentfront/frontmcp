// file: libs/sdk/src/skill/sep-2640/sep-2640.resource-helpers.ts

/**
 * Helpers for serving skills under the SEP-2640 `skill://` scheme.
 *
 * These helpers wrap the `SkillRegistry` and address skills by their
 * effective `<skill-path>` (the multi-segment URI locator) rather than by
 * display name only.
 */

import {
  isAbsolute,
  isHiddenBelow,
  isHiddenTarget,
  joinPath,
  pathResolve,
  readFileBuffer,
  realpath,
} from '@frontmcp/utils';

import type { ScopeEntry, SkillEntry } from '../../common';
import type { SkillLoadResult } from '../../common/entries/skill.entry';
import type { SkillContent } from '../../common/interfaces';
import type { SkillMetadata } from '../../common/metadata/skill.metadata';
import { PublicMcpError, ResourceNotFoundError } from '../../errors';
import { SkillBundleNotLoadedError } from '../errors/skill-bundle-not-loaded.error';
import { assertSkillAuthorized, filterSkillsByAuthorities } from '../skill-authorities.helper';
import { findSkillCatalogSource, readySkillCatalog } from '../skill-catalog-source';
import { createSkillEntryResolver, loadRegisteredSkill } from '../skill-entry.resolver';
import { externalSkillEntry } from '../skill-external-entry';
import { isSkillServable } from '../skill-filter.helper';
import { parseSkillMdFrontmatter } from '../skill-md-parser';
import type { SkillInstance } from '../skill.instance';
import { serializeSkillMd } from './sep-2640.builders';
import { warnSkillAliasRead } from './sep-2640.deprecations';
import { isAgentSkillName, skillAliases } from './sep-2640.skill-name';

/**
 * Get all skills visible under MCP that the SEP-2640 transport binding
 * should surface (skills whose `visibility` allows MCP).
 */
export function getSepVisibleSkills(scope: ScopeEntry): SkillEntry[] {
  const registry = scope.skills;
  if (!registry || !registry.hasAny()) return [];
  return registry.getSkills({ visibility: 'mcp' });
}

/**
 * Every skill a `skill://` URI may address: the MCP-visible ones, then those hidden from discovery
 * (`hideFromDiscovery`), which `skills/get` and `resources/read` still serve. Listings use
 * {@link getSepVisibleSkills}.
 */
export function getSepServedSkills(scope: ScopeEntry): SkillEntry[] {
  const registry = scope.skills;
  if (!registry || !registry.hasAny()) return [];
  const served = registry.getSkills({ visibility: 'mcp', includeHidden: true });
  const isHidden = (skill: SkillEntry) => skill.metadata.hideFromDiscovery === true;
  return [...served.filter((skill) => !isHidden(skill)), ...served.filter(isHidden)];
}

/**
 * Skills a read-only external provider (`skillsConfig.externalProvider`) serves that no registered skill
 * shadows. They have no directory or nested path, so each is addressed by its name.
 */
export async function getExternalProviderSkills(scope: ScopeEntry): Promise<SkillMetadata[]> {
  const registry = scope.skills;
  if (registry?.getExternalProvider()?.isReadOnly() !== true) return [];
  const { skills } = await registry.listSkills({ limit: Number.MAX_SAFE_INTEGER });
  const registered = registeredSkillAddresses(registry);
  return skills.filter((metadata) => !registered(metadata.name) && !registered(metadata.id ?? metadata.name));
}

/** Whether `name` is a registered skill's id, name, qualified name, path or alias, which the provider never serves. */
function registeredSkillAddresses(registry: NonNullable<ScopeEntry['skills']>): (name: string) => boolean {
  const resolve = createSkillEntryResolver(registry);
  const addresses = new Set(
    registry.getSkills(true).flatMap((skill) => [skill.getSkillPath(), ...skillAliases(skill)]),
  );
  return (name) => addresses.has(name) || resolve(name) !== undefined;
}

/**
 * The skill a read-only external provider serves at a single-segment `skillPath`, with the entry the visibility rules
 * judge it by (its authorities, `availableWhen` and the `skills:filter` flow), unless a registered skill owns it.
 */
export async function findExternalProviderSkill(
  scope: ScopeEntry,
  skillPath: string,
): Promise<{ content: SkillContent; entry: SkillEntry } | undefined> {
  const content = await loadExternalProviderSkill(scope, skillPath);
  return content && { content, entry: externalSkillEntry(scope, content) };
}

/** The skill a read-only external provider serves at a single-segment `skillPath`, unless a registered skill owns it. */
export async function loadExternalProviderSkill(
  scope: ScopeEntry,
  skillPath: string,
): Promise<SkillContent | undefined> {
  const registry = scope.skills;
  if (registry?.getExternalProvider()?.isReadOnly() !== true) return undefined;
  const registered = registeredSkillAddresses(registry);
  if (skillPath.includes('/') || registered(skillPath)) return undefined;
  const skill = (await registry.loadSkill(skillPath))?.skill;
  // Content that turns out to be a registered skill is served only through that skill's own URI
  return skill && !registered(skill.id) && !registered(skill.name) ? skill : undefined;
}

/**
 * Look up a skill by its effective `<skill-path>` (joined by `/`).
 *
 * Falls back to lookup-by-name when no skill matches the full path —
 * supporting clients that pass `skill://my-skill/SKILL.md` for skills
 * registered without an explicit `metadata.skillPath`.
 *
 * A single-segment path may also be a deprecated alias: the id of such a skill (`skills/search` and the
 * Skilled OpenAPI meta-tools report skills by id), or the name or id of a skill registered at runtime
 * whose name breaks the Agent Skills rules, which is published under a name derived from its id
 * (`Invoices` at `skill://invoices/SKILL.md`). Aliases read, are never listed, log a deprecation warning
 * once, and stop resolving in 2.0. The registry refuses a skill whose id is another skill's path, so an
 * alias names one skill.
 */
export function findSkillByPath(scope: ScopeEntry, skillPath: string): SkillEntry | undefined {
  const registry = scope.skills;
  if (!registry || !registry.hasAny()) return undefined;
  if (typeof skillPath !== 'string' || skillPath.length === 0) return undefined;

  const visible = getSepServedSkills(scope);
  // Exact path match first (multi-segment paths)
  const byPath = visible.find((s) => s.getSkillPath() === skillPath);
  if (byPath) return byPath;

  // Fallback: treat the trailing segment as the skill name
  const segments = skillPath.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) return undefined;
  const lastSegment = segments[segments.length - 1];
  const byName = visible.find((s) => s.name === lastSegment && s.getSkillPath() === lastSegment);
  if (byName) return byName;

  if (segments.length !== 1) return undefined;
  const byAlias = visible.find((s) => skillAliases(s).includes(lastSegment));
  if (byAlias) warnSkillAliasRead(scope.logger, lastSegment, byAlias.getSkillPath());
  return byAlias;
}

/**
 * The skill that a `skill://` file URI names, with the file's path inside it. The URI template gives the first segment
 * as the skill's path, while a nested skill's path has several: the skill with the longest matching path wins.
 */
export function findSkillOfFile(
  scope: ScopeEntry,
  { skillPath, filePath }: { skillPath: string; filePath: string },
): { skill?: SkillEntry; filePath: string } {
  const fullPath = `${skillPath}/${filePath}`;
  let found: SkillEntry | undefined;
  for (const skill of getSepServedSkills(scope)) {
    const path = skill.getSkillPath();
    if (fullPath.startsWith(`${path}/`) && path.length > (found?.getSkillPath().length ?? 0)) found = skill;
  }
  if (!found) return { skill: findSkillByPath(scope, skillPath), filePath };
  return { skill: found, filePath: fullPath.slice(found.getSkillPath().length + 1) };
}

/**
 * A skill's content as its own `SKILL.md` URI serves it: named by the last segment of its path, which
 * differs from its registry name only for a skill registered at runtime under a name the Agent Skills
 * rules refuse.
 */
export function publishedSkillContent(skill: SkillEntry, content: SkillContent): SkillContent {
  const segments = skill.getSkillPathSegments();
  const name = segments[segments.length - 1];
  return content.name === name || isAgentSkillName(content.name) ? content : { ...content, name };
}

/**
 * Load a skill addressed by its `<skill-path>`, asserting MCP visibility and that the
 * `skills:filter` flow lets the caller see it. It waits for a plugin's runtime skills first, and a
 * path that names no skill while they haven't loaded answers the retryable {@link SkillBundleNotLoadedError}.
 */
export async function findAndLoadSkillByPath(
  scope: ScopeEntry,
  skillPath: string,
): Promise<{ loadResult: SkillLoadResult; instance: SkillInstance }> {
  const { notLoadedReason } = await readySkillCatalog(scope);
  const entry = findSkillByPath(scope, skillPath);
  if (!entry && notLoadedReason !== undefined) throw new SkillBundleNotLoadedError(notLoadedReason);

  const registry = scope.skills;
  if (!registry || !registry.hasAny()) {
    throw new PublicMcpError('Skills are not available in this scope.', 'CAPABILITY_NOT_AVAILABLE', 501);
  }

  if (!entry || !(await isSkillServable(scope, entry))) {
    throw new ResourceNotFoundError(`skill://${skillPath}/SKILL.md`);
  }

  const loadResult = await loadRegisteredSkill(registry, entry);
  if (!loadResult) {
    throw new PublicMcpError(`Failed to load skill at "${skillPath}".`, 'INTERNAL_ERROR', 500);
  }
  // The content goes with the registration the caller is checked against: one replaced meanwhile is not served
  if (findSkillByPath(scope, skillPath) !== entry) {
    throw new ResourceNotFoundError(`skill://${skillPath}/SKILL.md`);
  }

  return { loadResult, instance: entry as SkillInstance };
}

/**
 * Refuse a read of a skill the caller may not use. A skill hidden from discovery, which 1.15.0 served to no one,
 * answers as not found, so a caller it is not for learns nothing of it; any other skill answers as a denied call
 * (AuthorityDeniedError, -32003), as before.
 */
export async function assertSkillReadable(
  scope: ScopeEntry,
  skill: SkillEntry,
  authInfo: Record<string, unknown>,
  uri: string,
): Promise<void> {
  if (skill.metadata.hideFromDiscovery !== true) return assertSkillAuthorized(scope, skill, authInfo);
  const [authorized] = await filterSkillsByAuthorities(scope, [skill], authInfo);
  if (!authorized) throw new ResourceNotFoundError(uri);
}

/**
 * A skill's `SKILL.md`, which lists the actions the caller may run when a plugin's skill source judges them, as
 * Skilled OpenAPI's does for its bundle skills.
 */
export async function renderSkillMd(scope: ScopeEntry, skill: SkillContent, authInfo: unknown): Promise<string> {
  const catalogActions = findSkillCatalogSource(scope)?.actions;
  if (!catalogActions || !skill.actions?.length) return serializeSkillMd(skill);
  const actions = await catalogActions.visibleTo(skill, authInfo);
  return serializeSkillMd(skill, undefined, { hint: catalogActions.hint, actions });
}

/**
 * Result of reading a skill sub-file. Mirrors the MCP
 * `TextResourceContents` / `BlobResourceContents` split: text resources
 * carry decoded UTF-8 string content, binary resources carry base64-
 * encoded bytes that the resource handler emits via `blob`.
 */
export type SkillFileReadResult =
  | { kind: 'text'; content: string; mimeType: string }
  | { kind: 'blob'; blob: string; mimeType: string };

/**
 * MIME-type prefixes / values we treat as decodable UTF-8 text. Anything
 * else is returned as a base64-encoded blob so binary assets (PNG, JPEG,
 * archives, native binaries) survive intact.
 */
function isTextMimeType(mimeType: string): boolean {
  if (mimeType.startsWith('text/')) return true;
  if (mimeType.startsWith('application/json')) return true;
  if (mimeType === 'application/yaml') return true;
  if (mimeType === 'application/x-sh') return true;
  if (mimeType === 'image/svg+xml') return true; // SVG is XML/text
  if (mimeType.startsWith('application/javascript')) return true;
  if (mimeType.startsWith('application/xml')) return true;
  return false;
}

function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read an arbitrary file inside a skill directory by URI-relative path.
 *
 * Resolution order:
 *   1. **In-memory resolved references / examples** — for inline
 *      (filesystem-agnostic) skills the SkillContent carries the bundled
 *      body inline; we serve from there first. This satisfies SEP-2640's
 *      "skills MUST function correctly without a local filesystem"
 *      requirement.
 *   2. **Filesystem** — the declared `resources.{references,examples,scripts,assets}`
 *      directories, and for a skill directory (loaded from a `SKILL.md`) also its
 *      other files, like `LICENSE`. A skill declared in code does not publish the
 *      folder of its module. Path-traversal is blocked via prefix check + explicit
 *      `.` / `..` segment rejection.
 *
 * A hidden file (a segment that begins with a dot, or a link that leads to one) is not found.
 *
 * Returns either a text or blob result depending on the MIME type, so
 * binary assets (images, archives) are not corrupted by UTF-8 decoding.
 */
export async function readSkillFileByPath(instance: SkillInstance, filePath: string): Promise<SkillFileReadResult> {
  // Reject empty / SKILL.md (handled by the dedicated SKILL.md route).
  // Case-insensitive: macOS / Windows filesystems treat `skill.md`,
  // `Skill.MD`, etc. as the same file, so the URI guard must too.
  if (!filePath || filePath.toLowerCase() === 'skill.md') {
    throw new ResourceNotFoundError(`skill://${instance.getSkillPath()}/${filePath}`);
  }

  // Decode each split segment AND reject embedded separators inside the
  // decoded form. Without this, a request like
  // `references%2F..%2FSKILL.md` survives the traversal/`SKILL.md` guards
  // because it stays a single segment until after validation.
  const rawSegments = filePath.split('/').filter((s) => s.length > 0);
  const segments: string[] = [];
  for (const raw of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      throw new PublicMcpError(`Invalid file path "${filePath}".`, 'INVALID_PARAMS', 400);
    }
    // Reject embedded separators / traversal tokens / SKILL.md anywhere
    // post-decode (case-insensitive on the SKILL.md check to match how
    // most filesystems treat the canonical name).
    if (decoded.includes('/') || decoded.includes('\\')) {
      throw new PublicMcpError(`Invalid file path "${filePath}".`, 'INVALID_PARAMS', 400);
    }
    if (decoded === '..' || decoded === '.') {
      throw new PublicMcpError(`Invalid file path "${filePath}".`, 'INVALID_PARAMS', 400);
    }
    if (decoded.startsWith('.')) {
      throw new ResourceNotFoundError(`skill://${instance.getSkillPath()}/${filePath}`);
    }
    if (decoded.toLowerCase() === 'skill.md') {
      // Hard block: SKILL.md is reserved for the dedicated SKILL.md route.
      // Case-insensitive to match macOS / Windows filesystem semantics.
      throw new ResourceNotFoundError(`skill://${instance.getSkillPath()}/${filePath}`);
    }
    segments.push(decoded);
  }

  // ── Resolved-entry lookup (works for inline + file-backed) ────────────
  // Try matching against `resolvedReferences` / `resolvedExamples` first.
  // This handles two cases at once:
  //   • Inline (filesystem-agnostic) bundles whose entry carries `content`.
  //   • File-backed skills where entries are organized by reference subdir
  //     (e.g. `examples/getting-started/basic-setup.md`) but the SEP-2640
  //     URI references them by leaf name (`examples/basic-setup.md`).
  if (segments[0] === 'references' || segments[0] === 'examples') {
    const tail = segments.slice(1).join('/');
    const resolved = await tryResolvedSubFile(instance, segments[0], tail);
    if (resolved !== undefined) {
      return { kind: 'text', content: resolved, mimeType: guessMimeType(filePath) };
    }
  }

  // ── Filesystem path ──────────────────────────────────────────────────
  const baseDir = instance.getBaseDir();
  if (!baseDir) {
    // No base dir AND no resolved-entry match — the skill genuinely
    // doesn't expose this file.
    throw new ResourceNotFoundError(`skill://${instance.getSkillPath()}/${filePath}`);
  }

  // A skill declared in code serves only the resource directories it declares, never its module's folder
  const publishedDir = instance.getPublishedDir();

  // Try the resource subdirectories first
  const resources = instance.getResources();
  const candidateDirs: Array<[string, string | undefined]> = [
    ['references', resources?.references],
    ['examples', resources?.examples],
    ['scripts', resources?.scripts],
    ['assets', resources?.assets],
  ];

  let candidatePath: string | undefined;
  let candidateDir: string | undefined;

  for (const [subdir, configured] of candidateDirs) {
    if (segments[0] !== subdir) continue;
    // `isAbsolute` (Node `path.isAbsolute`) covers Windows drive-letter
    // (`C:\refs`) and UNC (`\\server\share`) — `startsWith('/')` is POSIX-only.
    const dir = configured
      ? isAbsolute(configured)
        ? configured
        : pathResolve(baseDir, configured)
      : publishedDir
        ? joinPath(publishedDir, subdir)
        : undefined;
    if (!dir) break;
    candidatePath = pathResolve(dir, ...segments.slice(1));
    candidateDir = dir;
    if (!isInside(candidatePath, dir)) {
      throw new PublicMcpError(`Invalid file path "${filePath}".`, 'INVALID_PARAMS', 400);
    }
    break;
  }

  if (!candidatePath) {
    // Top-level file (e.g. LICENSE, README) — only a skill directory has them, and it must stay inside it
    if (!publishedDir) {
      throw new ResourceNotFoundError(`skill://${instance.getSkillPath()}/${filePath}`);
    }
    candidatePath = pathResolve(publishedDir, ...segments);
    if (!isInside(candidatePath, publishedDir)) {
      throw new PublicMcpError(`Invalid file path "${filePath}".`, 'INVALID_PARAMS', 400);
    }
  }

  const mimeType = guessMimeType(filePath);
  // A link must not lead out of the skill directory, or out of the declared directory of a skill declared in code
  const containingDir = publishedDir ?? candidateDir;

  // Read raw bytes first; decode as UTF-8 only for text-shaped MIME
  // types that hold it. Other files (PNG, archives, a Latin-1 text) are returned as
  // base64 so consumers can rebuild the original bytes via
  // Buffer.from(blob, 'base64').
  let buffer: Buffer | Uint8Array | undefined;
  try {
    buffer = containingDir ? await readFileInside(candidatePath, containingDir) : undefined;
  } catch (err) {
    // Only "file/dir absent" → 404. Permission errors, EISDIR, I/O
    // failures, etc. surface as 5xx via the framework error handler;
    // masking them as 404 hides genuine misconfiguration from operators.
    if (isFileMissingError(err)) {
      throw new ResourceNotFoundError(`skill://${instance.getSkillPath()}/${filePath}`);
    }
    throw err;
  }
  if (buffer === undefined) {
    throw new ResourceNotFoundError(`skill://${instance.getSkillPath()}/${filePath}`);
  }

  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (!isTextMimeType(mimeType) || !isUtf8(buf)) {
    return { kind: 'blob', blob: buf.toString('base64'), mimeType };
  }

  const content = buf.toString('utf-8');

  // Strip frontmatter from markdown sub-files so the body is what hosts
  // present to the model. Top-level SKILL.md is served raw by a different
  // resource — see `Sep2640SkillMdResource`.
  const isMarkdown = filePath.endsWith('.md') || filePath.endsWith('.markdown');
  const body = isMarkdown ? parseSkillMdFrontmatter(content).body : content;

  return { kind: 'text', content: body, mimeType };
}

/**
 * Look up a sub-file in the skill's resolved entries.
 *
 * Resolution order for each candidate entry (matched by `filename` ===
 * `tail`, or `name` === `tail`/`tailNoExt`):
 *   1. Inline `entry.content` — bundles (e.g. `skill({...})` /
 *      `registerSkillContent`) carry the body directly.
 *   2. Absolute `entry.path` — catalog-style entries that point at a
 *      file on disk.
 *   3. Filename relative to the skill's configured `resources.<kind>`
 *      directory (or `<baseDir>/<kind>` when not configured) — covers
 *      file-backed skills whose entries are organized by reference
 *      subdirectory (e.g. `examples/getting-started/basic-setup.md`)
 *      but addressed by leaf name in the SEP-2640 URI.
 *
 * Returns the markdown body (frontmatter stripped) so consumers see
 * exactly what hosts present to the model.
 */
async function tryResolvedSubFile(
  instance: SkillInstance,
  kind: 'references' | 'examples',
  tail: string,
): Promise<string | undefined> {
  if (!tail) return undefined;
  let content;
  try {
    content = await instance.load();
  } catch (err) {
    // Inline-only skills (no base directory) MUST surface a load failure
    // — there's no filesystem fallback path to recover into, so a 404
    //   would mask the real error. File-backed skills can fall through
    //   to the FS branch in `readSkillFileByPath`, where ENOENT becomes
    //   a true `ResourceNotFoundError`.
    if (!instance.getBaseDir()) {
      throw err;
    }
    return undefined;
  }

  const entries = kind === 'references' ? (content.resolvedReferences ?? []) : (content.resolvedExamples ?? []);
  const tailNoExt = tail.replace(/\.(md|markdown)$/i, '');

  for (const entry of entries) {
    const filename = (entry as { filename?: string }).filename;
    if (filename !== undefined && isHiddenBelow('', filename)) continue;
    const name = (entry as { name?: string }).name;
    const matches =
      (filename !== undefined && (filename === tail || filename === tailNoExt)) ||
      (name !== undefined && (name === tail || name === tailNoExt));
    if (!matches) continue;

    const inline = (entry as { content?: string }).content;
    // Distinguish "no inline payload" (undefined) from "explicitly empty
    // inline body" (`''`). An empty body is legitimate (e.g. a stub
    // example) and should not fall through to disk lookup.
    if (inline !== undefined) {
      return parseSkillMdFrontmatter(inline).body;
    }

    const absolutePath = (entry as { path?: string }).path;
    const entryFile = resolveEntryPath(instance, kind, absolutePath, filename);
    if (!entryFile) continue;

    try {
      const buf = entryFile.root
        ? await readFileInside(entryFile.filePath, entryFile.root)
        : await readFileBuffer(entryFile.filePath);
      if (buf === undefined) continue;
      const text = (Buffer.isBuffer(buf) ? buf : Buffer.from(buf)).toString('utf-8');
      return parseSkillMdFrontmatter(text).body;
    } catch (err) {
      if (isFileMissingError(err)) {
        // Entry advertised but file missing — fall through to other
        // entries and ultimately the strict filesystem path so the
        // caller sees the standard `ResourceNotFoundError`.
        continue;
      }
      // Permission / I/O / EISDIR — surface to the caller. Silently
      // skipping would hide misconfigured catalog entries from operators.
      throw err;
    }
  }
  return undefined;
}

/**
 * Build the absolute disk path for a resolved-entry filename, mirroring
 * the directory resolution in `readSkillFileByPath`, with the directory a
 * link in it must not lead out of (none for a path the skill's content names).
 *
 * Skills registered via `@Skill` (kind `CLASS_TOKEN`) often have no
 * `baseDir`, but their `resources.<kind>` is supplied as an absolute
 * path — that case is handled here so file-backed entries still resolve.
 */
function resolveEntryPath(
  instance: SkillInstance,
  kind: 'references' | 'examples',
  absolutePath: string | undefined,
  filename: string | undefined,
): { filePath: string; root?: string } | undefined {
  // Use `isAbsolute` (Node `path.isAbsolute`) so Windows drive-letter
  // (`C:\foo`) and UNC paths (`\\server\share`) are recognised as absolute
  // — `startsWith('/')` is POSIX-only.
  if (absolutePath && isAbsolute(absolutePath)) return { filePath: absolutePath };
  if (!filename) return undefined;
  const baseDir = instance.getBaseDir();
  const configured = instance.getResources()?.[kind];
  let dir: string | undefined;
  if (configured && isAbsolute(configured)) {
    dir = configured;
  } else if (baseDir) {
    dir = configured ? pathResolve(baseDir, configured) : joinPath(baseDir, kind);
  }
  if (!dir) return undefined;
  // Containment guard: a malicious or buggy resolved-entry `filename`
  // (e.g. `../../etc/passwd`) must NOT escape the configured resource
  // directory. The URI-segment guards in `readSkillFileByPath` only
  // protect URI-supplied paths; `filename` is metadata, so it needs the
  // same `isInside` check here.
  const resolved = pathResolve(dir, filename);
  if (!isInside(resolved, dir)) return undefined;
  return { filePath: resolved, root: instance.getPublishedDir() ?? dir };
}

/**
 * Read `filePath` when its real location, links followed, is inside the real location of `root` and not hidden there;
 * undefined when a link leads outside it or to a hidden file.
 */
async function readFileInside(filePath: string, root: string): Promise<Buffer | undefined> {
  const [realFile, realRoot] = await Promise.all([realpath(filePath), realpath(root)]);
  return isInside(realFile, realRoot) && !isHiddenTarget(realRoot, realFile) ? readFileBuffer(realFile) : undefined;
}

/**
 * Classify a file-read failure as a "missing file/dir" error vs. anything
 * else. Only ENOENT (and the related ENOTDIR for path-component-not-dir)
 * should map to `ResourceNotFoundError`; permission errors, EISDIR, and
 * generic I/O failures must surface to the caller so misconfiguration is
 * visible to operators rather than silently appearing as a 404.
 */
function isFileMissingError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Best-effort MIME type guess for sub-resource files. Limited to the file
 * types that commonly live inside a skill bundle; everything else falls
 * back to `application/octet-stream`.
 */
function guessMimeType(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'application/yaml';
  if (lower.endsWith('.txt')) return 'text/plain';
  if (lower.endsWith('.py')) return 'text/x-python';
  if (lower.endsWith('.js')) return 'text/javascript';
  if (lower.endsWith('.ts')) return 'text/x-typescript';
  if (lower.endsWith('.sh')) return 'application/x-sh';
  if (lower.endsWith('.html')) return 'text/html';
  if (lower.endsWith('.css')) return 'text/css';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

/**
 * Path-traversal guard: returns true iff `child` is inside `parent`.
 *
 * Normalises both sides to POSIX separators before the prefix check so
 * the guard works on Windows where `pathResolve()` returns
 * `C:\skill\assets\logo.png` and a hard-coded `/` separator would
 * mis-classify legitimate child paths as escapes.
 */
function isInside(child: string, parent: string): boolean {
  const normChild = child.replace(/\\/g, '/');
  const normParent = parent.replace(/\\/g, '/');
  const parentPrefix = normParent.endsWith('/') ? normParent : `${normParent}/`;
  return normChild === normParent || normChild.startsWith(parentPrefix);
}
