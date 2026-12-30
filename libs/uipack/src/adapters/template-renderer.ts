/**
 * Template Renderer
 *
 * Core rendering function that executes templates and wraps results.
 *
 * @packageDocumentation
 */

import { renderComponent } from '../component/renderer';
import type { FileSource } from '../component/types';
import type { ImportResolver } from '../resolver/types';
import { buildShell } from '../shell/builder';
import { createTemplateHelpers, hasSizing } from '../shell/data-injector';
import { sanitizeHtml } from '../shell/sanitize-html';
import { isTrustedHtml } from '../shell/trusted-html';
import type { ShellConfig, WidgetSizing } from '../shell/types';
import type { FileBundleOptions, UIContentSecurity } from '../types/ui-config';
import type { UIType } from '../types/ui-runtime';
import { escapeHtml } from '../utils';
import { loadCodeHighlighter, type CodeHighlighter } from './code-highlight';
import { MCP_APPS_MIME_TYPE } from './constants';
import { detectContentType } from './content-detector';
import { wrapDetectedContent } from './content-renderers';
import { markdownToHtml } from './markdown';
import { renderMdxTemplate } from './mdx';
import { describeRenderOptionProblems, forcedUiType, resolveUiType } from './render-options';
import { renderComponentOnServer } from './server-react';
import { detectUIType } from './type-detector';

/**
 * Options for rendering a tool template.
 */
export interface RenderToolTemplateOptions {
  /** Tool name */
  toolName: string;
  /** The server's name, which keeps the widget's saved state apart from that of other servers' tools */
  serverName?: string;
  /** Tool input */
  input: unknown;
  /** Tool output */
  output: unknown;
  /** The template — FileSource, function, or string */
  template: unknown;
  /** Platform type for rendering decisions */
  platformType?: string;
  /** Optional import resolver with CDN overrides */
  resolver?: ImportResolver;
  /**
   * Resource loading mode. When `'inline'` and the template is a FileSource
   * `.tsx`/`.jsx`, React is bundled into the output (no esm.sh import map)
   * so the widget is fully self-contained — required for hosts that block
   * external script execution like Claude (#454). Default `'cdn'`.
   */
  resourceMode?: 'cdn' | 'inline';
  /**
   * Widget sizing config (preferred/min/max height, aspect-ratio, auto-resize).
   * Drives the static sizing CSS + `window.__mcpWidgetSizing` injection in the
   * shell, and is mirrored onto the returned `meta` as `ui/preferredHeight` etc.
   */
  sizing?: WidgetSizing;
  /** `ui.displayMode`: the display mode the page asks the host for once its bridge connects. */
  displayMode?: ShellConfig['displayMode'];
  /**
   * Extra origins the widget may load from (`resourceDomains`) or call (`connectDomains`), from the
   * tool's `ui.csp`. Merged into the page's own Content-Security-Policy on every template path.
   */
  csp?: { connectDomains?: string[]; resourceDomains?: string[] };
  /**
   * HTML-escape a plain string returned by a template function; results built with
   * `html` / `trustedHtml` stay markup. Unset is the default since 1.9.2: strings are escaped, and a
   * one-time notice per tool is logged when one looked like markup. `true` escapes without the
   * notice; `false` renders strings that look like HTML as markup.
   */
  escapeStringResults?: boolean;
  /** Receives the one-time string-result notice. Defaults to `console`. */
  logger?: { warn: (message: string) => void };
  /**
   * `ui.contentSecurity`: when set, the markup built on the server from the template (an HTML,
   * Markdown or MDX string, a template function's result, a component rendered with
   * `uiType: 'react'`) is sanitized with {@link sanitizeHtml}. Unset, the markup is used as written.
   */
  contentSecurity?: UIContentSecurity;
  /**
   * `ui.runtimeOptions.markdown`, for a Markdown or MDX template: `gfm` adds GitHub-flavored Markdown
   * (tables, task lists, strikethrough, links for bare URLs), and `highlightTheme` highlights fenced
   * code that names its language with highlight.js and puts that theme's stylesheet in the page.
   */
  markdown?: MarkdownRenderOptions;
  /**
   * `ui.mdxComponents`: a string template is MDX, compiled with `@mdx-js/mdx` and rendered on the
   * server with React. Its tags name these components, and its expressions read `input`, `output`
   * and `helpers`.
   */
  mdxComponents?: Record<string, unknown>;
  /**
   * `ui.uiType`: the renderer, instead of the one detected from the template. `'html'` uses a string
   * as written and calls a function as an HTML builder; `'markdown'` converts a string, or a
   * function's string result, from Markdown; `'mdx'` renders a string as MDX; `'react'` renders a
   * component reference on the server, or bundles a `{ file }` widget. `'auto'` (or unset) detects.
   */
  uiType?: UIType;
  /**
   * `ui.hydrate` (or `ui.runtimeOptions.hydrate`): a `{ file }` `.tsx`/`.jsx` widget is rendered on
   * the server into the page, and the page hydrates it instead of rendering it from scratch.
   */
  hydrate?: boolean;
  /** `ui.fileBundleOptions`: how a `{ file }` `.tsx`/`.jsx` widget is bundled. */
  bundleOptions?: FileBundleOptions;
}

/** `ui.runtimeOptions.markdown`. */
export interface MarkdownRenderOptions {
  /** GitHub-flavored Markdown. */
  gfm?: boolean;
  /** A highlight.js theme, such as `'github'` or `'github-dark'`. */
  highlightTheme?: string;
}

/**
 * Result of rendering a tool template.
 */
export interface RenderToolTemplateResult {
  /** The rendered HTML string */
  html: string;
  /** The detected UI type */
  uiType: string;
  /** Content hash */
  hash: string;
  /** Size in bytes */
  size: number;
  /** Platform-specific metadata */
  meta: Record<string, unknown>;
}

function buildCspConfig(resolver?: ImportResolver, extra?: RenderToolTemplateOptions['csp']) {
  const cspResourceDomains = ['https://esm.sh'];
  const cspConnectDomains = ['https://esm.sh'];
  for (const domain of extra?.resourceDomains ?? []) {
    if (!cspResourceDomains.includes(domain)) cspResourceDomains.push(domain);
  }
  for (const domain of extra?.connectDomains ?? []) {
    if (!cspConnectDomains.includes(domain)) cspConnectDomains.push(domain);
  }
  if (resolver && 'overrides' in resolver) {
    const overrides = (resolver as { overrides?: Record<string, string> }).overrides;
    if (overrides) {
      for (const url of Object.values(overrides)) {
        try {
          const origin = new URL(url).origin;
          if (!cspResourceDomains.includes(origin)) cspResourceDomains.push(origin);
          if (!cspConnectDomains.includes(origin)) cspConnectDomains.push(origin);
        } catch {
          // skip invalid URLs
        }
      }
    }
  }
  return { resourceDomains: cspResourceDomains, connectDomains: cspConnectDomains };
}

const STRING_RESULT_DOCS = 'https://frontmcp.dev/learn/your-first-widget';

const noticedStringResultTools = new Set<string>();

function noticeStringResult(toolName: string, logger: { warn: (message: string) => void }): void {
  if (noticedStringResultTools.has(toolName)) return;
  noticedStringResultTools.add(toolName);
  logger.warn(
    `[frontmcp] The UI template of tool "${toolName}" returned a plain string containing markup. ` +
      'Since 1.9.2, FrontMCP HTML-escapes plain string results by default, so it is shown as text. Build the markup with ' +
      'ctx.helpers.html`…` (interpolated values are escaped) or wrap safe markup with ctx.helpers.trustedHtml(). ' +
      'Set ui.escapeStringResults: false to render plain strings as markup, or true to silence this notice. ' +
      `See ${STRING_RESULT_DOCS}`,
  );
}

/** Deepest nesting a structured result is indented to; deeper ones are written compact, as indentation grows with depth. */
const MAX_INDENTED_DEPTH = 20;

/** The deepest nesting of arrays and objects in a JSON text. */
function jsonDepth(json: string): number {
  let depth = 0;
  let deepest = 0;
  let inString = false;
  for (let index = 0; index < json.length; index++) {
    const character = json[index];
    if (inString) {
      if (character === '\\') index++;
      else if (character === '"') inString = false;
    } else if (character === '"') {
      inString = true;
    } else if (character === '[' || character === '{') {
      depth++;
      deepest = Math.max(deepest, depth);
    } else if (character === ']' || character === '}') {
      depth--;
    }
  }
  return deepest;
}

/** A structured result as JSON text, indented unless it is nested deeper than `MAX_INDENTED_DEPTH`. */
function resultJson(value: unknown): string | undefined {
  const compact = JSON.stringify(value);
  if (compact === undefined || jsonDepth(compact) > MAX_INDENTED_DEPTH) return compact;
  return JSON.stringify(value, null, 2);
}

/**
 * Body markup for a template result no content renderer claimed.
 *
 * `TrustedHtml` is the template's own markup. A plain string is escaped unless
 * `escapeStringResults: false` lets one detected as HTML through as markup. Text and serialized
 * values carry tool data, so they are escaped (GHSA-rhr9-vhpf-jqp7).
 */
function renderUnwrappedResult(rawResult: unknown, options: RenderToolTemplateOptions): string {
  if (isTrustedHtml(rawResult)) {
    return String(rawResult);
  }
  if (typeof rawResult !== 'string') {
    return `<pre>${escapeHtml(resultJson(rawResult))}</pre>`;
  }
  const looksLikeMarkup = detectContentType(rawResult) === 'html';
  if (looksLikeMarkup && options.escapeStringResults === false) {
    return rawResult;
  }
  if (looksLikeMarkup && options.escapeStringResults === undefined) {
    noticeStringResult(options.toolName, options.logger ?? console);
  }
  return escapeHtml(rawResult);
}

/** A Markdown or MDX template as HTML, with the `ui.runtimeOptions.markdown` options. */
function convertMarkdown(source: string, options: RenderToolTemplateOptions, mdx: boolean): string {
  const { gfm, highlightTheme } = options.markdown ?? {};
  const highlighter: CodeHighlighter | undefined = highlightTheme ? loadCodeHighlighter(highlightTheme) : undefined;
  const converted = mdx
    ? renderMdxTemplate(source, {
        input: options.input ?? {},
        output: options.output ?? {},
        helpers: createTemplateHelpers(),
        components: options.mdxComponents,
        gfm,
        highlighter,
      })
    : markdownToHtml(source, { gfm, highlight: highlighter?.highlight });
  return highlighter ? `<style>${highlighter.css}</style>\n${converted}` : converted;
}

/** The template's markup, sanitized when the tool sets `ui.contentSecurity`. */
function secureMarkup(markup: string, options: RenderToolTemplateOptions): string {
  return options.contentSecurity === undefined ? markup : sanitizeHtml(markup, options.contentSecurity);
}

/** The tools already warned about, per component, so the warning is given once. */
const warnedComponentReferences = new WeakMap<object, Set<string>>();

function warnComponentReference(template: object, toolName: string, logger: { warn: (message: string) => void }): void {
  const warned = warnedComponentReferences.get(template) ?? new Set<string>();
  if (warned.has(toolName)) return;
  warned.add(toolName);
  warnedComponentReferences.set(template, warned);
  logger.warn(
    `[FrontMCP] Tool "${toolName}": \`ui.template\` is a React component reference, which cannot be bundled ` +
      `(there is no source file to compile), so the widget would render an empty page. ` +
      `Use \`template: { file: './widget.tsx' }\` instead, or set \`ui.uiType: 'react'\` to render it on the server.`,
  );
}

/** Compiled JSX: the automatic runtime's `jsx` / `jsxs` / `jsxDEV` calls (`_`-prefixed too), or `React.createElement`. */
const COMPILED_JSX_PATTERN = /\b(?:React\.createElement|_?jsx(?:s|DEV)?)\)?\s*\(/;

/**
 * Whether a template is certainly a React component, decided without calling it: a memo / forwardRef
 * object, a class, or a capitalized function whose source holds compiled JSX. Anything else (an HTML
 * builder, a function that throws without call data) is left to the render-time check.
 */
function isComponentReference(template: unknown): boolean {
  if (isReactTypedObject(template)) return true;
  if (typeof template !== 'function' || detectUIType(template) !== 'react') return false;
  return isDefinitelyReactComponent(template) || COMPILED_JSX_PATTERN.test(Function.prototype.toString.call(template));
}

/**
 * Warn, once per tool, that `template` is a React component reference the widget cannot bundle.
 * The server calls this while it registers UI tools, so the warning appears at startup (#769).
 *
 * @returns Whether the template is a component reference
 */
export function warnIfComponentReference(
  toolName: string,
  template: unknown,
  logger: { warn: (message: string) => void } = console,
): boolean {
  if (!isComponentReference(template)) return false;
  warnComponentReference(template as object, toolName, logger);
  return true;
}

/** A React element, or the object `React.memo()` / `React.forwardRef()` return. */
function isReactTypedObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && '$$typeof' in value;
}

function isDefinitelyReactComponent(template: unknown): boolean {
  if (typeof template !== 'function') return false;
  const proto = (template as { prototype?: { render?: unknown } }).prototype;
  return (
    typeof proto?.render === 'function' || (template as unknown as Record<string, unknown>)['$$typeof'] !== undefined
  );
}

/**
 * Render a tool template into HTML.
 *
 * Supported template types:
 * - FileSource object `{ file: './widget.tsx' }` — bundled with esbuild, React loaded from esm.sh
 * - HTML template builder function `(ctx) => string | TrustedHtml`
 * - Static HTML/MDX string
 *
 * React function references (`template: MyComponent`) can't be bundled for the page: with
 * `uiType: 'react'` they render on the server to static HTML; otherwise use
 * `template: { file: './my-component.tsx' }`.
 */
export function renderToolTemplate(options: RenderToolTemplateOptions): RenderToolTemplateResult {
  const { toolName, input, output, template, resolver, platformType, sizing } = options;
  const problems = describeRenderOptionProblems(template, options);
  if (problems.length > 0) throw new Error(`Tool "${toolName}": ${problems.join(' ')}`);
  const uiType = resolveUiType(template, options);
  const forced = forcedUiType(options);

  // When the user didn't pick a resourceMode, host-detect: Claude widget
  // iframes block all external script execution (esm.sh, cdnjs — see #447),
  // so `.tsx` / `.jsx` FileSource widgets only render under
  // `resourceMode: 'inline'`. Other hosts (OpenAI Apps SDK, ChatGPT, Cursor,
  // MCP Inspector) accept the smaller CDN-loaded payload. This is the (B)
  // half of #456; the (A) half (`resourceMode: 'inline'` actually inlining
  // React) shipped in #454.
  const isClaude = platformType === 'claude' || platformType === 'claude-code';
  const resourceMode: 'cdn' | 'inline' = options.resourceMode ?? (isClaude ? 'inline' : 'cdn');

  const shellConfig = {
    toolName,
    serverName: options.serverName,
    input,
    output,
    includeBridge: true,
    resolver,
    sizing,
    displayMode: options.displayMode,
    csp: options.csp ? buildCspConfig(resolver, options.csp) : undefined,
  };

  let html: string;
  let hash = '';
  let size = 0;

  if (typeof template === 'object' && template !== null && 'file' in template) {
    // FileSource object — delegate to component renderer.
    // When the user set `resourceMode: 'inline'`, propagate it as `inlineReact`
    // so the bundler inlines React (fix for #454: makes Claude render the widget).
    const result = renderComponent(
      {
        source: template as FileSource,
        inlineReact: resourceMode === 'inline',
        hydrate: options.hydrate === true,
        bundleOptions: options.bundleOptions,
      },
      { ...shellConfig, csp: buildCspConfig(resolver, options.csp) },
    );
    html = result.html;
    hash = result.hash;
    size = result.size;
  } else if (typeof template === 'function' && forced === 'react') {
    const shellResult = buildShell(
      secureMarkup(renderComponentOnServer(template, input, output), options),
      shellConfig,
    );
    html = shellResult.html;
    hash = shellResult.hash;
    size = shellResult.size;
  } else if (typeof template === 'function') {
    const helpers = createTemplateHelpers();
    // A render without a call's data (a widget compiled at startup) still gives the template objects
    const ctx = { input: input ?? {}, output: output ?? {}, helpers };

    // A capitalized name only *suggests* a React component. A real one (class, memo/forwardRef, or
    // anything that throws or returns an element when called outside React) cannot be bundled from a
    // reference; a capitalized plain builder is still an HTML builder and must render.
    // A forced `'html'` or `'markdown'` is always a builder
    let rawResult: unknown;
    let isHtmlBuilder = forced !== undefined || uiType !== 'react' || !isDefinitelyReactComponent(template);
    if (isHtmlBuilder) {
      try {
        rawResult = (template as (ctx: unknown) => unknown)(ctx);
        isHtmlBuilder = forced !== undefined || !isReactTypedObject(rawResult);
      } catch (error) {
        if (forced !== undefined || uiType !== 'react') throw error;
        isHtmlBuilder = false;
      }
    }

    if (!isHtmlBuilder) {
      // Warned once per tool; the server already does so at startup through warnIfComponentReference
      warnComponentReference(template, toolName, options.logger ?? console);
      const shellResult = buildShell('<div id="root"></div>', shellConfig);
      html = shellResult.html;
      hash = shellResult.hash;
      size = shellResult.size;
    } else if (forced === 'markdown') {
      // The result is Markdown source, which the converter escapes; trusted markup stays HTML
      const markup =
        typeof rawResult === 'string'
          ? convertMarkdown(rawResult, options, false)
          : renderUnwrappedResult(rawResult, options);
      const shellResult = buildShell(secureMarkup(markup, options), shellConfig);
      html = shellResult.html;
      hash = shellResult.hash;
      size = shellResult.size;
    } else {
      // Auto-detect the result type and wrap accordingly; trusted markup is always an HTML body
      const wrapped = isTrustedHtml(rawResult) ? undefined : wrapDetectedContent(rawResult);
      if (wrapped) {
        html = wrapped;
      } else {
        const shellResult = buildShell(secureMarkup(renderUnwrappedResult(rawResult, options), options), shellConfig);
        html = shellResult.html;
        hash = shellResult.hash;
        size = shellResult.size;
      }
    }
  } else if (typeof template === 'string') {
    // String template — a Markdown string is converted to HTML, an HTML string is used as written
    const markup =
      uiType === 'markdown' || uiType === 'mdx' ? convertMarkdown(template, options, uiType === 'mdx') : template;
    const shellResult = buildShell(secureMarkup(markup, options), shellConfig);
    html = shellResult.html;
    hash = shellResult.hash;
    size = shellResult.size;
  } else if (forced === 'react') {
    // A React.memo / forwardRef component, rendered on the server
    const shellResult = buildShell(
      secureMarkup(renderComponentOnServer(template, input, output), options),
      shellConfig,
    );
    html = shellResult.html;
    hash = shellResult.hash;
    size = shellResult.size;
  } else {
    // Unknown template type — produce empty shell
    if (isReactTypedObject(template)) warnComponentReference(template as object, toolName, options.logger ?? console);
    const shellResult = buildShell('<div id="root"></div>', shellConfig);
    html = shellResult.html;
    hash = shellResult.hash;
    size = shellResult.size;
  }

  // Build platform-specific meta
  const htmlKey = 'ui/html';
  const meta: Record<string, unknown> = {
    [htmlKey]: html,
    'ui/type': uiType,
    'ui/mimeType': MCP_APPS_MIME_TYPE,
  };

  // Mirror sizing config onto the response meta so hosts that read it from
  // `_meta` (rather than `__mcpWidgetSizing`) get the same hints. Only emit the
  // fields that were actually set.
  if (hasSizing(sizing)) {
    if (sizing.preferredHeight !== undefined) meta['ui/preferredHeight'] = sizing.preferredHeight;
    if (sizing.minHeight !== undefined) meta['ui/minHeight'] = sizing.minHeight;
    if (sizing.maxHeight !== undefined) meta['ui/maxHeight'] = sizing.maxHeight;
    if (sizing.aspectRatio !== undefined) meta['ui/aspectRatio'] = sizing.aspectRatio;
  }

  return {
    html,
    uiType,
    hash,
    size: size || Buffer.byteLength(html, 'utf8'),
    meta,
  };
}
