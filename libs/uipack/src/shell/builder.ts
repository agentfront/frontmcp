/**
 * Shell Builder
 *
 * Generates HTML documents (shells) that wrap UI widget content
 * with CSP, data injection, and optional bridge runtime.
 *
 * @packageDocumentation
 */

import { generateBridgeIIFE } from '../bridge-runtime';
import { buildCSPMetaTag } from './csp';
import { applyShellTemplate } from './custom-shell-applier';
import type { ResolvedShellTemplate } from './custom-shell-types';
import { validateShellTemplate } from './custom-shell-validator';
import { buildCustomDataInjectionScript, buildDataInjectionScript } from './data-injector';
import { buildSizingStyleTag } from './sizing-css';
import type { ShellConfig, ShellDataInjectionDescriptor, ShellResult } from './types';

/**
 * Resolve the injected-data `<script>` for a shell.
 *
 * When a caller supplies a {@link ShellDataInjectionDescriptor} the global it
 * describes is injected; otherwise the default `window.__mcp*` widget data is
 * injected. This keeps the injected global pluggable while leaving the
 * tool-widget output byte-for-byte unchanged when no descriptor is passed.
 */
function resolveDataInjectionScript(args: {
  dataInjection?: ShellDataInjectionDescriptor;
  toolName: string;
  serverName?: string;
  input?: unknown;
  output?: unknown;
  structuredContent?: unknown;
  sizing?: ShellConfig['sizing'];
  displayMode?: ShellConfig['displayMode'];
}): string {
  if (args.dataInjection) {
    return buildCustomDataInjectionScript(args.dataInjection);
  }
  return buildDataInjectionScript({
    toolName: args.toolName,
    serverName: args.serverName,
    input: args.input,
    output: args.output,
    structuredContent: args.structuredContent,
    sizing: args.sizing,
    displayMode: args.displayMode,
  });
}

/**
 * Build an HTML shell wrapping the provided content.
 *
 * When `withShell: false`, returns just the content with data injection prepended.
 * When `withShell: true` (default), returns a full HTML document.
 *
 * @example
 * ```typescript
 * const result = buildShell('<div id="root">Hello</div>', {
 *   toolName: 'my_tool',
 *   output: { message: 'Hello World' },
 * });
 *
 * // result.html is a complete HTML document with:
 * // - CSP meta tag
 * // - Data injection script
 * // - Bridge runtime
 * // - The content in <body>
 * ```
 */
export function buildShell(content: string, config: ShellConfig): ShellResult {
  const {
    toolName,
    serverName,
    csp,
    withShell = true,
    input,
    output,
    structuredContent,
    includeBridge = true,
    title,
    sizing,
    displayMode,
  } = config;

  const { customShell, dataInjection } = config;
  const dataScript = resolveDataInjectionScript({
    dataInjection,
    toolName,
    serverName,
    input,
    output,
    structuredContent,
    sizing,
    displayMode,
  });

  if (!withShell) {
    // Shell-less mode: just data injection + content (custom shell ignored)
    const html = `${dataScript}\n${content}`;
    return {
      html,
      hash: simpleHash(html),
      size: Buffer.byteLength(html, 'utf-8'),
    };
  }

  // Custom shell mode: use placeholder-based template
  if (customShell) {
    return buildCustomShell(content, customShell, {
      csp,
      toolName,
      serverName,
      input,
      output,
      structuredContent,
      includeBridge,
      title,
      sizing,
      displayMode,
      dataInjection,
    });
  }

  // Default full shell mode
  const headParts: string[] = [
    '<meta charset="UTF-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
  ];

  if (title) {
    headParts.push(`<title>${escapeHtmlForTag(title)}</title>`);
  }

  // CSP meta tag
  headParts.push(buildCSPMetaTag(csp));

  // Data injection
  headParts.push(dataScript);

  // Static sizing CSS (min/max-height, aspect-ratio, initial height). The
  // runtime auto-resize behaviour ships inside the bridge IIFE below.
  const sizingStyle = buildSizingStyleTag(sizing);
  if (sizingStyle) {
    headParts.push(sizingStyle);
  }

  // Bridge runtime
  if (includeBridge) {
    const bridgeScript = generateBridgeIIFE({ minify: true });
    headParts.push(`<script>${bridgeScript}</script>`);
  }

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
${headParts.map((p) => `  ${p}`).join('\n')}
</head>
<body>
${content}
</body>
</html>`;

  return {
    html,
    hash: simpleHash(html),
    size: Buffer.byteLength(html, 'utf-8'),
  };
}

/**
 * Build HTML using a custom shell template with placeholder replacement.
 */
function buildCustomShell(
  content: string,
  customShell: ResolvedShellTemplate | string,
  ctx: {
    csp?: ShellConfig['csp'];
    toolName: string;
    serverName?: string;
    input?: unknown;
    output?: unknown;
    structuredContent?: unknown;
    includeBridge: boolean;
    title?: string;
    sizing?: ShellConfig['sizing'];
    displayMode?: ShellConfig['displayMode'];
    dataInjection?: ShellDataInjectionDescriptor;
  },
): ShellResult {
  let template: string;

  if (typeof customShell === 'string') {
    // Inline string: validate on the fly
    const validation = validateShellTemplate(customShell);
    if (!validation.valid) {
      throw new Error(
        `Custom shell template is missing required placeholder(s): ${validation.missingRequired.map((n) => `{{${n}}}`).join(', ')}`,
      );
    }
    template = customShell;
  } else {
    template = customShell.template;
  }

  const cspTag = buildCSPMetaTag(ctx.csp);
  const dataScript = resolveDataInjectionScript({
    dataInjection: ctx.dataInjection,
    toolName: ctx.toolName,
    serverName: ctx.serverName,
    input: ctx.input,
    output: ctx.output,
    structuredContent: ctx.structuredContent,
    sizing: ctx.sizing,
    displayMode: ctx.displayMode,
  });

  // Static sizing CSS rides along with the {{DATA}} placeholder so it lands in
  // <head> for custom shells (which have no dedicated sizing slot). The runtime
  // auto-resize behaviour ships inside the bridge IIFE ({{BRIDGE}}).
  const sizingStyle = buildSizingStyleTag(ctx.sizing);
  const dataWithSizing = sizingStyle ? `${dataScript}\n${sizingStyle}` : dataScript;

  let bridgeHtml = '';
  if (ctx.includeBridge) {
    const bridgeScript = generateBridgeIIFE({ minify: true });
    bridgeHtml = `<script>${bridgeScript}</script>`;
  }

  const html = applyShellTemplate(template, {
    csp: cspTag,
    data: dataWithSizing,
    bridge: bridgeHtml,
    content,
    title: ctx.title ? escapeHtmlForTag(ctx.title) : '',
  });

  return {
    html,
    hash: simpleHash(html),
    size: Buffer.byteLength(html, 'utf-8'),
  };
}

/**
 * Simple string hash for cache keys. Not cryptographic.
 */
function simpleHash(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash + char) | 0;
  }
  return Math.abs(hash).toString(16).padStart(8, '0');
}

function escapeHtmlForTag(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
