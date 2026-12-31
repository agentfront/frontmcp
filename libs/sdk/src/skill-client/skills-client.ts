/**
 * The client side of the MCP Skills extension (SEP-2640): lists, gets and reads a server's skills, and checks every
 * file read against the skill's entry, as the official SDK's `SkillsClient` does. `DirectClient` and
 * `@frontmcp/testing` serve it over their own connection.
 */

import { base64Decode, sha256Hex } from '@frontmcp/utils';

import type { SkillFileEntry, SkillsExtensionEntry } from '../skill/sep-2640/sep-2640.skill-entry';

/** How the skills client reaches a server. */
export interface SkillsClientTransport {
  /** Send one request; resolve with its result, or reject with the server's error. */
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
}

/** Why a skill entry or file failed its check. */
export type SkillVerificationReason = 'entry' | 'unlisted' | 'size' | 'digest' | 'frontmatter';

/** A skill entry or file that failed its check: the host must not load it. */
export class SkillVerificationError extends Error {
  constructor(
    readonly reason: SkillVerificationReason,
    readonly uri: string,
    message: string,
    readonly problems: readonly string[] = [],
  ) {
    super(message);
    this.name = 'SkillVerificationError';
  }
}

/** A skill file as read and checked. */
export interface SkillFile {
  uri: string;
  mimeType?: string;
  /** Exactly the bytes the entry's digest covers. */
  bytes: Uint8Array;
  /** When the server sent text. */
  text?: string;
  /** Size and digest were checked: `false` only for a `"dynamic"` skill. */
  verified: boolean;
  /** The skill's own `SKILL.md` only: its frontmatter, equal to the entry's. */
  frontmatter?: Record<string, unknown>;
  /** The skill's own `SKILL.md` only: the markdown after the frontmatter. */
  body?: string;
}

/** A page of `skills/list`, or every page walked into one. */
export interface SkillsPage {
  skills: SkillsExtensionEntry[];
  nextCursor?: string;
  ttlMs?: number;
  cacheScope?: 'public' | 'private';
}

/** A child of a directory resource. */
export interface SkillDirectoryResource {
  uri: string;
  name: string;
  mimeType?: string;
  size?: number;
}

const SKILL_MD_SUFFIX = '/SKILL.md';
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DIGEST_PATTERN = /^sha256:[\da-f]{64}$/;
/** The most pages a listing is walked for, so a server whose cursor never ends cannot hold the client. */
const MAX_PAGES = 1000;

/**
 * Every page of `method`, walked from the first: a cursor the server repeats, or a listing longer than
 * {@link MAX_PAGES} pages, is refused rather than returned as a complete result.
 */
async function allPages<Page extends { nextCursor?: string }>(
  method: string,
  fetchPage: (cursor: string | undefined) => Promise<Page>,
): Promise<Page[]> {
  const pages: Page[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    if (pages.length === MAX_PAGES) throw new Error(`${method} returned more than ${MAX_PAGES} pages`);
    const page = await fetchPage(cursor);
    pages.push(page);
    cursor = page.nextCursor;
    if (cursor !== undefined && seen.has(cursor)) throw new Error(`${method} returned the cursor "${cursor}" twice`);
    if (cursor !== undefined) seen.add(cursor);
  } while (cursor !== undefined);
  return pages;
}

function canonicalUri(uri: string): string | undefined {
  try {
    return new URL(uri).href;
  } catch {
    return undefined;
  }
}

/** The skill's directory URI, or undefined when `uri` is not a `SKILL.md` inside a named directory. */
function skillRootOf(uri: string): string | undefined {
  const canonical = canonicalUri(uri);
  if (!canonical?.endsWith(SKILL_MD_SUFFIX)) return undefined;
  const root = canonical.slice(0, -SKILL_MD_SUFFIX.length);
  return root.endsWith('/') || root.endsWith(':') ? undefined : root;
}

/** Whether a canonical URI names a file below `root`, also once each segment is decoded. */
function isInsideSkill(root: string, uri: string): boolean {
  if (!uri.startsWith(`${root}/`)) return false;
  return uri
    .slice(root.length + 1)
    .split('/')
    .every((segment) => {
      try {
        const name = decodeURIComponent(segment);
        return name !== '' && name !== '.' && name !== '..' && !/[/\\\0]/.test(name);
      } catch {
        return false;
      }
    });
}

function lastSegmentOf(root: string): string {
  const segment = root.slice(root.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isFileEntry(value: unknown): value is SkillFileEntry {
  if (!isRecord(value)) return false;
  const { uri, digest, size } = value;
  return (
    typeof uri === 'string' &&
    typeof digest === 'string' &&
    DIGEST_PATTERN.test(digest) &&
    Number.isSafeInteger(size) &&
    (size as number) >= 0
  );
}

/**
 * The rules a SEP-2640 entry breaks, as the official SDK checks them: its shape, the Agent Skills name, description,
 * `compatibility` and `metadata` rules, and a manifest that lists its `SKILL.md` and only files inside the skill,
 * each once. None for a valid entry.
 */
export function skillEntryProblems(value: unknown): string[] {
  if (!isRecord(value) || typeof value['uri'] !== 'string') return ['the entry has no uri'];
  const { uri, frontmatter, resources } = value;
  const root = skillRootOf(uri);
  if (root === undefined) return [`uri "${uri}" must end in /SKILL.md inside a named directory`];
  if (
    !isRecord(frontmatter) ||
    typeof frontmatter['name'] !== 'string' ||
    typeof frontmatter['description'] !== 'string'
  ) {
    return ['frontmatter must have a string name and description'];
  }
  const problems: string[] = [];
  const { name, description, compatibility, metadata } = frontmatter as Record<string, unknown> & { name: string };
  if (name.length > 64 || !SKILL_NAME_PATTERN.test(name)) {
    problems.push(`frontmatter name "${name}" must be 1-64 lowercase letters, digits and single hyphens`);
  } else if (lastSegmentOf(root) !== name) {
    problems.push(`frontmatter name "${name}" must match the last path segment "${lastSegmentOf(root)}"`);
  }
  if (description === '' || [...(description as string)].length > 1024) {
    problems.push('frontmatter description must be 1-1024 characters');
  }
  if (
    compatibility !== undefined &&
    (typeof compatibility !== 'string' || compatibility === '' || [...compatibility].length > 500)
  ) {
    problems.push('frontmatter compatibility must be a string of 1-500 characters');
  }
  if (
    metadata !== undefined &&
    !(isRecord(metadata) && Object.values(metadata).every((item) => typeof item === 'string'))
  ) {
    problems.push('frontmatter metadata must map strings to strings');
  }
  if (resources === 'dynamic') return problems;
  if (!Array.isArray(resources)) return [...problems, 'resources must be a list of files or "dynamic"'];
  const seen = new Set<string>();
  for (const resource of resources) {
    if (!isFileEntry(resource)) {
      problems.push(`resource ${JSON.stringify(resource)} must have a uri, a sha256: digest and a size`);
      continue;
    }
    const canonical = canonicalUri(resource.uri);
    if (canonical === undefined || /[#?]/.test(canonical)) {
      problems.push(`resource "${resource.uri}" must be a URI without a query or fragment`);
      continue;
    }
    if (seen.has(canonical)) problems.push(`resource "${resource.uri}" is listed more than once`);
    seen.add(canonical);
    if (!isInsideSkill(root, canonical)) {
      problems.push(`resource "${resource.uri}" is outside the skill directory ${root}`);
    }
  }
  if (!seen.has(canonicalUri(uri) as string)) problems.push(`resources must include ${uri}`);
  return problems;
}

/** The most differences a `SkillVerificationError` names, and the most characters it quotes of a path or a value. */
const MAX_DIFFERENCES = 20;
const MAX_QUOTED_LENGTH = 200;

function shortened(text: string): string {
  return text.length > MAX_QUOTED_LENGTH ? `${text.slice(0, MAX_QUOTED_LENGTH)}…` : text;
}

const quoted = (value: unknown): string => shortened(String(JSON.stringify(value)));

/** Field-level differences between two frontmatters: every key both ways, arrays in order, no coercion. */
function* differencesBetween(entry: unknown, parsed: unknown, path = ''): Generator<string> {
  const label = path || '(frontmatter)';
  if (Array.isArray(entry) && Array.isArray(parsed)) {
    if (entry.length !== parsed.length) {
      yield `${label}: the entry has ${entry.length} items, SKILL.md has ${parsed.length}`;
      return;
    }
    for (const [index, item] of entry.entries()) {
      yield* differencesBetween(item, parsed[index], shortened(`${path}[${index}]`));
    }
  } else if (isRecord(entry) && isRecord(parsed)) {
    const keys = [...new Set([...Object.keys(entry), ...Object.keys(parsed)])].sort();
    for (const key of keys) {
      yield* differencesBetween(entry[key], parsed[key], shortened(path ? `${path}.${key}` : key));
    }
  } else if (entry !== parsed) {
    yield `${label}: the entry has ${quoted(entry)}, SKILL.md has ${quoted(parsed)}`;
  }
}

/** The first {@link MAX_DIFFERENCES} differences between two frontmatters, and a note when there are more. */
function frontmatterDifferences(entry: unknown, parsed: unknown): string[] {
  const differences: string[] = [];
  for (const difference of differencesBetween(entry, parsed)) {
    if (differences.length === MAX_DIFFERENCES) return [...differences, 'further differences are not listed'];
    differences.push(difference);
  }
  return differences;
}

/** Lists, gets and reads a server's skills over `transport`, checking each entry and file. */
export class SkillsExtensionClient {
  constructor(private readonly transport: SkillsClientTransport) {}

  /**
   * The server's skills: one page when given a cursor, else every page. Throws a `SkillVerificationError` naming
   * every invalid entry.
   */
  async list(params: { cursor?: string } = {}): Promise<SkillsPage> {
    const fetchPage = async (cursor: string | undefined) =>
      (await this.transport.request('skills/list', cursor === undefined ? {} : { cursor })) as SkillsPage;
    const pages =
      params.cursor === undefined ? await allPages('skills/list', fetchPage) : [await fetchPage(params.cursor)];
    const skills = pages.flatMap((page) => page.skills ?? []);
    const invalid = skills.flatMap((skill: unknown, index) => {
      const problems = skillEntryProblems(skill);
      const uri = isRecord(skill) && typeof skill['uri'] === 'string' ? skill['uri'] : '';
      return problems.length > 0 ? [`#${index} ${uri}: ${problems.join('; ')}`] : [];
    });
    if (invalid.length > 0) {
      throw new SkillVerificationError(
        'entry',
        '',
        `skills/list returned invalid entries:\n${invalid.join('\n')}`,
        invalid,
      );
    }
    const [first] = pages;
    return {
      skills,
      ...(params.cursor !== undefined && first.nextCursor !== undefined && { nextCursor: first.nextCursor }),
      ...(first.ttlMs !== undefined && { ttlMs: first.ttlMs }),
      ...(first.cacheScope !== undefined && { cacheScope: first.cacheScope }),
    };
  }

  /** One skill by its `SKILL.md` URI, listed or not. Throws if the server returns an invalid entry or another skill. */
  async get(uri: string): Promise<SkillsExtensionEntry> {
    const { skill } = (await this.transport.request('skills/get', { uri })) as { skill: SkillsExtensionEntry };
    const problems = skillEntryProblems(skill);
    if (problems.length > 0) {
      throw new SkillVerificationError(
        'entry',
        uri,
        `skills/get returned an invalid entry for ${uri}: ${problems.join('; ')}`,
        problems,
      );
    }
    if (canonicalUri(skill.uri) !== canonicalUri(uri)) {
      throw new SkillVerificationError('entry', uri, `skills/get for ${uri} returned ${skill.uri}`);
    }
    return skill;
  }

  /**
   * Read one file of `skill` and check it: `ref` is a path relative to the skill's directory or an absolute URI, the
   * skill's own `SKILL.md` by default. The entry must be valid, the file must be inside the skill and listed in the
   * entry, its size and digest must match, and the frontmatter of the skill's `SKILL.md` must equal the entry's. A
   * `"dynamic"` skill skips the listing, size and digest checks, not the others.
   */
  async read(skill: SkillsExtensionEntry, ref = 'SKILL.md'): Promise<SkillFile> {
    const problems = skillEntryProblems(skill);
    if (problems.length > 0) {
      throw new SkillVerificationError(
        'entry',
        skill.uri,
        `the entry of ${skill.uri} is invalid, so none of its files is read: ${problems.join('; ')}`,
        problems,
      );
    }
    const root = skillRootOf(skill.uri) as string;
    const resolved = new URL(ref, `${root}/`);
    resolved.hash = '';
    if (!isInsideSkill(root, resolved.href)) {
      throw new SkillVerificationError('unlisted', resolved.href, `${resolved.href} is outside the skill ${skill.uri}`);
    }
    const listed =
      skill.resources === 'dynamic'
        ? undefined
        : skill.resources.find((file) => canonicalUri(file.uri) === resolved.href);
    if (skill.resources !== 'dynamic' && !listed) {
      throw new SkillVerificationError(
        'unlisted',
        resolved.href,
        `${resolved.href} is not a file of the skill ${skill.uri}`,
      );
    }
    const uri = listed?.uri ?? resolved.href;
    const result = (await this.transport.request('resources/read', { uri })) as {
      contents?: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }>;
    };
    const content = result.contents?.find((item) => canonicalUri(item.uri) === resolved.href);
    if (!content) throw new SkillVerificationError('unlisted', uri, `resources/read returned no contents for ${uri}`);
    const bytes =
      content.text !== undefined ? new TextEncoder().encode(content.text) : base64Decode(content.blob ?? '');
    if (listed && bytes.byteLength !== listed.size) {
      throw new SkillVerificationError(
        'size',
        uri,
        `${uri} is ${bytes.byteLength} bytes; the skill entry lists ${listed.size}`,
      );
    }
    const digest = `sha256:${sha256Hex(bytes)}`;
    if (listed && digest !== listed.digest) {
      throw new SkillVerificationError(
        'digest',
        uri,
        `${uri} has digest ${digest}; the skill entry lists ${listed.digest}`,
      );
    }
    const file: SkillFile = {
      uri,
      ...(content.mimeType !== undefined && { mimeType: content.mimeType }),
      bytes,
      ...(content.text !== undefined && { text: content.text }),
      verified: listed !== undefined,
    };
    if (resolved.href !== canonicalUri(skill.uri)) return file;
    const markdown = content.text ?? new TextDecoder().decode(bytes);
    // The parser comes with the first SKILL.md read, so a client that reads none never loads it
    const { frontmatterSizeProblem, parseSkillMdFrontmatter } = await import('../skill/skill-md-parser.js');
    const { frontmatter, body } = parseSkillMdFrontmatter(markdown);
    const sizeProblem = frontmatterSizeProblem(skill.frontmatter) ?? frontmatterSizeProblem(frontmatter);
    const differences = sizeProblem ? [shortened(sizeProblem)] : frontmatterDifferences(skill.frontmatter, frontmatter);
    if (differences.length > 0) {
      throw new SkillVerificationError(
        'frontmatter',
        uri,
        `the frontmatter of ${uri} differs from the skill entry: ${differences.join('; ')}`,
        differences,
      );
    }
    return { ...file, text: markdown, frontmatter, body };
  }

  /** The direct children of a skill directory, every page walked. */
  async readDirectory(uri: string): Promise<SkillDirectoryResource[]> {
    const pages = await allPages(
      'resources/directory/read',
      async (cursor) =>
        (await this.transport.request('resources/directory/read', {
          uri,
          ...(cursor !== undefined && { cursor }),
        })) as { resources?: SkillDirectoryResource[]; nextCursor?: string },
    );
    return pages.flatMap((page) => page.resources ?? []);
  }
}
