import type { ScopeEntry } from '../../common';
import type { ToolEntry } from '../../common/entries/tool.entry';
import { lookupTool, type ToolLookupScope } from '../../common/utils/tool-lookup.utils';
import type { FrontMcpContext } from '../../context/frontmcp-context';
import { isRemoteResource } from '../../resource/resource-precedence';
import type { Scope } from '../../scope';
import { isEntryEnabled, switchesOf } from '../../surface/entry-enabled';
import { isToolUnknownTo } from '../tool-call-gate';
import { widgetToolOf, type ToolUIRegistry } from './ui-shared';

/**
 * The tool whose rules the page kept under `toolName` follows. A page made at startup only ever follows the tool it was
 * made for, or a newer one in its place, so none is found once that tool is gone and only a version for other surfaces
 * has its name.
 */
export function toolOfWidget(
  scope: ToolLookupScope,
  registry: Pick<ToolUIRegistry, 'ownerNameOf' | 'ownerAvailabilityOf'> | undefined,
  toolName: string,
): ToolEntry | undefined {
  const owner = registry?.ownerNameOf(toolName);
  if (registry === undefined || owner === undefined) return lookupTool(scope, toolName);
  return widgetToolOf(scope.tools, owner, registry.ownerAvailabilityOf(toolName));
}

/** Whether a remote server answers a `ui://widget/` address that no tool of this server has. */
export function isRemotePage(scope: Pick<ScopeEntry, 'toolUI' | 'resources'>, uri: string): boolean {
  if (scope.toolUI?.hasWidget(uri)) return false;
  const resource = scope.resources.findResourceForUri(uri)?.instance;
  return resource !== undefined && isRemoteResource(resource);
}

/**
 * Whether `tool` is on for `context`, or for a request without a caller: its `enabled`, and the plugins that keep tools
 * from some callers, such as a feature flag (their `tools:filter` hooks).
 */
export async function isToolOn(scope: Scope, tool: ToolEntry, context: FrontMcpContext | undefined): Promise<boolean> {
  return (await isSwitchedOn(scope, tool, context)) && (await isKeptByPlugins(scope, tool));
}

const isSwitchedOn = (scope: Scope, tool: ToolEntry, context: FrontMcpContext | undefined): Promise<boolean> =>
  isEntryEnabled(switchesOf(scope, 'tools', tool), context, scope.logger);

async function isKeptByPlugins(scope: Scope, tool: ToolEntry): Promise<boolean> {
  const { tools } = await scope.runFlowForOutput('tools:filter', { tools: [tool], hooksOnly: true });
  return tools.includes(tool);
}

/** How long the plugins' answer holds for the requests of a page's route. */
const ROUTE_ANSWER_MS = 1000;

/**
 * {@link isToolOn} for the route of a page, which has no caller. The plugins then answer the same for every request, so
 * they are asked at most once a second for each tool, however many requests come. A failure is not kept.
 */
export function toolSwitchForRoutes(
  scope: Scope,
  registry: Pick<ToolUIRegistry, 'ownerNameOf' | 'ownerAvailabilityOf'> | undefined,
): (toolName: string) => Promise<boolean> {
  const kept = new WeakMap<ToolEntry, { isKept: Promise<boolean>; until: number }>();
  const isKept = (tool: ToolEntry): Promise<boolean> => {
    const known = kept.get(tool);
    if (known && Date.now() < known.until) return known.isKept;
    const answer = { isKept: isKeptByPlugins(scope, tool), until: Date.now() + ROUTE_ANSWER_MS };
    kept.set(tool, answer);
    answer.isKept.catch(() => {
      if (kept.get(tool) === answer) kept.delete(tool);
    });
    return answer.isKept;
  };
  return async (toolName) => {
    const tool = toolOfWidget(scope, registry, toolName);
    return tool !== undefined && (await isSwitchedOn(scope, tool, undefined)) && isKept(tool);
  };
}

/**
 * Whether the page `uri` names is served to the caller of `ctx`: its tool is on for this request, and not hidden from
 * the caller. True when `uri` names no tool and no page.
 */
export async function isWidgetServed(
  scope: Scope,
  registry: Pick<ToolUIRegistry, 'widgetToolName' | 'ownerNameOf' | 'ownerAvailabilityOf'>,
  uri: string,
  ctx: unknown,
  context: FrontMcpContext | undefined,
): Promise<boolean> {
  const toolName = registry.widgetToolName(uri);
  const tool = toolName === undefined ? undefined : toolOfWidget(scope, registry, toolName);
  if (!tool) return toolName === undefined || registry.ownerNameOf(toolName) === undefined;
  if (!(await isToolOn(scope, tool, context))) return false;
  return !(await isToolUnknownTo(scope, tool, ctx));
}
