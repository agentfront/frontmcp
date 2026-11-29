import type { FrontMcpLogger } from '../../common/interfaces/logger.interface';
import { lookupTool, type ToolLookupScope } from '../../common/utils/tool-lookup.utils';
import type { FrontMcpContext } from '../../context/frontmcp-context';
import { isEntryEnabled, switchesOf, type SwitchesScope } from '../../surface/entry-enabled';
import type { ToolUIRegistry } from './ui-shared';

/** Whether the tool whose widget `uri` names is on for this request; true when no tool has that name. */
export async function isWidgetToolEnabled(
  scope: ToolLookupScope & SwitchesScope,
  registry: Pick<ToolUIRegistry, 'widgetToolName'>,
  uri: string,
  context: FrontMcpContext | undefined,
  logger?: Pick<FrontMcpLogger, 'warn'>,
): Promise<boolean> {
  const toolName = registry.widgetToolName(uri);
  const tool = toolName === undefined ? undefined : lookupTool(scope, toolName);
  return tool === undefined || isEntryEnabled(switchesOf(scope, 'tools', tool), context, logger);
}
