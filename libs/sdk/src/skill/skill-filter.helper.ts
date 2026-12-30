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
import { getCallSurface } from '../context/call-surface';
import type { FrontMcpContext } from '../context/frontmcp-context';
import { isListedByAuthorities } from '../surface/entry-authorized';
import { isEntryEnabled, switchesOf, type SwitchedEntry, type SwitchesScope } from '../surface/entry-enabled';
import { isAppOnlyTool, rendersAppPages } from '../tool/ui/app-only-tools';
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
    'authoritiesEngine' | 'authoritiesContextBuilder' | 'authoritiesScopeMapping' | 'providers' | 'skills'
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

/** The part of a tool registry a skill load needs to judge its tools' `availableWhen.surface`. */
export interface SkillToolLookup {
  getTools(includeHidden?: boolean): ReadonlyArray<{
    name: string;
    metadata?: { availableWhen?: EntryAvailability; _meta?: Record<string, unknown> };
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

/** Each name's first tool, the one a call by that name reaches. */
export function firstToolsByName<T extends { name: string }>(tools: readonly T[]): Map<string, T> {
  const byName = new Map<string, T>();
  for (const tool of tools) if (!byName.has(tool.name)) byName.set(tool.name, tool);
  return byName;
}

/**
 * A loaded skill's tools as the current caller sees them (the caller's surface is resolved as in
 * {@link filterServableSkills}). A tool `availableWhen.surface` doesn't offer the caller is one
 * `tools/list` leaves out and `tools/call` answers as unknown, so it is reported as missing, as a
 * tool that doesn't exist is, and neither its availability nor its schema reaches that caller.
 */
export function skillToolsForCaller<T extends LoadedSkillTools>(
  loaded: T,
  tools: SkillToolLookup | null | undefined,
  ctx?: unknown,
  surface?: CallSurface,
): T {
  const caller = callerSurface(ctx, surface);
  if (!tools || caller === undefined || loaded.availableTools.length === 0) return loaded;
  const toolsByName = firstToolsByName(tools.getTools(true));
  return withToolsMissing(
    loaded,
    loaded.availableTools.filter((name) => !isOfferedOnSurface(toolsByName.get(name)?.metadata?.availableWhen, caller)),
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

/**
 * A loaded skill's tools less those for the MCP Apps page only, as `tools/list` gives them to a client on the platform:
 * reported as missing, without schema. A client that renders the pages gets them all.
 */
export function skillToolsWithoutAppOnly<T extends LoadedSkillTools>(
  loaded: T,
  tools: SkillToolLookup | null | undefined,
  callerPlatform?: string,
  authInfo?: object,
): T {
  if (!tools || loaded.availableTools.length === 0 || rendersAppPages(callerPlatform, authInfo)) return loaded;
  const toolsByName = firstToolsByName(tools.getTools(true));
  return withToolsMissing(
    loaded,
    loaded.availableTools.filter((name) => isAppOnlyTool(toolsByName.get(name)?.metadata ?? {})),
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

/** The names of the tools whose `enabled` is off by a static switch, sorted: what a cached document must still match. */
export function toolsSwitchedOff(scope: SkillToolSwitchesScope): string[] {
  const off = [...firstToolsByName(scope.tools?.getTools(true) ?? []).values()].filter((tool) => {
    const switches = switchesOf(scope, 'tools', tool);
    return (Array.isArray(switches) ? switches : [switches]).some((one) => one === false);
  });
  return off.map((tool) => tool.name).sort();
}

/** Whether a tool's `enabled` has a source, whose answer can change per request or over time. */
export function hasToolSwitchSources(scope: SkillToolSwitchesScope): boolean {
  return (scope.tools?.getTools(true) ?? []).some((tool) => {
    const switches = switchesOf(scope, 'tools', tool);
    return (Array.isArray(switches) ? switches : [switches]).some((one) => typeof one === 'object' && one !== null);
  });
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
