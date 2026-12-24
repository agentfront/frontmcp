// file: libs/sdk/src/skill/skill-filter.helper.ts

/**
 * Runs skills through the hookable `skills:filter` flow before a surface serves them.
 *
 * Every skill surface calls one of these helpers, so a plugin that hooks the flow (the
 * feature-flag plugin, for one) gates skills on all of them at once. A skill the flow drops is
 * treated as absent: left out of listings and not found when named.
 */

import type { AuthoritiesMetadata } from '@frontmcp/auth';
import type { EntryAvailability } from '@frontmcp/utils';

import { publicAccessFor, publicAccessMatcher } from '../auth/public-access.utils';
import type { ScopeEntry, SkillEntry } from '../common';
import { availabilityForCall, callSurfaceOf, isOfferedOnSurface, type CallSurface } from '../common/availability';
import type { SkillMetadata } from '../common/metadata';
import { resolveToolVisibility, type ToolVisibility } from '../common/metadata/tool.metadata';
import { getCallSurface } from '../context/call-surface';
import type { FrontMcpContext } from '../context/frontmcp-context';
import { isListedByAuthorities } from '../surface/entry-authorized';
import { isEntryEnabled, switchesOf, type SwitchedEntry, type SwitchesScope } from '../surface/entry-enabled';
import { isAppOnlyTool } from '../tool/ui/app-only-tools';
import { filterSkillsByAuthorities, normalizeAuthInfoForAuthorities } from './skill-authorities.helper';
import { createSkillEntryResolver, skillResultId, type SkillEntryLookup } from './skill-entry.resolver';

/**
 * The surface the skills HTTP endpoints (`/skills`, `/llm.txt`, `/llm_full.txt`) count as.
 *
 * They serve the clients the MCP endpoint serves (with its auth under `auth: 'inherit'`), to an
 * external reader, so a skill not offered to MCP clients (an agent-only one, say) is not published
 * there either.
 */
export const SKILLS_HTTP_SURFACE: CallSurface = 'mcp';

/** The surfaces of the server's own callers, which reach a tool for the MCP Apps page as `this.callTool()` does. */
const IN_PROCESS_SURFACES: readonly CallSurface[] = ['agent', 'job', 'http-trigger'];

/**
 * The surface a skill surface serves: the one its MCP handler context carries, else the surface of
 * the call the code runs in (a tool call, a resource read, a completion).
 */
function callerSurface(ctx: unknown, surface: CallSurface | undefined): CallSurface | undefined {
  return surface ?? callSurfaceOf(ctx) ?? getCallSurface();
}

type SkillFilterScope = Pick<ScopeEntry, 'runFlowForOutput'>;

type SkillDiscoveryScope = SkillFilterScope &
  Pick<
    ScopeEntry,
    | 'authoritiesEngine'
    | 'authoritiesContextBuilder'
    | 'authoritiesScopeMapping'
    | 'apps'
    | 'auth'
    | 'fullPath'
    | 'providers'
    | 'skills'
  >;

/**
 * The skills, in their order, that the current caller may see: those `availableWhen` offers to the
 * caller (its `surface` and every process-wide axis: `os`, `runtime`, `env`, ...), less any the
 * `skills:filter` flow drops.
 *
 * Every skill surface goes through here, so each applies the same availability rule, whatever list
 * it starts from (a registry listing, a search index, a name).
 *
 * `ctx` is the MCP handler context (`{ authInfo }`) of a surface that runs outside a flow, so the
 * filter judges that caller. Surfaces already inside a flow (resource reads, tool calls, HTTP) omit it.
 * `surface` overrides the caller's surface (the HTTP endpoints pass {@link SKILLS_HTTP_SURFACE}).
 */
export async function filterServableSkills<T extends SkillEntry>(
  scope: SkillFilterScope,
  skills: readonly T[],
  ctx?: unknown,
  surface?: CallSurface,
): Promise<T[]> {
  const caller = callerSurface(ctx, surface);
  const offered = skills.filter((skill) => availabilityForCall(skill.metadata.availableWhen, caller) === 'available');
  if (offered.length === 0) return [];
  const { skills: servable } = await scope.runFlowForOutput('skills:filter', { skills: [...offered], ctx });
  const servableSkills = new Set<SkillEntry>(servable);
  return offered.filter((skill) => servableSkills.has(skill));
}

/** Whether the current caller may see or load this skill (see {@link filterServableSkills}). */
export async function isSkillServable(
  scope: SkillFilterScope,
  skill: SkillEntry,
  ctx?: unknown,
  surface?: CallSurface,
): Promise<boolean> {
  const servable = await filterServableSkills(scope, [skill], ctx, surface);
  return servable.length === 1;
}

/** The caller a discovery surface filters for. */
export interface SkillDiscoveryCaller {
  /** Request AuthInfo the skill authorities are evaluated against. */
  authInfo?: Record<string, unknown>;
  /** The MCP handler context, for a surface that runs outside a flow (see {@link filterServableSkills}). */
  ctx?: unknown;
  /** The caller's surface, when neither `ctx` nor the call being served carries it (the HTTP endpoints). */
  surface?: CallSurface;
  /** Keep an external provider's skills hidden from discovery, as a listing with `includeHidden` keeps registered ones. */
  includeHidden?: boolean;
}

/**
 * Filter search or list results down to the skills the caller may discover. Each result is resolved to its
 * registered entry once, and the skill authorities and then the `skills:filter` flow judge that same entry. A result
 * an external provider serves is judged the same way, on an entry made from the metadata it carries, and one hidden
 * from discovery is left out unless the caller asks for hidden skills.
 */
export async function filterDiscoverableSkillResults<T extends { metadata: { id?: string; name: string } }>(
  scope: SkillDiscoveryScope,
  registry: SkillEntryLookup,
  results: readonly T[],
  caller: SkillDiscoveryCaller = {},
): Promise<T[]> {
  const resolve = createSkillEntryResolver(registry);
  const resolved = results.map((result) => resolve(skillResultId(result)));
  const external = new Set<SkillEntry>();
  let entries = resolved as SkillEntry[];
  if (resolved.includes(undefined)) {
    const { externalSkillEntry } = await import('./skill-external-entry.js');
    entries = resolved.map((entry, index) => {
      if (entry) return entry;
      const made = externalSkillEntry(scope, results[index].metadata as SkillMetadata);
      external.add(made);
      return made;
    });
  }
  const judged = [...new Set(entries)].filter(
    (entry) => caller.includeHidden || !external.has(entry) || entry.metadata.hideFromDiscovery !== true,
  );
  const authorized = await filterSkillsByAuthorities(scope, judged, caller.authInfo ?? {});
  const servable = new Set<SkillEntry>(await filterServableSkills(scope, authorized, caller.ctx, caller.surface));
  return results.filter((_, index) => servable.has(entries[index]));
}

/** The part of a tool registry a skill load needs to judge whether its tools are listed. */
export interface SkillToolLookup {
  getTools(includeHidden?: boolean): ReadonlyArray<{
    name: string;
    metadata?: { availableWhen?: EntryAvailability; visibility?: ToolVisibility; _meta?: Record<string, unknown> };
  }>;
}

/** The tool fields of a skill load result. */
interface LoadedSkillTools {
  availableTools: string[];
  missingTools: string[];
  isComplete: boolean;
  warning?: string;
  skill?: { name?: string };
}

/** Each name's first tool, the one a call by that name reaches: a skill's tool is judged, and described, as that one. */
export function firstToolsByName<T extends { name: string }>(tools: readonly T[]): Map<string, T> {
  const byName = new Map<string, T>();
  for (const tool of tools) if (!byName.has(tool.name)) byName.set(tool.name, tool);
  return byName;
}

/**
 * A loaded skill's tools as the current caller sees them (the caller's surface is resolved as in
 * {@link filterServableSkills}). A tool `tools/list` leaves out is reported as missing, as a tool that
 * doesn't exist is, and neither its availability nor its schema reaches that caller: one that
 * `availableWhen.surface` doesn't offer the caller, one that isn't public, and, for a client that doesn't
 * render pages (`rendersPages`), one for the MCP Apps page only.
 */
export function skillToolsForCaller<T extends LoadedSkillTools>(
  loaded: T,
  tools: SkillToolLookup | null | undefined,
  ctx?: unknown,
  surface?: CallSurface,
  rendersPages = false,
): T {
  const caller = callerSurface(ctx, surface);
  if (!tools || caller === undefined || loaded.availableTools.length === 0) return loaded;
  const toolsByName = firstToolsByName(tools.getTools(true));
  const reachesPageTools = rendersPages || IN_PROCESS_SURFACES.includes(caller);
  return withToolsMissing(
    loaded,
    loaded.availableTools.filter((name) => {
      const metadata = toolsByName.get(name)?.metadata ?? {};
      return (
        !isOfferedOnSurface(metadata.availableWhen, caller) ||
        resolveToolVisibility(metadata) !== 'public' ||
        (!reachesPageTools && isAppOnlyTool(metadata))
      );
    }),
  );
}

/**
 * A loaded skill's tools less those `tools/list` leaves out for this caller, by their `authorities` or,
 * for an anonymous caller, by `publicAccess`: reported as missing, without availability or schema.
 */
export async function skillToolsListedFor<T extends LoadedSkillTools>(
  scope: Pick<ScopeEntry, 'tools' | 'auth' | 'authoritiesEngine' | 'authoritiesContextBuilder' | 'logger'> &
    Partial<Pick<ScopeEntry, 'providers'>>,
  loaded: T,
  authInfo: Record<string, unknown>,
): Promise<T> {
  const { tools, authoritiesEngine: engine, authoritiesContextBuilder: contextBuilder } = scope;
  const publicAccess = publicAccessFor(scope.auth?.options, authInfo);
  if (!tools || loaded.availableTools.length === 0 || (!publicAccess && (!engine || !contextBuilder))) return loaded;
  const toolsByName = firstToolsByName(tools.getTools(true));
  const caller = normalizeAuthInfoForAuthorities(authInfo);
  const isPublic = publicAccess && (await publicAccessMatcher(scope, publicAccess, 'tools'));
  const listed = await Promise.all(
    loaded.availableTools.map(async (name) => {
      const tool = toolsByName.get(name);
      if (isPublic && !isPublic(tool ?? { name })) return false;
      const authorities = (tool?.metadata as { authorities?: AuthoritiesMetadata } | undefined)?.authorities;
      if (!authorities || !engine || !contextBuilder) return true;
      return isListedByAuthorities(engine, contextBuilder, authorities, caller, name, scope.logger);
    }),
  );
  return withToolsMissing(
    loaded,
    loaded.availableTools.filter((_, index) => !listed[index]),
  );
}

/** The part of a scope a skill load needs to judge its tools' `enabled` for this request. */
export interface SkillToolSwitchesScope extends SwitchesScope {
  readonly tools?: { getTools(includeHidden?: boolean): ReadonlyArray<SwitchedEntry & { name: string }> } | null;
}

/** A loaded skill's tools less those whose `enabled` is off for this request: reported as missing, without schema. */
export async function skillToolsEnabledFor<T extends LoadedSkillTools>(
  scope: SkillToolSwitchesScope,
  loaded: T,
  context: FrontMcpContext | undefined,
): Promise<T> {
  const { tools } = scope;
  if (!tools || loaded.availableTools.length === 0) return loaded;
  const toolsByName = firstToolsByName(tools.getTools(true));
  const enabled = await Promise.all(
    loaded.availableTools.map((name) => {
      const tool = toolsByName.get(name);
      return tool === undefined || isEntryEnabled(switchesOf(scope, 'tools', tool), context);
    }),
  );
  return withToolsMissing(
    loaded,
    loaded.availableTools.filter((_, index) => !enabled[index]),
  );
}

/** The scope a loaded skill's tools are judged in. */
export type SkillToolsScope = SkillToolSwitchesScope & Parameters<typeof skillToolsListedFor>[0];

/**
 * A loaded skill's tools as this caller's `tools/list` has them. Every other one is reported as missing, without its
 * schema: a tool of another surface or for the page only, one its `authorities` or `publicAccess` leave out, and one
 * that is off.
 */
export async function skillToolsOfferedTo<T extends LoadedSkillTools>(
  scope: SkillToolsScope,
  loaded: T,
  caller: {
    authInfo: Record<string, unknown>;
    context: FrontMcpContext | undefined;
    ctx?: unknown;
    surface?: CallSurface;
    /** Whether the caller's client renders MCP Apps pages, which may call the tools for the page only. */
    rendersPages?: boolean;
  },
): Promise<T> {
  const onSurface = skillToolsForCaller(loaded, scope.tools, caller.ctx, caller.surface, caller.rendersPages);
  return skillToolsEnabledFor(scope, await skillToolsListedFor(scope, onSurface, caller.authInfo), caller.context);
}

/** `loaded` with `names` moved from its available tools to its missing ones, and named in its warning. */
function withToolsMissing<T extends LoadedSkillTools>(loaded: T, names: string[]): T {
  if (names.length === 0) return loaded;
  return {
    ...loaded,
    availableTools: loaded.availableTools.filter((name) => !names.includes(name)),
    missingTools: [...loaded.missingTools, ...names],
    isComplete: false,
    warning: warningWithMissingTools(loaded.warning, loaded.skill?.name, names),
  };
}

const WARNING_PREFIX = /^Skill "(.*)" references /;
const WARNING_SUFFIX = '. Some functionality may be limited.';
const MISSING_PART = 'missing tools: ';

/**
 * The load warning with `names` among its missing tools, in `SkillToolValidator.formatWarning`'s
 * shape (`Skill "<name>" references missing tools: a, b; hidden tools: c. Some functionality may be
 * limited.`). A tool the caller's surface hides is reported as missing, like a tool that doesn't exist.
 */
function warningWithMissingTools(warning: string | undefined, skillName: string | undefined, names: string[]): string {
  const prefix = warning?.match(WARNING_PREFIX);
  if (warning && prefix && warning.endsWith(WARNING_SUFFIX)) {
    const parts = warning.slice(prefix[0].length, -WARNING_SUFFIX.length).split('; ');
    const missing = parts.findIndex((part) => part.startsWith(MISSING_PART));
    if (missing === -1) parts.unshift(`${MISSING_PART}${names.join(', ')}`);
    else parts[missing] = `${parts[missing]}, ${names.join(', ')}`;
    return `${prefix[0]}${parts.join('; ')}${WARNING_SUFFIX}`;
  }
  const sentence = `Skill "${skillName ?? 'skill'}" references ${MISSING_PART}${names.join(', ')}${WARNING_SUFFIX}`;
  return warning ? `${warning} ${sentence}` : sentence;
}
