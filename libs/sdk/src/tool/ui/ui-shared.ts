/**
 * Shared UI utilities and types
 *
 * Internal module to avoid circular imports between index.ts and ui-resource.handler.ts.
 */

import type { RenderToolTemplateOptions } from '@frontmcp/uipack/adapters';
import type { ImportResolver } from '@frontmcp/uipack/resolver';
import type { EntryAvailability } from '@frontmcp/utils';

import { isOfferedOnSurface, surfacesOverlap } from '../../common/availability/availability.utils';
import type { ScopeEntry } from '../../common/entries/scope.entry';
import type { ToolEntry } from '../../common/entries/tool.entry';
import { resolveToolVisibility, type ToolVisibility } from '../../common/metadata/tool.metadata';
import { InternalMcpError } from '../../errors/mcp.error';
import { ToolUiConfigurationError } from '../../errors/tool-ui.errors';
import { detectUIType, warnIfComponentReference } from './template-detection';
import type { WidgetUrlSource } from './widget-serving';

/** The `tools/call` `_meta` key a widget's bridge sets on its own calls, as `@frontmcp/uipack/bridge-runtime` names it. */
export const WIDGET_CALL_META_KEY = 'frontmcp/widgetCall';

/** Whether a `tools/call`'s `_meta` marks it as a widget's own call. */
export function isWidgetCall(requestMeta: unknown): boolean {
  return (
    typeof requestMeta === 'object' && requestMeta !== null && Reflect.get(requestMeta, WIDGET_CALL_META_KEY) === true
  );
}

export function hasUIConfig(tool: unknown): boolean {
  if (typeof tool !== 'object' || tool === null) return false;
  const metadata = (tool as Record<string, unknown>)['ui'];
  return metadata !== undefined && metadata !== null;
}

/** The tools a page is looked up among. */
type WidgetTools = Pick<ScopeEntry['tools'], 'getTools'>;

/**
 * The tool with the full name `fullName` that its page belongs to. Versions of a tool for different surfaces share a full name, and
 * with it a page: that of the version clients can call, and of those the most visible one. Versions share no surface,
 * so with `madeFor`, the `availableWhen` of one of them, the others are left out.
 */
export function widgetToolOf(tools: WidgetTools, fullName: string, madeFor?: EntryAvailability): ToolEntry | undefined {
  const versions = tools
    .getTools(true)
    .filter((tool) => tool.fullName === fullName && hasUIConfig(tool.metadata))
    .filter((tool) => surfacesOverlap(madeFor, tool.metadata.availableWhen));
  const rankOf = ({ metadata }: ToolEntry): number =>
    (isOfferedOnSurface(metadata.availableWhen, 'mcp') ? 0 : VISIBILITIES.length) +
    VISIBILITIES.indexOf(resolveToolVisibility(metadata));
  return versions.sort((first, second) => rankOf(first) - rankOf(second))[0];
}

const VISIBILITIES: readonly ToolVisibility[] = ['public', 'hidden', 'internal'];

type UIRenderer = typeof import('./ui-render.js');

// ============================================
// ToolUIRegistry
// ============================================

/** Server-wide rendering defaults for {@link ToolUIRegistry}. */
export interface ToolUIRegistryOptions {
  /** Default for `ui.escapeStringResults` on tools that leave it unset. */
  escapeStringResults?: boolean;
  /** Receives the one-time string-result notice. Defaults to `console`. */
  logger?: RenderToolTemplateOptions['logger'];
  /** The server's `info.name`, with which a widget keeps its saved state apart from that of other servers. */
  serverName?: string;
}

/** Per-tool resource metadata attached to `ui://widget/{tool}.html` content reads. */
export interface UIResourceMeta {
  /**
   * CSP directives the host should apply to the widget iframe. Emitted on
   * the resource content item's `_meta` so MCP Apps hosts (Claude) actually
   * honor it — `_meta.ui.csp` on the tool is ignored (#455).
   */
  csp?: { connectDomains?: string[]; resourceDomains?: string[]; frameDomains?: string[] };
  /**
   * MCP Apps permissions (future-compatibility slot — currently sourced from
   * `uiConfig.permissions` if present so it round-trips to the resource).
   */
  permissions?: unknown;
  /** `ui.prefersBorder`: whether the host should draw a border around the widget. */
  prefersBorder?: boolean;
  /** `ui.sandboxDomain`: the dedicated origin the host should load the widget from. */
  domain?: string;
  /** `ui.widgetDescription`: what the widget shows, for the model (OpenAI Apps SDK). */
  description?: string;
  /** `ui.displayMode`: how the host should first show the widget. */
  displayMode?: 'inline' | 'fullscreen' | 'pip';
}

/**
 * Tool UI Registry — manages compiled widgets and rendering.
 *
 * `widgets` holds only HTML compiled at startup, without any caller's data, because
 * `resources/read ui://widget/{tool}.html` serves it to every caller. Per-call renders embed
 * that caller's input and output, so they are returned to the caller and never stored here.
 */
export class ToolUIRegistry {
  private widgets = new Map<string, string>();
  private manifests = new Map<string, Record<string, unknown>>();
  private resourceMeta = new Map<string, UIResourceMeta>();
  private uiTools = new Set<string>();
  private ownerNames = new Map<string, string>();
  private ownerAvailability = new Map<string, EntryAvailability | undefined>();
  private customUris = new Map<string, string>();
  private listedNames = new Map<string, string>();
  private widgetUrls = new Map<string, WidgetUrlSource>();
  private resolver?: ImportResolver;
  private readonly options: ToolUIRegistryOptions;
  private renderer?: UIRenderer;

  constructor(resolver?: ImportResolver, options: ToolUIRegistryOptions = {}) {
    this.resolver = resolver;
    this.options = options;
  }

  get serverName(): string | undefined {
    return this.options.serverName;
  }

  /** Tool-level `ui.escapeStringResults` wins over the server-wide default. */
  private stringResultOptions(
    uiConfig: Record<string, unknown> | undefined,
  ): Pick<RenderToolTemplateOptions, 'escapeStringResults' | 'logger' | 'serverName'> {
    const toolSetting = uiConfig?.['escapeStringResults'];
    return {
      escapeStringResults: typeof toolSetting === 'boolean' ? toolSetting : this.options.escapeStringResults,
      logger: this.options.logger,
      serverName: this.options.serverName,
    };
  }

  /**
   * Record that `toolName` has a UI, and the custom `ui.resourceUri` it advertises (if any).
   * `tools/list` advertises that URI verbatim, so `resources/read` must resolve it back to the
   * tool; and only registered tools may be served a placeholder widget.
   */
  registerTool(
    toolName: string,
    resourceUri?: string,
    listedNames: readonly string[] = [],
    fullName = toolName,
    availableWhen?: EntryAvailability,
  ): void {
    this.uiTools.add(toolName);
    this.ownerNames.set(toolName, fullName);
    this.ownerAvailability.set(toolName, availableWhen);
    if (resourceUri) this.customUris.set(resourceUri, toolName);
    for (const listedName of listedNames) if (listedName !== toolName) this.listedNames.set(listedName, toolName);
  }

  /** The name `toolName`'s widget is kept under, for any name the tool is read by (`billing.report` → `report`). */
  registeredToolName(toolName: string): string {
    return this.listedNames.get(toolName) ?? toolName;
  }

  /** The full name of the tool that the page kept under `toolName` was made for at startup. */
  ownerNameOf(toolName: string): string | undefined {
    return this.ownerNames.get(toolName);
  }

  /** The `availableWhen` of the tool that the page kept under `toolName` was made for at startup. */
  ownerAvailabilityOf(toolName: string): EntryAvailability | undefined {
    return this.ownerAvailability.get(toolName);
  }

  /** Loads the rendering machinery (`@frontmcp/uipack`) once a tool with a UI needs it; only rendering needs it. */
  async load(): Promise<void> {
    this.renderer ??= await import('./ui-render.js');
  }

  private get loadedRenderer(): UIRenderer {
    if (!this.renderer) {
      throw new InternalMcpError('The tool UI renderer is used before ToolUIRegistry.load()', 'TOOL_UI_NOT_LOADED');
    }
    return this.renderer;
  }

  /**
   * Warn at startup when a tool's `ui.template` is a React component reference it cannot bundle,
   * unless `ui.uiType: 'react'` renders it on the server.
   */
  checkTemplate(toolName: string, template: unknown, uiType?: unknown): void {
    if (uiType === 'react') return;
    // Once loaded, the renderer's own check shares its once-per-tool memory with the warning a render gives
    const warnIfComponent = this.renderer?.warnIfComponentReference ?? warnIfComponentReference;
    warnIfComponent(toolName, template, this.options.logger ?? console);
  }

  /**
   * Refuse, at startup, a tool whose `ui` sets a rendering option its template cannot take.
   *
   * @throws ToolUiConfigurationError naming the tool and each option
   */
  async checkRenderOptions(toolName: string, uiConfig: Record<string, unknown> | undefined): Promise<void> {
    if (!uiConfig) return;
    await this.load();
    const { describeRenderOptionProblems, prepareRenderOptions } = this.loadedRenderer;
    const template = uiConfig['template'];
    const problems = describeRenderOptionProblems(template, renderOptions(uiConfig));
    if (problems.length > 0) throw new ToolUiConfigurationError(toolName, problems);
    try {
      await prepareRenderOptions(template, renderOptions(uiConfig));
    } catch (error) {
      throw new ToolUiConfigurationError(toolName, [error instanceof Error ? error.message : String(error)]);
    }
  }

  /** Record that `toolName`'s widget page loads from a URL, which its `ui://` resource frames. */
  registerWidgetUrl(toolName: string, source: WidgetUrlSource): void {
    this.widgetUrls.set(toolName, source);
  }

  /** Where `toolName`'s widget page loads from, when it is served from a URL. */
  getWidgetUrl(toolName: string): WidgetUrlSource | undefined {
    return this.widgetUrls.get(toolName);
  }

  /** The `'direct-url'` widgets: each tool and the server route its page is served on. */
  widgetRoutes(): Array<{ toolName: string; path: string }> {
    return [...this.widgetUrls].flatMap(([toolName, source]) =>
      source.servingMode === 'direct-url' ? [{ toolName, path: source.path }] : [],
    );
  }

  /** The tool that advertised `uri` as its custom `ui.resourceUri`. */
  resolveCustomUri(uri: string): string | undefined {
    return this.customUris.get(uri);
  }

  /** Whether only a tool's widget answers `uri`: the `ui://widget/` namespace or a tool's custom `ui.resourceUri`. */
  holdsWidgetUri(uri: string): boolean {
    return isStaticWidgetUri(uri) || this.customUris.has(uri);
  }

  /** The name of the tool whose widget `uri` names: by its custom `ui.resourceUri`, else the `ui://widget/` form. */
  widgetToolName(uri: string): string | undefined {
    const toolName = this.resolveCustomUri(uri) ?? parseWidgetUri(uri)?.toolName;
    return toolName === undefined ? undefined : this.registeredToolName(toolName);
  }

  /** Whether `uri` names the widget of a tool that declared a UI. */
  hasWidget(uri: string): boolean {
    const toolName = this.widgetToolName(uri);
    return toolName !== undefined && this.hasTool(toolName);
  }

  /** Whether `name`, or a name `tools/list` gives the tool (its full name `owner.name`), is a tool with a UI. */
  hasTool(name: string): boolean {
    const known = (n: string) => this.uiTools.has(n) || this.widgets.has(n) || this.resourceMeta.has(n);
    return known(name) || known(this.registeredToolName(name));
  }

  getStaticWidget(name: string): string | undefined {
    return this.widgets.get(name);
  }

  hasAny(): boolean {
    return this.widgets.size > 0;
  }

  getManifest(toolName: string): Record<string, unknown> | undefined {
    return this.manifests.get(this.registeredToolName(toolName));
  }

  /**
   * Per-tool resource metadata for the `ui://widget/{tool}.html` content read.
   * Returns `undefined` when nothing was configured — the handler should
   * omit `_meta` entirely in that case so MCP clients don't see an empty
   * object.
   */
  getResourceMeta(toolName: string): UIResourceMeta | undefined {
    return this.resourceMeta.get(toolName);
  }

  /** How the template renders: as `ui.uiType` says, as MDX for a string with `ui.mdxComponents`, else as detected. */
  detectUIType(template: unknown, uiConfig?: { mdxComponents?: unknown; uiType?: unknown }): string {
    if (typeof uiConfig?.uiType === 'string' && uiConfig.uiType !== 'auto') return uiConfig.uiType;
    if (typeof template === 'string' && uiConfig?.mdxComponents) return 'mdx';
    return detectUIType(template);
  }

  async compileStaticWidgetAsync(options: Record<string, unknown>): Promise<void> {
    const toolName = options['toolName'] as string;
    const template = options['template'];
    // A widget compiled at startup has no call's data: the page injects none (the globals are
    // null), so the bridge waits for the host's (e.g. `window.openai.toolOutput`) instead of
    // taking a placeholder `{}` for the result. Template functions still get `{}` (#681).
    const input = options['input'];
    const output = options['output'];
    const uiConfig = options['uiConfig'] as Record<string, unknown> | undefined;
    // Prefer ui.resourceMode (configured by the user); fall back to a top-level
    // override on options so tests / programmatic callers can pass it directly.
    const resourceMode = (uiConfig?.['resourceMode'] ?? options['resourceMode']) as 'cdn' | 'inline' | undefined;

    if (!toolName) return;

    // Persist per-tool resource metadata (CSP / permissions) BEFORE render so
    // `handleUIResourceRead` returns the right `_meta.ui.csp` even if the
    // render fails (graceful degradation) and on re-compile when the user
    // removes a previously-set csp/permissions field (we explicitly delete in
    // that case so stale meta doesn't leak forward). Claude only honors CSP
    // declared on the resource, not on the tool — #455. It also runs when
    // there is no template to render yet (inline tools compile their shell
    // without one), so the widget resource carries its `_meta` from startup.
    this.updateResourceMetaFromConfig(toolName, uiConfig);

    if (!template) return;

    await this.load();
    const { renderToolTemplate, extractSizing, pageCsp } = this.loadedRenderer;
    const result = renderToolTemplate({
      toolName,
      input,
      output,
      template,
      resolver: this.resolver,
      resourceMode,
      sizing: extractSizing(uiConfig),
      displayMode: uiConfig?.['displayMode'] as RenderToolTemplateOptions['displayMode'],
      csp: pageCsp(uiConfig),
      ...this.stringResultOptions(uiConfig),
      ...renderOptions(uiConfig),
    });

    this.widgets.set(toolName, result.html);
    this.manifests.set(toolName, {
      uiType: result.uiType,
      hash: result.hash,
      size: result.size,
    });
  }

  /** `ui.csp`, with the hosts the page loads React from under `resourceMode: 'cdn'`, since a host blocks any it isn't told. */
  private withScriptHosts(uiConfig: Record<string, unknown> | undefined): UIResourceMeta['csp'] | undefined {
    const csp = uiConfig?.['csp'] as UIResourceMeta['csp'] | undefined;
    const file = (uiConfig?.['template'] as { file?: unknown } | undefined)?.file;
    const loadsScripts = uiConfig?.['resourceMode'] === 'cdn' && /\.(tsx|jsx)$/i.test(String(file));
    if (!loadsScripts) return csp;
    const overrides = (this.resolver as { overrides?: Record<string, string> } | undefined)?.overrides ?? {};
    const scriptHosts = ['https://esm.sh', ...Object.values(overrides)]
      .filter((url) => URL.canParse(url))
      .map((url) => new URL(url).origin);
    return { ...csp, resourceDomains: [...new Set([...(csp?.resourceDomains ?? []), ...scriptHosts])] };
  }

  /**
   * Sync `resourceMeta[toolName]` to the current `uiConfig`. Called before
   * every render so the entry stays consistent with the latest decorator
   * state, including the case where a user removes a previously-set
   * `ui.csp` / `ui.permissions` field on re-compile, and at startup for a
   * `'custom-url'` widget, which FrontMCP doesn't render.
   */
  updateResourceMetaFromConfig(toolName: string, uiConfig: Record<string, unknown> | undefined): void {
    const resourceMeta: UIResourceMeta = {
      csp: this.withScriptHosts(uiConfig),
      displayMode: uiConfig?.['displayMode'] as UIResourceMeta['displayMode'],
      permissions: uiConfig?.['permissions'],
      prefersBorder: uiConfig?.['prefersBorder'] as boolean | undefined,
      domain: uiConfig?.['sandboxDomain'] as string | undefined,
      description: uiConfig?.['widgetDescription'] as string | undefined,
    };
    if (Object.values(resourceMeta).some((value) => value !== undefined)) {
      this.resourceMeta.set(toolName, resourceMeta);
    } else {
      this.resourceMeta.delete(toolName);
    }
  }

  /** The page of a widget that is rendered for each call, which holds no call's data and shows the page a call brings. */
  async compileCallPageShell(toolName: string, uiConfig: Record<string, unknown>): Promise<void> {
    this.updateResourceMetaFromConfig(toolName, uiConfig);
    await this.load();
    const { extractSizing, pageCsp, renderCallPageShell } = this.loadedRenderer;
    const page = renderCallPageShell({
      toolName,
      serverName: this.options.serverName,
      resolver: this.resolver,
      csp: pageCsp(uiConfig),
      sizing: extractSizing(uiConfig),
    });
    this.widgets.set(toolName, page);
  }

  /**
   * Render a tool call's widget for the caller that made the call.
   *
   * The HTML is returned in `meta['ui/html']` only. It is not added to `widgets`: that map
   * backs `resources/read`, which any caller can issue, so storing a render there handed one
   * caller's data to the next reader (GHSA-rhr9-vhpf-jqp7).
   */
  async renderAndRegisterAsync(options: Record<string, unknown>): Promise<{ meta: Record<string, unknown> }> {
    const toolName = options['toolName'] as string;
    const uiConfig = options['uiConfig'] as Record<string, unknown> | undefined;
    const template = uiConfig?.['template'];
    const input = options['input'] ?? {};
    const output = options['output'] ?? {};
    const resourceMode = uiConfig?.['resourceMode'] as 'cdn' | 'inline' | undefined;

    if (!toolName || !template) {
      return { meta: {} };
    }

    // Sync resource meta BEFORE render so a render-time failure (graceful
    // degradation) still leaves `_meta.ui.csp` consistent with the current
    // config — same reasoning as compileStaticWidgetAsync. A tool that shares
    // the page of another one leaves the meta of that page alone.
    if (options['ownsPage'] !== false) this.updateResourceMetaFromConfig(toolName, uiConfig);

    await this.load();
    const { renderToolTemplate, extractSizing, pageCsp } = this.loadedRenderer;
    const result = renderToolTemplate({
      toolName,
      input,
      output,
      template,
      resolver: this.resolver,
      resourceMode,
      sizing: extractSizing(uiConfig),
      displayMode: uiConfig?.['displayMode'] as RenderToolTemplateOptions['displayMode'],
      csp: pageCsp(uiConfig),
      ...this.stringResultOptions(uiConfig),
      ...renderOptions(uiConfig),
    });

    return { meta: result.meta };
  }
}

/** A tool's `ui` rendering options, as `renderToolTemplate` takes them. */
function renderOptions(
  uiConfig: Record<string, unknown> | undefined,
): Pick<
  RenderToolTemplateOptions,
  'contentSecurity' | 'markdown' | 'mdxComponents' | 'uiType' | 'hydrate' | 'bundleOptions'
> {
  const runtimeOptions = uiConfig?.['runtimeOptions'] as
    { markdown?: RenderToolTemplateOptions['markdown']; hydrate?: boolean } | undefined;
  return {
    contentSecurity: uiConfig?.['contentSecurity'] as RenderToolTemplateOptions['contentSecurity'],
    markdown: runtimeOptions?.markdown,
    mdxComponents: uiConfig?.['mdxComponents'] as RenderToolTemplateOptions['mdxComponents'],
    uiType: uiConfig?.['uiType'] as RenderToolTemplateOptions['uiType'],
    hydrate: (uiConfig?.['hydrate'] as boolean | undefined) ?? runtimeOptions?.hydrate,
    bundleOptions: uiConfig?.['fileBundleOptions'] as RenderToolTemplateOptions['bundleOptions'],
  };
}

// ============================================
// URI Utilities
// ============================================

export const UI_RESOURCE_SCHEME = 'ui';

export function isUIResourceUri(uri: string): boolean {
  return uri.startsWith('ui://');
}

export function isStaticWidgetUri(uri: string): boolean {
  return uri.startsWith('ui://widget/');
}

export interface ParsedWidgetUri {
  toolName: string;
  extension: string;
}

/**
 * Tool names a widget URI may name, and the extensions it may ask for.
 *
 * SECURITY (GHSA-xp6r-ggxc-j7q8): this used to be `([^.]+)\.(\w+)`, which accepted anything
 * without a dot — tags, quotes, angle brackets. An unregistered name falls through to the
 * generated placeholder widget, so a crafted `resources/read` URI reflected arbitrary markup
 * into the returned document. The template escapes its input now, which is the fix that
 * actually closes it; this narrower pattern is the second line, keeping HTML metacharacters
 * out of the value in the first place.
 *
 * `tools/list` advertises the name percent-encoded (a 2.0 name, `app.tool`, needs no escape), so the
 * segment may carry `%` escapes. They are decoded first and the decoded name is checked against
 * the tool-name charset: the MCP characters (letters, digits, `_ - . /`) plus the `:` of
 * app-qualified names and `@`. An escape that decodes to anything else is rejected.
 */
const WIDGET_URI_PATTERN = /^ui:\/\/widget\/([A-Za-z0-9_.:@%/-]+)\.(html|js|css)$/;
const WIDGET_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:@/-]+$/;

export function parseWidgetUri(uri: string): ParsedWidgetUri | null {
  const match = uri.match(WIDGET_URI_PATTERN);
  if (!match) return null;
  const toolName = decodeWidgetToolName(match[1]);
  if (toolName === null || !WIDGET_TOOL_NAME_PATTERN.test(toolName)) return null;
  return { toolName, extension: match[2] };
}

function decodeWidgetToolName(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function buildStaticWidgetUri(toolName: string): string {
  return `ui://widget/${encodeURIComponent(toolName)}.html`;
}
