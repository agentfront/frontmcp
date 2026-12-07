import { type ScopeEntry } from '../../common';
import { type SkillMetadata } from '../../common/metadata';
import { PublicMcpError } from '../../errors';
import type { SkillsExtensionEntry } from '../../skill/sep-2640/sep-2640.skill-entry';
import { assertSkillCatalogLoaded } from '../../skill/skill-catalog-source';
import { createSkillEntryResolver, type SkillEntryResolver } from '../../skill/skill-entry.resolver';
import { filterDiscoverableSkillResults } from '../../skill/skill-filter.helper';
import { type SkillRegistryInterface } from '../../skill/skill.registry';
import { answerContextOf, protocolErrorOf } from './mcp-error.utils';
import { type McpHandler, type McpHandlerOptions } from './mcp-handlers.types';
import { withMcpSurface } from './mcp-surface';
import { decodeOffsetCursor, encodeOffsetCursor } from './skills-cursor';
import {
  SkillsListRequestSchema,
  SkillsListResultSchema,
  type SkillsListRequest,
  type SkillsListResult,
} from './skills-mcp.types';

/** The most skills one `skills/list` page lists. */
const PAGE_SIZE = 50;

/** Size of the first registry read. */
const REGISTRY_PAGE_SIZE = 100;

/**
 * Every skill the registry lists for these options, so the caller's page can be cut after the
 * skills the caller can't discover are removed.
 *
 * The first read reports the total; the next asks for all the rest at once, so a provider that
 * sorts its whole catalog per call does so twice, not once per 100 skills. A provider that caps
 * its page size returns less, and the loop reads on from where it stopped.
 */
async function listAllSkills(registry: SkillRegistryInterface): Promise<SkillMetadata[]> {
  const skills: SkillMetadata[] = [];
  let limit = REGISTRY_PAGE_SIZE;
  for (;;) {
    const page = await registry.listSkills({ offset: skills.length, limit });
    skills.push(...page.skills);
    if (!page.hasMore || page.skills.length === 0 || skills.length >= page.total) return skills;
    limit = Math.max(REGISTRY_PAGE_SIZE, page.total - skills.length);
  }
}

/**
 * The skills `skills/list` lists over MCP: the registry's, or with a read-only external provider, the registered
 * skills followed by the provider's skills that no registered skill shadows.
 */
async function listMcpSkills(scope: ScopeEntry, registry: SkillRegistryInterface): Promise<SkillMetadata[]> {
  if (registry.getExternalProvider()?.isReadOnly() !== true) return listAllSkills(registry);
  const { getExternalProviderSkills, getSepVisibleSkills } = await import(
    '../../skill/sep-2640/sep-2640.resource-helpers.js'
  );
  const registered = getSepVisibleSkills(scope).map((skill) => skill.metadata);
  return [...registered, ...(await getExternalProviderSkills(scope))];
}

/**
 * The SEP-2640 entry of a listed skill, built for this caller, or undefined when no `skill://` URI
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
 * MCP handler for `skills/list` (SEP-2640): the skills this caller may discover, each as its SEP-2640 entry (`uri`,
 * `frontmatter`, `resources`), paged by the `cursor` a previous page's `nextCursor` gave.
 */
export default function skillsListRequestHandler({
  scope,
}: McpHandlerOptions): McpHandler<SkillsListRequest, SkillsListResult> {
  const logger = scope.logger.child('skills-list-request-handler');

  return {
    requestSchema: SkillsListRequestSchema,
    responseSchema: SkillsListResultSchema,
    handler: async (request: SkillsListRequest, ctx) => {
      const cursor = request.params?.cursor;
      logger.verbose(`skills/list: cursor=${cursor}`);

      const skillRegistry = scope.skills;
      if (!skillRegistry) {
        throw new PublicMcpError('Skills capability not available', 'CAPABILITY_NOT_AVAILABLE', 501);
      }
      let start: number;
      try {
        // A plugin's runtime skills that haven't loaded answer a retryable error, not an empty list.
        await assertSkillCatalogLoaded(scope);
        start = cursor === undefined ? 0 : decodeOffsetCursor(cursor);
      } catch (error) {
        throw protocolErrorOf(error, answerContextOf(request.method, ctx, { logger }));
      }

      // Remove the skills the caller can't discover (entry-level authorities, surface, then the
      // `skills:filter` flow) from the whole catalog before cutting the page, so hidden skills take no page slots.
      // A skill with `visibility: 'http'` is discovered over HTTP only, as skills/search treats it.
      const listedOverMcp = (await listMcpSkills(scope, skillRegistry)).filter(
        (metadata) => metadata.visibility !== 'http',
      );
      const authInfo = (ctx?.authInfo ?? {}) as Record<string, unknown>;
      const visible = await filterDiscoverableSkillResults(
        scope,
        skillRegistry,
        listedOverMcp.map((metadata) => ({ metadata })),
        { authInfo, ctx: withMcpSurface(scope, ctx) },
      );

      const page = visible.slice(start, start + PAGE_SIZE);
      const end = start + page.length;
      const resolve = createSkillEntryResolver(skillRegistry);
      const entries = await Promise.all(
        page.map(({ metadata }) => sep2640EntryOf(scope, resolve, metadata, ctx?.authInfo, withMcpSurface(scope, ctx))),
      );

      const result = {
        skills: entries.filter((entry): entry is SkillsExtensionEntry => entry !== undefined),
        ...(end < visible.length && { nextCursor: encodeOffsetCursor(end) }),
      };

      // Validate result against schema
      return SkillsListResultSchema.parse(result);
    },
  };
}
