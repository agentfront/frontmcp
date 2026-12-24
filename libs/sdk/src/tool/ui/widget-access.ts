import { lookupTool } from '../../common/utils/tool-lookup.utils';
import type { FrontMcpContext } from '../../context/frontmcp-context';
import type { Scope } from '../../scope';
import { isEntryEnabled, switchesOf } from '../../surface/entry-enabled';
import { isToolUnknownTo } from '../tool-call-gate';
import type { ToolUIRegistry } from './ui-shared';

/**
 * Whether the page `uri` names is served to the caller of `ctx`: its tool is on for this request, and not hidden from
 * the caller. True when no tool has that name.
 */
export async function isWidgetServed(
  scope: Scope,
  registry: Pick<ToolUIRegistry, 'widgetToolName'>,
  uri: string,
  ctx: unknown,
  context: FrontMcpContext | undefined,
): Promise<boolean> {
  const toolName = registry.widgetToolName(uri);
  const tool = toolName === undefined ? undefined : lookupTool(scope, toolName);
  if (!tool) return true;
  if (!(await isEntryEnabled(switchesOf(scope, 'tools', tool), context, scope.logger))) return false;
  return !(await isToolUnknownTo(scope, tool, ctx));
}
