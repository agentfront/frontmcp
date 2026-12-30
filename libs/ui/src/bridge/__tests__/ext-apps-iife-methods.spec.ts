/**
 * The ext-apps adapter in `@frontmcp/ui`'s own bridge IIFE sends the MCP Apps spec methods, as the
 * `@frontmcp/uipack` bridge does: `tools/call` (marked as the widget's own call), `ui/open-link`,
 * `ui/request-display-mode` (for a mode the host offers) and `ui/notifications/request-teardown`; it hears
 * `ui/notifications/tool-cancelled`, and answers `ui/resource-teardown`.
 */
import { generateBridgeIIFE } from '../runtime/iife-generator';

describe('@frontmcp/ui bridge IIFE ext-apps methods', () => {
  const script = generateBridgeIIFE({ adapters: ['ext-apps'] });

  it('calls server tools with tools/call, marked as the widget own call', () => {
    expect(script).toContain(
      "var params = { name: name, arguments: args || {}, _meta: { 'frontmcp/widgetCall': true } };\n    return this.sendRequest('tools/call', params, 300000);",
    );
    expect(script).toContain('this.hostCapabilities.serverTools');
  });

  it('opens links with ui/open-link and asks for a display mode with ui/request-display-mode', () => {
    expect(script).toContain("this.sendRequest('ui/open-link', { url: url }, 300000)");
    expect(script).toContain("this.sendRequest('ui/request-display-mode', { mode: mode })");
    expect(script).toContain('this.hostCapabilities.openLinks');
  });

  it('sends a message as the user, in content blocks, and as a prompt in ChatGPT', () => {
    expect(script).toContain("var params = { role: 'user', content: [{ type: 'text', text: content }] };");
    expect(script).toContain("this.sendRequest('ui/message', params, 300000)");
    expect(generateBridgeIIFE({ adapters: ['openai'] })).toContain('sendFollowUpMessage({ prompt: content })');
  });

  it('declares its display modes, asks only for one the host offers and keeps the mode the host set', () => {
    expect(script).toContain(
      'appCapabilities: { tools: { listChanged: false }, availableDisplayModes: ["inline","fullscreen","pip"] }',
    );
    expect(script).toContain(
      'var offered = context.hostContext.availableDisplayModes;\n    if (!Array.isArray(offered) || offered.indexOf(mode) === -1) {',
    );
    expect(script).toContain(
      'var setMode = result && result.mode;\n    if (["inline","fullscreen","pip"].indexOf(setMode) !== -1) self._context.hostContext.displayMode = setMode;',
    );
    expect(script).not.toContain('self._context.hostContext.displayMode = mode;');
  });

  it('asks for teardown with ui/notifications/request-teardown', () => {
    expect(script).toContain("this.sendNotification('ui/notifications/request-teardown', {})");
  });

  it('reports ui/notifications/tool-cancelled, and the earlier cancelled, as tool:cancelled', () => {
    expect(script).toContain("case 'ui/notifications/tool-cancelled':");
    expect(script).toContain("case 'ui/notifications/cancelled':");
    expect(script).toContain("new CustomEvent('tool:cancelled', { detail: { reason: params.reason } })");
  });

  it('answers ui/resource-teardown with an empty result after firing bridge:teardown', () => {
    expect(script).toContain(
      "if ('method' in data && 'id' in data) {\n      this.handleRequest(context, data, event.origin);",
    );
    expect(script).toContain("if (request.method !== 'ui/resource-teardown') return;");
    expect(script).toContain(
      "window.dispatchEvent(new CustomEvent('bridge:teardown', { detail: {} }));\n    window.parent.postMessage({ jsonrpc: '2.0', id: request.id, result: {} }, origin);",
    );
  });

  it('sends none of the earlier method names', () => {
    expect(script).not.toContain('ui/callServerTool');
    expect(script).not.toContain('ui/openLink');
    expect(script).not.toContain('ui/setDisplayMode');
    expect(script).not.toContain('ui/close');
  });
});
