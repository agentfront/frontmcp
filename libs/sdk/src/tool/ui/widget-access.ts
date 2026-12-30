import type { ToolEntry } from '../../common/entries/tool.entry';
import { lookupTool, type ToolLookupScope } from '../../common/utils/tool-lookup.utils';
import type { FrontMcpContext } from '../../context/frontmcp-context';
import type { Scope } from '../../scope';
import { isEntryEnabled, switchesOf } from '../../surface/entry-enabled';
import { isToolUnknownTo } from '../tool-call-gate';
import { widgetToolOf, type ToolUIRegistry } from './ui-shared';

/**
 * The tool whose rules the page kept under `toolName` follows. A page made at startup only ever follows the tool it was
 * made for, so none is found once that tool is gone.
 */
export function toolOfWidget(
  scope: ToolLookupScope,
  registry: Pick<ToolUIRegistry, 'ownerNameOf'> | undefined,
  toolName: string,
): ToolEntry | undefined {
  const owner = registry?.ownerNameOf(toolName);
  return owner === undefined ? lookupTool(scope, toolName) : widgetToolOf(scope.tools, owner);
}

/**
 * Whether the page `uri` names is served to the caller of `ctx`: its tool is on for this request, and not hidden from
 * the caller. True when `uri` names no tool and no page.
 */
export async function isWidgetServed(
  scope: Scope,
  registry: Pick<ToolUIRegistry, 'widgetToolName' | 'ownerNameOf'>,
  uri: string,
  ctx: unknown,
  context: FrontMcpContext | undefined,
): Promise<boolean> {
  const toolName = registry.widgetToolName(uri);
  const tool = toolName === undefined ? undefined : toolOfWidget(scope, registry, toolName);
  if (!tool) return toolName === undefined || registry.ownerNameOf(toolName) === undefined;
  if (!(await isEntryEnabled(switchesOf(scope, 'tools', tool), context, scope.logger))) return false;
  return !(await isToolUnknownTo(scope, tool, ctx));
}
