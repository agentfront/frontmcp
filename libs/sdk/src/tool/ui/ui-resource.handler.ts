/**
 * UI Resource Handler
 *
 * Handles resources/read requests for ui:// URIs, serving widget HTML
 * from the ToolUIRegistry.
 *
 * Supported URI format:
 * - ui://widget/{toolName}.html - Static widget HTML (pre-compiled at startup)
 *
 * The static widget is registered at server startup for tools with
 * `servingMode: 'static'`. The widget HTML includes the FrontMCP Bridge
 * which reads tool output from the platform context at runtime. A widget
 * served from a URL (`'direct-url'`, `'custom-url'`) gets a page that frames that URL.
 *
 * @example
 * ```typescript
 * // Client requests widget HTML (OpenAI discovery)
 * const result = await client.readResource({
 *   uri: 'ui://widget/get_weather.html'
 * });
 *
 * // Returns pre-compiled widget with FrontMCP Bridge
 * // Widget reads tool output from window.openai.toolOutput at runtime
 * ```
 */

import type { ReadResourceResult } from '@frontmcp/protocol';
import { createDefaultBaseTemplate } from '@frontmcp/uipack/adapters';
import { MCP_APPS_DISPLAY_MODES } from '@frontmcp/uipack/bridge-runtime';
import { buildUrlWidgetShell, widgetUrlOrigin } from '@frontmcp/uipack/shell';
import { trimTrailing } from '@frontmcp/utils';

import type { AIPlatformType } from '../../notification/notification.service';
import { getUIResourceMimeType } from './ui-render';
import { isUIResourceUri, parseWidgetUri, type ToolUIRegistry, type UIResourceMeta } from './ui-shared';
import type { WidgetUrlSource } from './widget-serving';

/** The display modes ChatGPT has, in its own `_meta['openai/ui']`. */
const CHATGPT_DISPLAY_MODES = ['inline', 'fullscreen'];

/**
 * Result of handling a UI resource request
 */
export interface UIResourceHandleResult {
  /** Whether the URI was handled */
  handled: boolean;
  /** The resource result if handled successfully */
  result?: ReadResourceResult;
  /** Error message if handling failed */
  error?: string;
}

/**
 * Options for handling a UI resource read request
 */
export interface HandleUIResourceOptions {
  /** The UI resource URI */
  uri: string;
  /** The ToolUIRegistry containing cached HTML */
  registry: ToolUIRegistry;
  /** Platform type of the connected client */
  platformType?: AIPlatformType;
  /** The server's public base URL for this request, which a `'direct-url'` widget's URL starts with */
  serverUrl?: string;
}

/**
 * Generate a placeholder widget HTML that reads from window.openai.toolOutput.
 *
 * Delegates to @frontmcp/uipack's createDefaultBaseTemplate which provides:
 * - Tailwind CSS with @theme configuration
 * - Platform polyfills (callTool, detectMcpSession, getToolOutput)
 * - Polling for toolOutput injection
 * - Default JSON renderer (data-type-specific renderers are in @frontmcp/uipack)
 *
 * This is returned when the static widget URI is fetched before the tool is called.
 * OpenAI caches this HTML, so it must be dynamic (read toolOutput at runtime).
 *
 * @param toolName - The name of the tool
 * @returns HTML string with a dynamic widget that renders toolOutput
 */
function generatePlaceholderWidget(toolName: string, serverName?: string): string {
  return createDefaultBaseTemplate({ toolName, serverName });
}

/**
 * The page a tool's widget is: the one compiled at startup, or a placeholder that reads the
 * host's result at runtime when none was. Neither holds a call's data.
 */
export function widgetPageOf(registry: ToolUIRegistry, toolName: string): string {
  return registry.getStaticWidget(toolName) ?? generatePlaceholderWidget(toolName, registry.serverName);
}

/**
 * Build the `_meta` payload to attach to the widget resource's `contents[]`
 * item: the MCP Apps `_meta.ui` fields and their OpenAI Apps SDK `openai/widget*`
 * aliases. Returns `undefined` when nothing was configured so the caller can
 * omit `_meta` entirely.
 *
 * Issue #455: MCP Apps hosts (Claude in particular) only honor CSP declared
 * on the UI resource (i.e. the `resources/read` content item's `_meta`), not
 * on the tool's `_meta.ui.csp`. Emitting CSP here is what makes
 * `ui.csp.connectDomains` / `ui.csp.resourceDomains` actually take effect.
 * `_meta.ui.csp` uses the MCP Apps `McpUiResourceCsp` keys (camelCase), and
 * `_meta['openai/widgetCSP']` the OpenAI Apps SDK's snake_case keys.
 */
function buildResourceMetaForWidget(
  registry: ToolUIRegistry,
  toolName: string,
  frameOrigin?: string,
): Record<string, unknown> | undefined {
  const configured = registry.getResourceMeta(toolName);
  const meta = frameOrigin ? { ...configured, csp: withFrameOrigin(configured?.csp, frameOrigin) } : configured;
  if (!meta) return undefined;
  const ui: Record<string, unknown> = {};
  if (meta.csp) {
    ui['csp'] = toMcpAppsCsp(meta.csp);
  }
  if (meta.permissions !== undefined) {
    ui['permissions'] = meta.permissions;
  }
  if (meta.prefersBorder !== undefined) ui['prefersBorder'] = meta.prefersBorder;
  if (meta.domain !== undefined) ui['domain'] = meta.domain;
  if (meta.displayMode !== undefined) {
    ui['availableDisplayModes'] = MCP_APPS_DISPLAY_MODES;
    ui['preferredDisplayMode'] = meta.displayMode;
  }
  // Emit BOTH the nested form (`_meta.ui.csp` — what MCP Apps spec docs use)
  // and the slash form (`_meta['ui/csp']` — what the broader FrontMCP `_meta`
  // convention uses) so hosts on either side resolve it. They're cheap.
  const out: Record<string, unknown> = Object.keys(ui).length > 0 ? { ui } : {};
  if (meta.csp) {
    out['ui/csp'] = ui['csp'];
    out['openai/widgetCSP'] = toOpenAiWidgetCsp(meta.csp);
  }
  if (ui['permissions'] !== undefined) out['ui/permissions'] = ui['permissions'];
  if (meta.prefersBorder !== undefined) out['openai/widgetPrefersBorder'] = meta.prefersBorder;
  if (meta.domain !== undefined) out['openai/widgetDomain'] = meta.domain;
  if (meta.description !== undefined) out['openai/widgetDescription'] = meta.description;
  if (meta.displayMode !== undefined && meta.displayMode !== 'pip') {
    out['openai/ui'] = { availableDisplayModes: CHATGPT_DISPLAY_MODES, preferredDisplayMode: meta.displayMode };
  }
  return out;
}

/**
 * A URL-served widget's CSP: the tool's `ui.csp` with the widget URL's origin allowed as a frame
 * (`frameDomains`), and empty connect and resource lists where the tool declares none.
 */
function withFrameOrigin(
  csp: UIResourceMeta['csp'] | undefined,
  frameOrigin: string,
): NonNullable<UIResourceMeta['csp']> {
  const frameDomains = [...new Set([...(csp?.frameDomains ?? []), frameOrigin])];
  return { connectDomains: [], resourceDomains: [], ...csp, frameDomains };
}

/**
 * The OpenAI Apps SDK `openai/widgetCSP` shape: `connect_domains` / `resource_domains` /
 * `frame_domains` in place of the user-facing camelCase keys. Any other key the caller passed
 * goes through unchanged.
 */
function toOpenAiWidgetCsp(csp: NonNullable<UIResourceMeta['csp']>): Record<string, unknown> {
  const { connectDomains, resourceDomains, frameDomains, ...otherKeys } = csp as NonNullable<UIResourceMeta['csp']> &
    Record<string, unknown>;
  const openAiCsp: Record<string, unknown> = { ...otherKeys };
  if (connectDomains !== undefined) openAiCsp['connect_domains'] = connectDomains;
  if (resourceDomains !== undefined) openAiCsp['resource_domains'] = resourceDomains;
  if (frameDomains !== undefined) openAiCsp['frame_domains'] = frameDomains;
  return openAiCsp;
}

/**
 * The MCP Apps `McpUiResourceCsp` shape (`connectDomains` / `resourceDomains`, as spec hosts read
 * it), plus the snake_case keys FrontMCP sent there from 1.4 (#455), so a host that adapted to those
 * keeps working; spec hosts ignore keys they do not know.
 */
function toMcpAppsCsp(csp: NonNullable<UIResourceMeta['csp']>): Record<string, unknown> {
  return { ...toOpenAiWidgetCsp(csp), ...csp };
}

/**
 * Handle a UI resource read request
 *
 * @param uri - The UI resource URI
 * @param registry - The ToolUIRegistry containing cached HTML
 * @param platformType - Optional platform type for dynamic MIME type selection
 * @returns Handle result with content or error
 */
export function handleUIResourceRead(
  uri: string,
  registry: ToolUIRegistry,
  platformType?: AIPlatformType,
  serverUrl?: string,
): UIResourceHandleResult {
  // Check if this is a UI resource URI
  if (!isUIResourceUri(uri)) {
    return { handled: false };
  }

  // Get the platform-appropriate MIME type
  const mimeType = getUIResourceMimeType(platformType);

  // A custom `ui.resourceUri` is advertised verbatim by tools/list, so resolve it back to its tool.
  // Otherwise the standard `ui://widget/{toolName}.html` form.
  const customTool = registry.resolveCustomUri(uri);
  const parsed = customTool ? { toolName: customTool } : parseWidgetUri(uri);
  // The full name `owner.name` tools/list advertises for a tool whose name another app shares
  const widgetParsed = parsed && { toolName: registry.registeredToolName(parsed.toolName) };
  if (widgetParsed) {
    // Only tools that declared a UI have a widget. Anything else is not a resource, rather than
    // a placeholder for a tool that does not exist.
    if (!registry.hasTool(widgetParsed.toolName)) {
      return { handled: true, error: `No UI widget is registered for ${uri}` };
    }

    const widgetUrl = registry.getWidgetUrl(widgetParsed.toolName);
    if (widgetUrl) {
      return readUrlWidgetResource(uri, mimeType, registry, widgetParsed.toolName, widgetUrl, serverUrl);
    }

    // Per-resource `_meta` (CSP / permissions). Claude only honors CSP
    // declared on the resource content item, not on the tool's
    // `_meta.ui.csp` — see issue #455.
    const resourceMeta = buildResourceMetaForWidget(registry, widgetParsed.toolName);

    // The developer's compiled template (includes the FrontMCP Bridge for runtime data access),
    // or, when none was pre-compiled, a placeholder that reads `window.openai.toolOutput` at
    // runtime — OpenAI caches this HTML, so it must not embed data.
    const html = widgetPageOf(registry, widgetParsed.toolName);

    return {
      handled: true,
      result: {
        contents: [
          {
            uri,
            mimeType,
            text: html,
            ...(resourceMeta ? { _meta: resourceMeta } : {}),
          },
        ],
      },
    };
  }

  // Unknown UI resource URI format
  return {
    handled: true,
    error: `Invalid UI resource URI format: ${uri}. Expected: ui://widget/{toolName}.html`,
  };
}

/**
 * The resource of a widget served from a URL: a page that frames the URL, with the URL's origin
 * allowed as a frame in the resource's CSP.
 */
function readUrlWidgetResource(
  uri: string,
  mimeType: string,
  registry: ToolUIRegistry,
  toolName: string,
  source: WidgetUrlSource,
  serverUrl: string | undefined,
): UIResourceHandleResult {
  if (source.servingMode === 'direct-url' && !serverUrl) {
    return {
      handled: true,
      error:
        `The widget of tool "${toolName}" is served from the server's route ${source.path}, and this read did not ` +
        "come over HTTP, so its URL is unknown: set FRONTMCP_PUBLIC_URL to the server's public origin.",
    };
  }
  const url = source.servingMode === 'custom-url' ? source.url : `${trimTrailing(serverUrl ?? '', '/')}${source.path}`;
  let origin: string;
  try {
    origin = widgetUrlOrigin(url);
  } catch {
    return { handled: true, error: `The widget URL of tool "${toolName}" is not a valid http(s) URL` };
  }
  const resourceMeta = buildResourceMetaForWidget(registry, toolName, origin);
  return {
    handled: true,
    result: {
      contents: [
        {
          uri,
          mimeType,
          text: buildUrlWidgetShell({ url, title: toolName, sandboxed: source.servingMode === 'direct-url' }),
          ...(resourceMeta ? { _meta: resourceMeta } : {}),
        },
      ],
    },
  };
}

/**
 * Options for creating a UI resource handler
 */
export interface UIResourceHandlerOptions {
  /** ToolUIRegistry instance */
  registry: ToolUIRegistry;
  /** Optional custom error handler */
  onError?: (error: string, uri: string) => void;
}

/**
 * Create a UI resource handler function
 *
 * @param options - Handler options
 * @returns Handler function that can be used in the read-resource flow
 */
export function createUIResourceHandler(options: UIResourceHandlerOptions) {
  const { registry, onError } = options;

  return function handleUIResource(uri: string): UIResourceHandleResult {
    const result = handleUIResourceRead(uri, registry);

    if (result.handled && result.error && onError) {
      onError(result.error, uri);
    }

    return result;
  };
}
