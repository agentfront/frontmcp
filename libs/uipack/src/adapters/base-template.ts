/**
 * Base Template
 *
 * Creates default base template for resources/read responses.
 * Uses buildShell() from uipack/shell with bridge IIFE.
 *
 * @packageDocumentation
 */

import { generateBridgeIIFE } from '../bridge-runtime';
import { buildShell } from '../shell/builder';
import { type CSPConfig, type WidgetSizing } from '../shell/types';
import { escapeHtml } from '../utils';

/**
 * Options for creating a default base template.
 */
export interface DefaultBaseTemplateOptions {
  /** Tool name for data injection */
  toolName: string;
  /** What the page may load, for itself and for the page of a call it shows. */
  csp?: CSPConfig;
  /** The tool's sizing options, `autoResize: false` among them. */
  sizing?: WidgetSizing;
  /** The server's name, which keeps the widget's saved state apart from that of other servers' tools */
  serverName?: string;
}

/**
 * Create a default base template for `resources/read` responses.
 *
 * Returns a full HTML document with:
 * - CSP meta tag
 * - Data injection placeholders (window globals)
 * - Bridge runtime IIFE for `ui/initialize` handshake
 * - A root element for widget rendering
 *
 * The bridge handles:
 * - `ui/initialize` handshake with the host
 * - `ui/notifications/tool-result` data injection from host
 *
 * When the result brings the page of the call (`_meta['ui/html']`), that page replaces this one, in the same window
 * and with the same host connection. Any other result is shown as JSON.
 */
export function createDefaultBaseTemplate(options: DefaultBaseTemplateOptions): string {
  const { toolName, serverName, csp, sizing } = options;

  // The name reaches here straight from a `resources/read` URI, so it is caller-controlled
  // (GHSA-xp6r-ggxc-j7q8). A template must escape what it interpolates rather than trust its
  // callers to have validated it.
  const safeToolName = escapeHtml(toolName);

  const bridgeScript = `<script>${generateBridgeIIFE({ minify: true })}</script>`;

  const content = `
${bridgeScript}
<div id="root">
  <div style="font-family:system-ui,sans-serif;padding:1rem;color:#374151;">
    <p style="color:#6b7280;font-size:0.875rem;">Waiting for tool output...</p>
    <p style="color:#9ca3af;font-size:0.75rem;">Tool: <code>${safeToolName}</code></p>
  </div>
</div>
<script>
(function() {
  var bridge = window.FrontMcpBridge;
  function showPageOfCall(metadata) {
    var result = metadata && (metadata.mcp_tool_result || metadata.call_tool_result);
    var page = (metadata && metadata['ui/html']) || (result && result._meta && result._meta['ui/html']);
    if (typeof page !== 'string' || window.FrontMcpBridge !== bridge) return;
    if (document.readyState === 'loading') { // a page still being read takes in what is written, and stays
      document.addEventListener('DOMContentLoaded', function() { showPageOfCall(metadata); });
      return;
    }
    window.__mcpAutoResizeInit = false; // the new page reports its own height
    document.open();
    document.write(page);
    document.close();
  }
  window.addEventListener('tool:result', function(event) { showPageOfCall(event.detail && event.detail._meta); });
  if (bridge && typeof bridge.onToolResponseMetadata === 'function') bridge.onToolResponseMetadata(showPageOfCall);
  if (bridge && typeof bridge.onToolResult === 'function') {
    bridge.onToolResult(function(data) {
      var root = document.getElementById('root');
      if (root && data) {
        // textContent, not innerHTML: the previous version escaped only < and >, leaving
        // the rendered JSON wrong wherever the data contained an entity, and relying on a
        // hand-rolled replace for safety (GHSA-rhr9-vhpf-jqp7).
        var pre = document.createElement('pre');
        pre.setAttribute('style', 'font-family:monospace;white-space:pre-wrap;padding:1rem;');
        pre.textContent = JSON.stringify(data, null, 2);
        root.replaceChildren(pre);
      }
    });
  }
})();
</script>`;

  const result = buildShell(content, {
    toolName,
    serverName,
    includeBridge: false, // Bridge already included via inline script above
    title: `Widget: ${toolName}`,
    csp,
    sizing,
  });

  return result.html;
}
