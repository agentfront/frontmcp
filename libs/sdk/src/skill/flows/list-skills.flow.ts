import { internalZ as z } from '@frontmcp/lazy-zod';

import { Flow, FlowBase, FlowHooksOf, type FlowPlan, type FlowRunOptions, type ScopeEntry } from '../../common';
import { type SkillMetadata } from '../../common/metadata';
import { InvalidInputError, PublicMcpError } from '../../errors';
import { decodeOffsetCursor, encodeOffsetCursor } from '../../transport/mcp-handlers/skills-cursor';
import { SkillsListRequestSchema, SkillsListResultSchema } from '../../transport/mcp-handlers/skills-mcp.types';
import type { SkillsExtensionEntry } from '../sep-2640/sep-2640.skill-entry';
import { assertSkillCatalogLoaded } from '../skill-catalog-source';
import { createSkillEntryResolver, type SkillEntryResolver } from '../skill-entry.resolver';
import { filterDiscoverableSkillResults } from '../skill-filter.helper';
import { type SkillRegistryInterface } from '../skill.registry';

const PAGE_SIZE = 50;

const REGISTRY_PAGE_SIZE = 100;

const inputSchema = z.object({
  request: SkillsListRequestSchema,
  ctx: z.unknown(),
});

const outputSchema = SkillsListResultSchema;

const stateSchema = z.object({
  start: z.number(),
  listed: z.array(z.any()),
  visible: z.array(z.any()),
  entries: z.array(z.any()),
  nextCursor: z.string().optional(),
});

const plan = {
  pre: ['parseInput', 'ensureSkillsLoaded'],
  execute: ['findSkills', 'authorizeSkills', 'buildEntries'],
  finalize: ['finalize'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'skills:list': FlowRunOptions<
      ListSkillsFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'skills:list' as const;
const { Stage } = FlowHooksOf<'skills:list'>(name);

/** Every skill the registry lists: the first read reports the total, the next asks for the rest, capped pages read on. */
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

/** The registry's skills, or with a read-only external provider the registered skills and the provider's unshadowed ones. */
async function listMcpSkills(scope: ScopeEntry, registry: SkillRegistryInterface): Promise<SkillMetadata[]> {
  if (registry.getExternalProvider()?.isReadOnly() !== true) return listAllSkills(registry);
  const { getExternalProviderSkills, getSepVisibleSkills } = await import('../sep-2640/sep-2640.resource-helpers.js');
  const registered = getSepVisibleSkills(scope).map((skill) => skill.metadata);
  return [...registered, ...(await getExternalProviderSkills(scope))];
}

/** A listed skill's SEP-2640 entry; undefined, with a warning, for one whose files can't be read. */
async function sep2640EntryOf(
  scope: ScopeEntry,
  resolve: SkillEntryResolver,
  metadata: SkillMetadata,
  authInfo: unknown,
  filterCtx: object,
): Promise<SkillsExtensionEntry | undefined> {
  const sep2640 = await import('../sep-2640/sep-2640.skill-entry.js');
  const skill = resolve(metadata.id ?? metadata.name);
  try {
    return skill
      ? await sep2640.registeredSkillEntry(scope, skill, authInfo)
      : await sep2640.providerSkillEntry(scope, metadata.name, authInfo, filterCtx);
  } catch (error) {
    scope.logger.warn(`skills/list: left out skill "${metadata.name}", whose files could not be read`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * `skills/list` (SEP-2640): the skills the caller may discover, each as its entry (`uri`, `frontmatter`,
 * `resources`), paged by the `cursor` a previous page's `nextCursor` gave.
 */
@Flow({ name, plan, inputSchema, outputSchema, access: 'authorized' })
export default class ListSkillsFlow extends FlowBase<typeof name> {
  logger = this.scopeLogger.child('ListSkillsFlow');

  private get callerCtx(): { authInfo?: Record<string, unknown> } {
    return (this.input.ctx ?? {}) as { authInfo?: Record<string, unknown> };
  }

  @Stage('parseInput')
  async parseInput() {
    let cursor: string | undefined;
    try {
      cursor = inputSchema.parse(this.rawInput).request.params?.cursor;
    } catch (error) {
      throw new InvalidInputError('Invalid Input', error instanceof z.ZodError ? error.issues : undefined);
    }
    this.state.set({ start: cursor === undefined ? 0 : decodeOffsetCursor(cursor) });
  }

  @Stage('ensureSkillsLoaded')
  async ensureSkillsLoaded() {
    if (!this.scope.skills) {
      throw new PublicMcpError('Skills capability not available', 'CAPABILITY_NOT_AVAILABLE', 501);
    }
    await assertSkillCatalogLoaded(this.scope);
  }

  /** The skills MCP serves: not one for HTTP only, nor one whose path a skill registered at run time has taken. */
  @Stage('findSkills')
  async findSkills() {
    const registry = this.scope.skills as SkillRegistryInterface;
    const served = new Set(registry.getSkills({ visibility: 'mcp', includeHidden: true }));
    const others = registry.getSkills({ includeHidden: true }).filter((skill) => !served.has(skill));
    const notServed = new Set(others.map(({ metadata }) => metadata.id ?? metadata.name));
    const listed = (await listMcpSkills(this.scope, registry)).filter(
      ({ visibility, id, name }) => visibility !== 'http' && !notServed.has(id ?? name),
    );
    this.state.set({ listed });
  }

  /** Hidden skills leave the catalog before the page is cut, so they take no page slots. */
  @Stage('authorizeSkills')
  async authorizeSkills() {
    const listed = this.state.required.listed as SkillMetadata[];
    const visible = await filterDiscoverableSkillResults(
      this.scope,
      this.scope.skills as SkillRegistryInterface,
      listed.map((metadata) => ({ metadata })),
      { authInfo: this.callerCtx.authInfo ?? {}, ctx: this.callerCtx },
    );
    this.state.set({ visible });
  }

  @Stage('buildEntries')
  async buildEntries() {
    const { start } = this.state.required;
    const visible = this.state.required.visible as Array<{ metadata: SkillMetadata }>;
    const page = visible.slice(start, start + PAGE_SIZE);
    const end = start + page.length;
    const resolve = createSkillEntryResolver(this.scope.skills as SkillRegistryInterface);
    const entries = await Promise.all(
      page.map(({ metadata }) =>
        sep2640EntryOf(this.scope, resolve, metadata, this.callerCtx.authInfo, this.callerCtx),
      ),
    );
    this.state.set({
      entries: entries.filter((entry): entry is SkillsExtensionEntry => entry !== undefined),
      nextCursor: end < visible.length ? encodeOffsetCursor(end) : undefined,
    });
  }

  @Stage('finalize')
  async finalize() {
    const { entries, nextCursor } = this.state;
    this.respond(outputSchema.parse({ skills: entries ?? [], ...(nextCursor !== undefined && { nextCursor }) }));
  }
}
