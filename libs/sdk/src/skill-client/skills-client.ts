/**
 * The client side of the MCP Skills extension (SEP-2640): lists, gets and reads a server's skills, and checks every
 * file read against the skill's entry, as the official SDK's `SkillsClient` does. `DirectClient` and
 * `@frontmcp/testing` serve it over their own connection.
 */

import { base64Decode, isEdgeRuntime, sha256Hex } from '@frontmcp/utils';

import { SEP_2640_EXTENSION_ID } from '../skill/sep-2640/sep-2640.constants';
import { SKILL_LIMITS } from '../skill/sep-2640/sep-2640.serving';
import type { SkillFileEntry, SkillsExtensionEntry } from '../skill/sep-2640/sep-2640.skill-entry';

/** How the skills client reaches a server. */
export interface SkillsClientTransport {
  /**
   * Send one request; resolve with its result, or reject with the server's error. A transport that receives over a
   * network reads no more than `maxResponseBytes` of the answer, or its own limit when that is not given.
   */
  request(method: string, params: Record<string, unknown>, options?: { maxResponseBytes?: number }): Promise<unknown>;
  /** The capabilities the server declared. With them, no method the server does not offer is called. */
  capabilities?(): SkillsServerCapabilities | undefined | Promise<SkillsServerCapabilities | undefined>;
}

/** What the skills client reads of a server's capabilities. */
export interface SkillsServerCapabilities {
  extensions?: Record<string, unknown>;
}

export interface SkillsClientOptions {
  /** Return the invalid entries of a listing in `invalid`, rather than refuse the listing. */
  skipInvalid?: boolean;
  /** The largest skill whose files are read. By default what every host of the extension must accept. */
  limits?: { files?: number; bytes?: number };
  /**
   * The most bytes received for one file. By default a file may take 6 times its size, which JSON needs at most, and
   * on an edge runtime no more than 24 MiB.
   */
  maxResponseBytes?: number;
}

/** An entry of a listing the client refused, at its position among all of them. */
export interface InvalidSkillEntry {
  index: number;
  uri?: string;
  reason: string;
}

/** Why a skill entry or file failed its check. */
export type SkillVerificationReason = 'entry' | 'limits' | 'unlisted' | 'contents' | 'size' | 'digest' | 'frontmatter';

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
  /** The entries left out, with `skipInvalid`. */
  invalid?: InvalidSkillEntry[];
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
/** The most bytes JSON takes for one byte of text, and what an answer holds besides the file. */
const JSON_BYTES_PER_BYTE = 6;
const ANSWER_OVERHEAD = 64 * 1024;
/** An isolate has 128 MB for everything it does. */
const EDGE_MAX_RESPONSE_BYTES = 24 * 1024 * 1024;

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

/**
 * A URI that names the same file as another one has the same key, however either percent-encodes its path. A query or
 * fragment stays as it is, so `a?b` is another file than `a%3Fb`.
 */
function fileKeyOf(uri: string): string | undefined {
  const canonical = canonicalUri(uri);
  if (canonical === undefined) return undefined;
  const pathEnd = canonical.search(/[?#]/);
  const path = pathEnd === -1 ? canonical : canonical.slice(0, pathEnd);
  try {
    const segments = path.split('/').map((segment) => encodeURIComponent(decodeURIComponent(segment)));
    return segments.join('/') + canonical.slice(path.length);
  } catch {
    return canonical;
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
  const seen = new Set<string | undefined>();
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
    const key = fileKeyOf(canonical);
    if (seen.has(key)) problems.push(`resource "${resource.uri}" is listed more than once`);
    seen.add(key);
    if (!isInsideSkill(root, canonical)) {
      problems.push(`resource "${resource.uri}" is outside the skill directory ${root}`);
    }
  }
  if (!seen.has(fileKeyOf(uri))) problems.push(`resources must include ${uri}`);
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

/** The bytes of a file's contents, which the server sends as text or as base64. */
function bytesOf(content: { text?: unknown; blob?: unknown }): Uint8Array | undefined {
  const { text, blob } = content;
  if (typeof text === 'string') return blob === undefined ? new TextEncoder().encode(text) : undefined;
  const isBase64 = typeof blob === 'string' && blob.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(blob);
  return isBase64 ? base64Decode(blob) : undefined;
}

/** Lists, gets and reads a server's skills over `transport`, checking each entry and file. */
export class SkillsExtensionClient {
  constructor(
    private readonly transport: SkillsClientTransport,
    private readonly options: SkillsClientOptions = {},
  ) {}

  /**
   * The server's skills: one page when given a cursor, else every page; none for a server without the extension.
   * Throws a `SkillVerificationError` naming every invalid entry and every copy of a skill listed twice, or returns
   * them in `invalid` with `skipInvalid`.
   */
  async list(params: { cursor?: string } = {}): Promise<SkillsPage> {
    if ((await this.offered('list')) === false) return { skills: [] };
    const fetchPage = async (cursor: string | undefined) =>
      (await this.transport.request('skills/list', cursor === undefined ? {} : { cursor })) as SkillsPage;
    const pages =
      params.cursor === undefined ? await allPages('skills/list', fetchPage) : [await fetchPage(params.cursor)];
    const listed: unknown[] = pages.flatMap((page) => page.skills ?? []);
    const uriOf = (skill: unknown) => (isRecord(skill) && typeof skill['uri'] === 'string' ? skill['uri'] : undefined);
    const copies = new Map<string | undefined, number>();
    for (const skill of listed) {
      const key = fileKeyOf(uriOf(skill) ?? '');
      copies.set(key, (copies.get(key) ?? 0) + 1);
    }
    const skills: SkillsExtensionEntry[] = [];
    const invalid: InvalidSkillEntry[] = [];
    for (const [index, skill] of listed.entries()) {
      const uri = uriOf(skill);
      const problems = skillEntryProblems(skill);
      if (problems.length === 0 && copies.get(fileKeyOf(uri ?? '')) !== 1) problems.push('it is listed more than once');
      if (problems.length === 0) skills.push(skill as SkillsExtensionEntry);
      else invalid.push({ index, ...(uri !== undefined && { uri }), reason: problems.join('; ') });
    }
    if (invalid.length > 0 && !this.options.skipInvalid) {
      const lines = invalid.map(({ index, uri = '', reason }) => `#${index} ${uri}: ${reason}`);
      const message = `skills/list returned invalid entries:\n${lines.join('\n')}`;
      throw new SkillVerificationError('entry', '', message, lines);
    }
    const [first] = pages;
    return {
      skills,
      ...(this.options.skipInvalid && { invalid }),
      ...(params.cursor !== undefined && first.nextCursor !== undefined && { nextCursor: first.nextCursor }),
      ...(first.ttlMs !== undefined && { ttlMs: first.ttlMs }),
      ...(first.cacheScope !== undefined && { cacheScope: first.cacheScope }),
    };
  }

  /** One skill by its `SKILL.md` URI, listed or not. Throws if the server returns an invalid entry or another skill. */
  async get(uri: string): Promise<SkillsExtensionEntry> {
    await this.assertOffered('list');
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
    if (fileKeyOf(skill.uri) !== fileKeyOf(uri)) {
      throw new SkillVerificationError('entry', uri, `skills/get for ${uri} returned ${skill.uri}`);
    }
    return skill;
  }

  /**
   * Read one file of `skill` and check it: `ref` is a path relative to the skill's directory or an absolute URI, the
   * skill's own `SKILL.md` by default. The entry must be valid and within the limits, the file must be inside the skill
   * and listed in the entry, its size and digest must match, and the frontmatter of the skill's `SKILL.md` must equal
   * the entry's. A `"dynamic"` skill skips the listing, size and digest checks, not the others.
   */
  async read(skill: SkillsExtensionEntry, ref = 'SKILL.md'): Promise<SkillFile> {
    const problems = skillEntryProblems(skill);
    if (problems.length > 0) {
      const uri = String(skill?.uri);
      throw new SkillVerificationError(
        'entry',
        uri,
        `the entry of ${uri} is invalid, so none of its files is read: ${problems.join('; ')}`,
        problems,
      );
    }
    // The file is compared with the entry that was checked, whatever the caller does to its own meanwhile
    const entry = {
      ...skill,
      resources: skill.resources === 'dynamic' ? skill.resources : skill.resources.map((file) => ({ ...file })),
    };
    const { files = SKILL_LIMITS.files, bytes: maxBytes = SKILL_LIMITS.bytes } = this.options.limits ?? {};
    const resources = entry.resources === 'dynamic' ? [] : entry.resources;
    const totalBytes = resources.reduce((total, file) => total + file.size, 0);
    if (resources.length > files || totalBytes > maxBytes) {
      throw new SkillVerificationError(
        'limits',
        entry.uri,
        `${entry.uri} has ${resources.length} files and ${totalBytes} bytes; at most ${files} files and ${maxBytes} bytes are read`,
      );
    }
    const root = skillRootOf(entry.uri) as string;
    const resolved = new URL(ref, `${root}/`);
    resolved.hash = '';
    if (!isInsideSkill(root, resolved.href)) {
      throw new SkillVerificationError('unlisted', resolved.href, `${resolved.href} is outside the skill ${entry.uri}`);
    }
    const key = fileKeyOf(resolved.href);
    const listed = resources.find((file) => fileKeyOf(file.uri) === key);
    if (entry.resources !== 'dynamic' && !listed) {
      throw new SkillVerificationError(
        'unlisted',
        resolved.href,
        `${resolved.href} is not a file of the skill ${entry.uri}`,
      );
    }
    await this.assertOffered('list');
    const uri = listed?.uri ?? resolved.href;
    const maxResponseBytes = this.maxResponseBytesFor(listed?.size ?? maxBytes);
    const result = (await this.transport.request('resources/read', { uri }, { maxResponseBytes })) as {
      contents?: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }>;
    };
    const contents = (result.contents ?? []).filter((item) => fileKeyOf(item.uri) === key);
    const [content] = contents;
    if (!content) throw new SkillVerificationError('unlisted', uri, `resources/read returned no contents for ${uri}`);
    const bytes = contents.length === 1 ? bytesOf(content) : undefined;
    if (!bytes) {
      throw new SkillVerificationError('contents', uri, `resources/read returned no single text or base64 for ${uri}`);
    }
    const expectedSize = listed?.size ?? Math.min(bytes.byteLength, maxBytes);
    if (bytes.byteLength !== expectedSize) {
      throw new SkillVerificationError(
        'size',
        uri,
        `${uri} is ${bytes.byteLength} bytes; ${listed ? 'the skill entry lists' : 'at most this many are read:'} ${expectedSize}`,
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
    if (key !== fileKeyOf(entry.uri)) return file;
    const markdown = content.text ?? new TextDecoder().decode(bytes);
    // The parser comes with the first SKILL.md read, so a client that reads none never loads it
    const { frontmatterSizeProblem, parseSkillMdFrontmatter } = await import('../skill/skill-md-parser.js');
    const { frontmatter, body } = parseSkillMdFrontmatter(markdown);
    const sizeProblem = frontmatterSizeProblem(entry.frontmatter) ?? frontmatterSizeProblem(frontmatter);
    const differences = sizeProblem ? [shortened(sizeProblem)] : frontmatterDifferences(entry.frontmatter, frontmatter);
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
    await this.assertOffered('directoryRead');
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

  /** Whether the server declares the extension, and in it the reading of directories; undefined when not known. */
  private async offered(feature: 'list' | 'directoryRead'): Promise<boolean | undefined> {
    const capabilities = await this.transport.capabilities?.();
    if (!capabilities) return undefined;
    const extension = capabilities.extensions?.[SEP_2640_EXTENSION_ID];
    return isRecord(extension) && (feature === 'list' || extension['directoryRead'] === true);
  }

  private async assertOffered(feature: 'list' | 'directoryRead'): Promise<void> {
    if ((await this.offered(feature)) !== false) return;
    const setting = feature === 'list' ? SEP_2640_EXTENSION_ID : `${SEP_2640_EXTENSION_ID} with directoryRead`;
    throw new Error(`The server does not declare the extension ${setting}`);
  }

  private maxResponseBytesFor(size: number): number {
    const { maxResponseBytes = isEdgeRuntime() ? EDGE_MAX_RESPONSE_BYTES : Infinity } = this.options;
    return Math.min(size * JSON_BYTES_PER_BYTE + ANSWER_OVERHEAD, maxResponseBytes);
  }
}
