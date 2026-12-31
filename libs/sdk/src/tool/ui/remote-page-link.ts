import type { ScopeEntry, ToolEntry } from '../../common';
import { remoteServerOf } from '../../resource/resource-precedence';

/** The older `_meta` keys that name a tool's page, next to `ui.resourceUri`. */
const OLDER_PAGE_KEYS = ['ui/resourceUri', 'openai/outputTemplate'];

/** The address of the page a tool names in its `_meta`, if it names an MCP Apps one. */
export function pageAddressOf(meta: Record<string, unknown> | undefined): string | undefined {
  const ui = meta?.['ui'];
  const current: unknown = typeof ui === 'object' && ui !== null ? Reflect.get(ui, 'resourceUri') : undefined;
  return [current, ...OLDER_PAGE_KEYS.map((key) => meta?.[key])].find(
    (uri): uri is string => typeof uri === 'string' && uri.startsWith('ui://'),
  );
}

type AnyToolEntry = Pick<ToolEntry, 'metadata' | 'fullName' | 'record'>;

/** The tools whose page address was left out, so that each is logged once. */
const reportedTools = new WeakSet<object>();

/**
 * The `_meta` a tool declares, as `tools/list` gives it. The tool of a remote server is listed without the address of its
 * page when a widget of this server or another server answers that address, so no client shows its results in their page.
 */
export function listedToolMeta(tool: AnyToolEntry, scope: ScopeEntry): Record<string, unknown> | undefined {
  const meta = { ...tool.metadata._meta };
  const server = remoteServerOf(tool);
  if (server === undefined) return meta;
  const ui = typeof meta['ui'] === 'object' && meta['ui'] !== null ? { ...meta['ui'] } : {};
  const { resourceUri, ...otherUiFields } = ui as { resourceUri?: unknown };
  const addresses = [resourceUri, ...OLDER_PAGE_KEYS.map((key) => meta[key])];
  const taken = addresses.find((uri) => typeof uri === 'string' && isAnsweredByAnother(uri, server, scope));
  if (taken === undefined) return meta;

  if (!reportedTools.has(tool)) {
    reportedTools.add(tool);
    scope.logger.warn(
      `The remote tool "${tool.fullName}" is listed without its page ${JSON.stringify(taken)}: this server or another ` +
        'remote app answers that address with a page of its own. Give the page another address on one of the servers.',
    );
  }
  for (const key of ['ui', ...OLDER_PAGE_KEYS]) delete meta[key];
  if (Object.keys(otherUiFields).length > 0) meta['ui'] = otherUiFields;
  return Object.keys(meta).length > 0 ? meta : undefined;
}

/** Whether a read of `uri` reaches a widget of this server, or a resource that another server or this one answers. */
function isAnsweredByAnother(uri: string, server: string, scope: ScopeEntry): boolean {
  if (scope.toolUI?.hasWidget(uri)) return true;
  const resource = scope.resources.findResourceForUri(uri)?.instance;
  return resource !== undefined && remoteServerOf(resource) !== server;
}
