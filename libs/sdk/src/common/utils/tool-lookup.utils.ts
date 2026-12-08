import { getRuntimeContext, isEntryAvailable, MAX_TOOL_NAME_LENGTH } from '@frontmcp/utils';

import { describeQualifiedNameCollisions, surfacesOverlap } from '../availability/availability.utils';
import type { ScopeEntry } from '../entries/scope.entry';
import type { ToolEntry } from '../entries/tool.entry';
import { resolveToolVisibility } from '../metadata/tool.metadata';

/** Where a tool is looked up: the scope's tools, then the remote apps its providers hold (when it has them). */
export type ToolLookupScope = Pick<ScopeEntry, 'tools'> & Partial<Pick<ScopeEntry, 'providers'>>;

/**
 * Hyphen ↔ underscore name fallback (issue #408). Job-management tools were renamed from
 * `execute-job` to `execute_job`, so a caller using the old spelling still finds the tool.
 * The alias only applies after the exact name misses, so it never masks a real typo.
 */
export function toolNameCandidates(name: string): string[] {
  if (!/[-_]/.test(name)) return [name];
  return [name, name.includes('_') ? name.replace(/_/g, '-') : name.replace(/-/g, '_')];
}

/** The other names a tool answers to (`@Tool({ aliases })`). */
export function toolAliasesOf(tool: Pick<ToolEntry, 'metadata'>): readonly string[] {
  return tool.metadata.aliases ?? [];
}

/**
 * Finds a tool by one of its aliases, then by its name or its full name `owner.name`, in the scope, then in remote
 * apps whose tools have not reached the scope yet, so `tools/call` and `this.callTool()` reach the same tools.
 * An alias that is another tool's full name stops startup (see {@link describeToolAliasConflicts}).
 */
export function lookupTool(scope: ToolLookupScope, name: string): ToolEntry | undefined {
  const scopeTools = scope.tools.getTools(true);
  const [exact, ...fallbacks] = toolNameCandidates(name);
  return (
    findTool(scope, scopeTools, (entry) => toolAliasesOf(entry).includes(name)) ??
    findTool(scope, scopeTools, matchesName([exact])) ??
    (fallbacks.length > 0 ? findTool(scope, scopeTools, matchesName(fallbacks)) : undefined)
  );
}

/** A tool, or the names of one about to be built, as alias conflicts are read from it. */
export type ToolAliasCandidate = Pick<ToolEntry, 'name' | 'fullName' | 'metadata'> & { owner?: { id: string } };

/**
 * One line per alias that is also the name of a tool in `tools` or the alias of another one, which would make a call
 * by that name reach a tool its caller did not mean.
 */
export function describeToolAliasConflicts(tools: readonly ToolAliasCandidate[]): string[] {
  const uniqueTools = [...new Set(tools)];
  const toolsByName = new Map<string, ToolAliasCandidate[]>();
  for (const tool of uniqueTools) {
    for (const key of new Set([tool.name, tool.fullName]))
      toolsByName.set(key, [...(toolsByName.get(key) ?? []), tool]);
  }
  const toolByAlias = new Map<string, ToolAliasCandidate>();
  const conflicts: string[] = [];
  for (const tool of uniqueTools) {
    for (const alias of toolAliasesOf(tool)) {
      // An alias that is the tool's own full name (`billing.charge` on billing's `charge`) reaches that tool anyway
      const named = toolsByName.get(alias)?.find((other) => other !== tool || alias !== tool.fullName);
      if (named) conflicts.push(`alias "${alias}" of tool "${tool.name}" is the name of tool "${named.name}"`);
      const declarer = toolByAlias.get(alias);
      if (declarer && declarer !== tool) {
        conflicts.push(`alias "${alias}" is declared by both "${declarer.fullName}" and "${tool.fullName}"`);
      }
      toolByAlias.set(alias, tool);
    }
  }
  return conflicts;
}

/**
 * One line per pair of tools a client could not tell apart by name (see {@link describeQualifiedNameCollisions}), and
 * per tool whose name another app's tool shares when its full name `owner.name`, which `tools/list` gives it then,
 * is longer than MCP allows.
 */
export function describeToolNameCollisions(tools: readonly ToolAliasCandidate[]): string[] {
  const problems = describeQualifiedNameCollisions('Tool', tools);
  const ctx = getRuntimeContext();
  const listed = [...new Set(tools)].filter(
    (tool) => isEntryAvailable(tool.metadata.availableWhen, ctx) && resolveToolVisibility(tool.metadata) === 'public',
  );
  for (const tool of listed) {
    if (tool.fullName.length <= MAX_TOOL_NAME_LENGTH) continue;
    const shared = listed.some(
      (other) =>
        other.name === tool.name &&
        other.owner?.id !== tool.owner?.id &&
        surfacesOverlap(other.metadata.availableWhen, tool.metadata.availableWhen),
    );
    if (shared) {
      problems.push(
        `tool "${tool.name}" shares its name with another app's tool, so it is listed as "${tool.fullName.slice(0, 40)}…", ` +
          `${tool.fullName.length} characters long; MCP allows at most ${MAX_TOOL_NAME_LENGTH}`,
      );
    }
  }
  return problems;
}

function matchesName(candidateNames: readonly string[]): (entry: ToolEntry) => boolean {
  return (entry) => candidateNames.includes(entry.fullName) || candidateNames.includes(entry.name);
}

function findTool(
  scope: ToolLookupScope,
  scopeTools: readonly ToolEntry[],
  matches: (entry: ToolEntry) => boolean,
): ToolEntry | undefined {
  const scopeTool = scopeTools.find(matches);
  if (scopeTool) return scopeTool;

  for (const appRegistry of scope.providers?.getRegistries('AppRegistry') ?? []) {
    for (const app of appRegistry.getApps()) {
      if (!app.isRemote) continue;
      const remoteTool = app.tools.getTools(true).find(matches);
      if (remoteTool) return remoteTool;
    }
  }
  return undefined;
}
