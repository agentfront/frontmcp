import type { AuthoritiesMetadata } from '@frontmcp/auth';

import { callSurfaceOf, isOfferedOnSurface } from '../../common/availability';
import type { ScopeEntry } from '../../common/entries/scope.entry';
import type { ToolEntry } from '../../common/entries/tool.entry';
import { resolveToolVisibility } from '../../common/metadata/tool.metadata';
import { lookupTool } from '../../common/utils/tool-lookup.utils';
import type { FrontMcpContext } from '../../context/frontmcp-context';
import { isRemoteResource } from '../../resource/resource-precedence';
import { isRefusedForAnyArguments, unknownObject } from '../../surface/entry-authorized';
import { isEntryEnabled, switchesOf } from '../../surface/entry-enabled';
import { widgetToolOf, type ToolUIRegistry } from './ui-shared';

/** A widget page, and the tool whose rules say who reads it: none for a page that the host registered itself. */
export interface ServedWidget {
  pageName: string;
  tool?: ToolEntry;
}

/** Whether a remote server answers a `ui://widget/` address that no tool of this server has. */
export function isRemotePage(scope: ScopeEntry, uri: string): boolean {
  if (scope.toolUI?.hasWidget(uri)) return false;
  const resource = scope.resources.findResourceForUri(uri)?.instance;
  return resource !== undefined && isRemoteResource(resource);
}

/** The page `uri` names for the caller of `ctx`, or `undefined` where there is none, or the caller may not see its tool. */
export async function findServedWidget(
  scope: ScopeEntry,
  uri: string,
  ctx: unknown,
  context: FrontMcpContext | undefined,
): Promise<ServedWidget | undefined> {
  const registry = scope.toolUI;
  const name = registry?.widgetToolName(uri);
  if (!registry || name === undefined) return undefined;
  for (const { pageName, tool } of pagesNamed(scope, registry, name)) {
    if (!tool && registry.pagesOf(name).length === 0 && registry.hasWidget(uri)) return { pageName };
    if (tool && (await isToolOpenTo(scope, tool, ctx, context))) return { pageName, tool };
  }
  return undefined;
}

/**
 * The pages `name` stands for. One made at startup only ever follows the tool it was made for, so it has none once that
 * tool is gone; the page of a tool that came later follows the tool of its name.
 */
function pagesNamed(
  scope: ScopeEntry,
  registry: Pick<ToolUIRegistry, 'pagesOf'>,
  name: string,
): Array<{ pageName: string; tool: ToolEntry | undefined }> {
  const pageNames = registry.pagesOf(name);
  if (pageNames.length === 0) return [{ pageName: name, tool: lookupTool(scope, name) }];
  return pageNames.map((pageName) => ({ pageName, tool: widgetToolOf(scope.tools, pageName) }));
}

async function isToolOpenTo(
  scope: ScopeEntry,
  tool: ToolEntry,
  ctx: unknown,
  context: FrontMcpContext | undefined,
): Promise<boolean> {
  const { metadata } = tool;
  if (resolveToolVisibility(metadata) === 'internal') return false;
  if (!isOfferedOnSurface(metadata.availableWhen, callSurfaceOf(ctx))) return false;
  if (!(await isEntryEnabled(switchesOf(scope, 'tools', tool), context, scope.logger))) return false;

  const { authorities } = metadata as { authorities?: AuthoritiesMetadata };
  if (!authorities) return true;
  const { authoritiesEngine: engine, authoritiesContextBuilder: contextBuilder, logger } = scope;
  if (!engine || !contextBuilder) return false;
  const authInfo = (ctx as { authInfo?: Record<string, unknown> } | undefined)?.authInfo ?? {};
  return !(await isRefusedForAnyArguments(engine, contextBuilder, authorities, authInfo, tool.fullName, logger));
}

/**
 * Whether the page of a `'direct-url'` widget is served on its route: while its tool is there and on. A route has no
 * caller, so the page of a tool whose switch asks about one stays; it holds no call's data.
 */
export async function isWidgetRouteOn(scope: ScopeEntry, pageName: string): Promise<boolean> {
  const tool = widgetToolOf(scope.tools, pageName);
  if (!tool) return false;
  const { value: unknownCaller, wasRead } = unknownObject();
  return (await isEntryEnabled(switchesOf(scope, 'tools', tool), unknownCaller as never)) || wasRead();
}
