import { base64urlDecode, base64urlEncode } from '@frontmcp/utils';

import { type ScopeEntry } from '../../common';
import { type SkillMetadata } from '../../common/metadata';
import { PublicMcpError } from '../../errors';
import { servesSkillResources } from '../../skill/sep-2640/sep-2640.serving';
import type { SkillsExtensionEntry } from '../../skill/sep-2640/sep-2640.skill-entry';
import { assertSkillCatalogLoaded } from '../../skill/skill-catalog-source';
import { createSkillEntryResolver, type SkillEntryResolver } from '../../skill/skill-entry.resolver';
import { filterDiscoverableSkillResults } from '../../skill/skill-filter.helper';
import { type SkillListOptions } from '../../skill/skill-storage.interface';
import { type SkillRegistryInterface } from '../../skill/skill.registry';
import { toSdkMcpError } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';
import {
  SkillsListRequestSchema,
  SkillsListResultSchema,
  type SkillsListRequest,
  type SkillsListResult,
} from './skills-mcp.types';

/** Page size used when a request names no `limit` (the skill providers' default). */
const DEFAULT_PAGE_SIZE = 50;

/** Size of the first registry read: the largest page a `skills/list` request may ask for. */
const REGISTRY_PAGE_SIZE = 100;

/**
 * Every skill the registry lists for these options, so the caller's page can be cut after the
 * skills the caller can't discover are removed.
 *
 * The first read reports the total; the next asks for all the rest at once, so a provider that
 * sorts its whole catalog per call does so twice, not once per 100 skills. A provider that caps
 * its page size returns less, and the loop reads on from where it stopped.
 */
async function listAllMatching(
  registry: SkillRegistryInterface,
  options: Omit<SkillListOptions, 'offset' | 'limit'>,
): Promise<SkillMetadata[]> {
  const skills: SkillMetadata[] = [];
  let limit = REGISTRY_PAGE_SIZE;
  for (;;) {
    const page = await registry.listSkills({ ...options, offset: skills.length, limit });
    skills.push(...page.skills);
    if (!page.hasMore || page.skills.length === 0 || skills.length >= page.total) return skills;
    limit = Math.max(REGISTRY_PAGE_SIZE, page.total - skills.length);
  }
}

const CURSOR_PREFIX = 'offset:';

/** An opaque `nextCursor` naming where the next page starts. */
function encodeCursor(offset: number): string {
  return base64urlEncode(new TextEncoder().encode(`${CURSOR_PREFIX}${offset}`));
}

/** Where the page a cursor names starts; an invalid cursor answers invalid params (-32602). */
function decodeCursor(cursor: string): number {
  let decoded = '';
  try {
    decoded = new TextDecoder().decode(base64urlDecode(cursor));
  } catch {
    // reported below
  }
  const offset = decoded.startsWith(CURSOR_PREFIX) ? Number(decoded.slice(CURSOR_PREFIX.length)) : NaN;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new PublicMcpError('Invalid cursor', 'INVALID_PARAMS', 400);
  }
  return offset;
}

/** The fields every `skills/list` and `skills/get` entry has carried since before SEP-2640. */
export function skillSummaryOf(registry: SkillRegistryInterface, metadata: SkillMetadata) {
  const id = metadata.id ?? metadata.name;
  const bundleVersion = registry.bundleVersionOf?.(id);
  return {
    id,
    name: metadata.name,
    description: metadata.description ?? '',
    tags: metadata.tags,
    priority: metadata.priority,
    ...(bundleVersion !== undefined && { bundleVersion }),
  };
}

/**
 * The SEP-2640 fields of a listed skill, built for this caller, or undefined when no `skill://` URI
 * serves it. A skill whose files can't be read is logged and listed with its URI, the frontmatter its metadata
 * gives and `"dynamic"` files, so the rest of the page stays valid for SEP-2640 clients.
 */
async function sep2640EntryOf(
  scope: ScopeEntry,
  resolve: SkillEntryResolver,
  metadata: SkillMetadata,
  authInfo: unknown,
  filterCtx: object,
): Promise<SkillsExtensionEntry | undefined> {
  // Loaded with the first listing, so a server that lists no skills never loads the SEP-2640 entry code
  const sep2640 = await import('../../skill/sep-2640/sep-2640.skill-entry.js');
  const skill = resolve(metadata.id ?? metadata.name);
  try {
    return skill
      ? await sep2640.registeredSkillEntry(scope, skill, authInfo)
      : await sep2640.providerSkillEntry(scope, metadata.name, authInfo, filterCtx);
  } catch (error) {
    scope.logger.warn(`skills/list: listing skill "${metadata.name}" without its files`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return sep2640.degradedSkillEntry(skill, metadata);
  }
}

/**
 * MCP handler for skills/list custom method.
 *
 * Allows MCP clients to list all available skills. Each entry carries the SEP-2640 fields (`uri`,
 * `frontmatter`, `resources`) when the scope serves `skill://` resources, beside the fields it had
 * before. Pages are named by `offset`/`limit`, or by the `cursor` a previous page's `nextCursor` gave.
 */
export default function skillsListRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<SkillsListRequest, SkillsListResult> {
  const logger = scope.logger.child('skills-list-request-handler');

  return {
    requestSchema: SkillsListRequestSchema,
    responseSchema: SkillsListResultSchema,
    handler: async (request: SkillsListRequest, ctx) => {
      const params = request.params ?? {};
      const { offset, limit, tags, sortBy, sortOrder, includeHidden, cursor } = params;
      logger.verbose(`skills/list: offset=${offset}, limit=${limit}, cursor=${cursor}`);

      const skillRegistry = scope.skills;
      if (!skillRegistry) {
        throw new PublicMcpError('Skills capability not available', 'CAPABILITY_NOT_AVAILABLE', 501);
      }
      // A plugin's runtime skills that haven't loaded answer a retryable error, not an empty list.
      try {
        await assertSkillCatalogLoaded(scope);
      } catch (error) {
        throw toSdkMcpError(error);
      }

      // Remove the skills the caller can't discover (entry-level authorities, surface, then the
      // `skills:filter` flow) from the whole matching catalog before cutting the page. Filtering a
      // page after the fact let hidden skills take page slots, and its `total` counted the hidden
      // skills on every other page.
      const matching = await listAllMatching(skillRegistry, { tags, sortBy, sortOrder, includeHidden });
      // A skill with `visibility: 'http'` is discovered over HTTP only, as skills/search treats it
      const listedOverMcp = matching.filter((metadata) => metadata.visibility !== 'http');
      const authInfo = (ctx?.authInfo ?? {}) as Record<string, unknown>;
      const visible = await filterDiscoverableSkillResults(
        scope,
        skillRegistry,
        listedOverMcp.map((metadata) => ({ metadata })),
        { authInfo, ctx: withMcpSurface(scope, ctx), includeHidden },
      );

      let start: number;
      try {
        // A fractional offset starts where slice() does, so the next cursor is a whole position
        start = cursor !== undefined ? decodeCursor(cursor) : Math.floor(offset ?? 0);
      } catch (error) {
        throw toSdkMcpError(error);
      }
      const page = visible.slice(start, start + (limit ?? DEFAULT_PAGE_SIZE));
      const end = start + page.length;

      const withSep2640 = servesSkillResources(scope);
      const resolve = createSkillEntryResolver(skillRegistry);
      const skills = await Promise.all(
        page.map(async ({ metadata }) => {
          const entry = withSep2640
            ? await sep2640EntryOf(scope, resolve, metadata, ctx?.authInfo, withMcpSurface(scope, ctx))
            : undefined;
          return { ...skillSummaryOf(skillRegistry, metadata), ...entry };
        }),
      );

      const result = {
        skills,
        total: visible.length,
        hasMore: end < visible.length,
        ...(end < visible.length && { nextCursor: encodeCursor(end) }),
      };

      // Validate result against schema
      return SkillsListResultSchema.parse(result);
    },
  };
}
