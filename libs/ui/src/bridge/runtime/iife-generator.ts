/**
 * IIFE Generator for FrontMcpBridge Runtime
 *
 * Generates vanilla JavaScript IIFE scripts that can be embedded
 * in HTML templates for runtime platform detection and bridge setup.
 *
 * @packageDocumentation
 */

import {
  MCP_APPS_DISPLAY_MODES,
  PERSON_ANSWER_TIMEOUT_MS,
  WIDGET_CALL_META_KEY,
} from '@frontmcp/uipack/bridge-runtime';

/**
 * Options for generating the bridge IIFE.
 */
export interface IIFEGeneratorOptions {
  /** Include specific adapters (all if not specified) */
  adapters?: ('openai' | 'ext-apps' | 'claude' | 'gemini' | 'generic')[];
  /** Enable debug logging */
  debug?: boolean;
  /** Trusted origins for ext-apps adapter */
  trustedOrigins?: string[];
  /** Minify the output */
  minify?: boolean;
}

/**
 * Generate the bridge runtime IIFE script.
 *
 * This generates a self-contained vanilla JavaScript script that:
 * 1. Detects the current platform
 * 2. Initializes the appropriate adapter
 * 3. Exposes window.FrontMcpBridge global
 *
 * @example
 * ```typescript
 * import { generateBridgeIIFE } from '@frontmcp/ui/bridge';
 *
 * const script = generateBridgeIIFE({ debug: true });
 * const html = `<script>${script}</script>`;
 * ```
 */
export function generateBridgeIIFE(options: IIFEGeneratorOptions = {}): string {
  const { debug = false, trustedOrigins = [], minify = false } = options;
  const adapters = options.adapters || ['openai', 'ext-apps', 'claude', 'gemini', 'generic'];

  const parts: string[] = [];

  // Start IIFE
  parts.push('(function() {');
  parts.push('"use strict";');
  parts.push('');

  // Debug logging
  if (debug) {
    parts.push('function log(msg) { console.log("[FrontMcpBridge] " + msg); }');
  } else {
    parts.push('function log() {}');
  }
  parts.push('');

  // Default safe area
  parts.push('var DEFAULT_SAFE_AREA = { top: 0, bottom: 0, left: 0, right: 0 };');
  parts.push('');

  // Host context detection
  parts.push(generateContextDetection());
  parts.push('');

  // Base adapter capabilities
  parts.push(generateBaseCapabilities());
  parts.push('');

  // Generate selected adapters
  if (adapters.includes('openai')) {
    parts.push(generateOpenAIAdapter());
    parts.push('');
  }

  if (adapters.includes('ext-apps')) {
    parts.push(generateExtAppsAdapter(trustedOrigins));
    parts.push('');
  }

  if (adapters.includes('claude')) {
    parts.push(generateClaudeAdapter());
    parts.push('');
  }

  if (adapters.includes('gemini')) {
    parts.push(generateGeminiAdapter());
    parts.push('');
  }

  if (adapters.includes('generic')) {
    parts.push(generateGenericAdapter());
    parts.push('');
  }

  // Platform detection and initialization
  parts.push(generatePlatformDetection(adapters));
  parts.push('');

  // Bridge class
  parts.push(generateBridgeClass());
  parts.push('');

  // Initialize and expose
  parts.push('var bridge = new FrontMcpBridge();');
  parts.push('bridge.initialize().then(function() {');
  parts.push('  log("Bridge initialized with adapter: " + bridge.adapterId);');
  parts.push('  window.dispatchEvent(new CustomEvent("bridge:ready", { detail: { adapter: bridge.adapterId } }));');
  parts.push('}).catch(function(err) {');
  parts.push('  console.error("[FrontMcpBridge] Init failed:", err);');
  parts.push('  window.dispatchEvent(new CustomEvent("bridge:error", { detail: { error: err } }));');
  parts.push('});');
  parts.push('');

  // Expose global
  parts.push('window.FrontMcpBridge = bridge;');
  parts.push('');

  // Auto-resize: apply sizing CSS + observe #root, reporting height to the host.
  parts.push(generateAutoResize());

  // End IIFE
  parts.push('})();');

  const code = parts.join('\n');

  if (minify) {
    return minifyJS(code);
  }

  return code;
}

/**
 * Generate the auto-resize routine.
 *
 * Reads `window.__mcpWidgetSizing` (injected by the shell when the tool's `ui`
 * config sets any sizing field), applies the configured CSS as a runtime
 * fallback (covers render paths that don't emit the static `<style>`), and —
 * unless `autoResize === false` — installs a debounced `ResizeObserver` on
 * `#root` that reports the measured content height to the host via
 * `bridge.setSize(...)`.
 *
 * Everything is feature-detected and wrapped in try/catch so older hosts (no
 * `ResizeObserver`) degrade gracefully to CSS-only sizing.
 */
function generateAutoResize(): string {
  return `
function __applySizingCss(sizing) {
  if (typeof document === 'undefined' || !document.documentElement) return;
  function toLen(v) { return typeof v === 'number' ? v + 'px' : v; }
  var de = document.documentElement;
  var body = document.body;
  var root = document.getElementById('root');
  if (sizing.preferredHeight != null) {
    var ph = toLen(sizing.preferredHeight);
    de.style.height = ph;
    if (body) body.style.height = ph;
    if (root && !root.style.minHeight) root.style.minHeight = ph;
  }
  if (sizing.minHeight != null) {
    var mh = toLen(sizing.minHeight);
    de.style.minHeight = mh;
    if (body) body.style.minHeight = mh;
    if (root) root.style.minHeight = mh;
  }
  if (sizing.maxHeight != null) {
    var mx = toLen(sizing.maxHeight);
    de.style.maxHeight = mx;
    if (body) body.style.maxHeight = mx;
    if (root) root.style.maxHeight = mx;
  }
  if (sizing.aspectRatio != null && root) {
    root.style.aspectRatio = String(sizing.aspectRatio);
  }
}

function __initAutoResize() {
  if (typeof window === 'undefined') return;
  // Idempotent: a re-injected IIFE must not stack observers.
  if (window.__mcpAutoResizeInit) return;
  window.__mcpAutoResizeInit = true;
  var sizing = window.__mcpWidgetSizing;
  if (!sizing || typeof sizing !== 'object') return;

  // Apply CSS as a runtime fallback (the static <style> may be absent on some
  // render paths). Wait for the body if it isn't ready yet.
  function apply() { try { __applySizingCss(sizing); } catch (e) {} }
  if (typeof document !== 'undefined' && document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', apply);
  } else {
    apply();
  }

  // Auto-resize defaults ON; opt out with autoResize:false.
  if (sizing.autoResize === false) return;
  if (typeof ResizeObserver === 'undefined') return;

  function startObserving() {
    var target = document.getElementById('root') || document.body;
    if (!target) return;

    var rafId = null;
    var lastReported = -1;
    function report() {
      rafId = null;
      try {
        var rect = target.getBoundingClientRect();
        var height = Math.ceil(rect.height);
        var width = Math.ceil(rect.width);
        if (height === lastReported || height <= 0) return;
        lastReported = height;
        var payload = { height: height, width: width };
        if (sizing.aspectRatio != null) payload.aspectRatio = sizing.aspectRatio;
        if (window.FrontMcpBridge && typeof window.FrontMcpBridge.setSize === 'function') {
          window.FrontMcpBridge.setSize(payload).catch(function() {});
        }
        window.dispatchEvent(new CustomEvent('widget:resize', { detail: payload }));
      } catch (e) {}
    }
    function schedule() {
      // Debounce via rAF; fall back to setTimeout if rAF is unavailable.
      if (rafId != null) return;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(report);
      } else {
        rafId = setTimeout(report, 100);
      }
    }

    try {
      // Disconnect any prior observer before creating a new one (no leaks/dupes).
      if (window.__mcpResizeObserver && typeof window.__mcpResizeObserver.disconnect === 'function') {
        window.__mcpResizeObserver.disconnect();
      }
      var ro = new ResizeObserver(function() { schedule(); });
      ro.observe(target);
      window.__mcpResizeObserver = ro;
    } catch (e) {}
    // Report once on init so the host gets an initial measurement.
    schedule();
  }

  if (typeof document !== 'undefined' && document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObserving);
  } else {
    startObserving();
  }
}
__initAutoResize();
`.trim();
}

/**
 * Generate context detection helper.
 */
function generateContextDetection(): string {
  return `
function detectTheme() {
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

function detectLocale() {
  if (typeof navigator !== 'undefined') {
    return navigator.language || 'en-US';
  }
  return 'en-US';
}

function detectUserAgent() {
  if (typeof navigator === 'undefined') {
    return { type: 'web', hover: true, touch: false };
  }
  var ua = navigator.userAgent || '';
  var isMobile = /iPhone|iPad|iPod|Android/i.test(ua);
  var hasTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  var hasHover = window.matchMedia && window.matchMedia('(hover: hover)').matches;
  return { type: isMobile ? 'mobile' : 'web', hover: hasHover !== false, touch: hasTouch };
}

function detectViewport() {
  if (typeof window !== 'undefined') {
    return { width: window.innerWidth, height: window.innerHeight };
  }
  return undefined;
}

function extractToolOutput(params) {
  // A host sends a CallToolResult: prefer structuredContent, then parsed text, then the raw content.
  if (!params) return undefined;
  if (params.structuredContent !== undefined && params.structuredContent !== null) return params.structuredContent;
  var content = params.content;
  if (Array.isArray(content)) {
    for (var i = 0; i < content.length; i++) {
      var item = content[i];
      if (item && item.type === 'text' && typeof item.text === 'string') {
        try { return JSON.parse(item.text); } catch (e) { return item.text; }
      }
    }
  }
  return content;
}

function readInjectedData() {
  var data = { toolInput: {}, toolOutput: undefined, structuredContent: undefined };
  if (typeof window !== 'undefined') {
    if (window.__mcpToolInput) data.toolInput = window.__mcpToolInput;
    if (window.__mcpToolOutput) data.toolOutput = window.__mcpToolOutput;
    if (window.__mcpStructuredContent) data.structuredContent = window.__mcpStructuredContent;
    // The OpenAI Apps SDK hands the widget its data as window.openai.toolInput / toolOutput
    // (toolOutput is the tool's structuredContent).
    var oa = window.openai;
    if (oa && typeof oa === 'object') {
      if (oa.toolInput && !window.__mcpToolInput) data.toolInput = oa.toolInput;
      if (oa.toolOutput !== undefined && oa.toolOutput !== null) {
        if (data.toolOutput === undefined) data.toolOutput = oa.toolOutput;
        if (data.structuredContent === undefined) data.structuredContent = oa.toolOutput;
      }
    }
  }
  return data;
}
`.trim();
}

/**
 * Generate base capabilities object.
 */
function generateBaseCapabilities(): string {
  return `
var DEFAULT_CAPABILITIES = {
  canCallTools: false,
  canSendMessages: false,
  canOpenLinks: false,
  canPersistState: true,
  hasNetworkAccess: true,
  supportsDisplayModes: false,
  supportsTheme: true
};
`.trim();
}

/**
 * Generate OpenAI adapter code.
 */
function generateOpenAIAdapter(): string {
  return `
var OpenAIAdapter = {
  id: 'openai',
  name: 'OpenAI ChatGPT',
  priority: 100,
  capabilities: Object.assign({}, DEFAULT_CAPABILITIES, {
    canCallTools: true,
    canSendMessages: true,
    canOpenLinks: true,
    supportsDisplayModes: true
  }),
  canHandle: function() {
    if (typeof window === 'undefined') return false;
    // Check for window.openai.callTool (the actual OpenAI SDK API)
    if (window.openai && typeof window.openai.callTool === 'function') return true;
    // Also check if we're being injected with tool metadata (OpenAI injects toolOutput)
    if (window.openai && (window.openai.toolOutput !== undefined || window.openai.toolInput !== undefined)) return true;
    return false;
  },
  initialize: function(context) {
    var sdk = window.openai;
    context.sdk = sdk;
    // OpenAI SDK exposes theme and displayMode directly as properties
    if (sdk.theme) {
      context.hostContext.theme = sdk.theme;
    }
    if (sdk.displayMode) {
      context.hostContext.displayMode = sdk.displayMode;
    }
    // The Apps SDK re-dispatches the changed globals in an 'openai:set_globals' event.
    window.addEventListener('openai:set_globals', function(event) {
      var globals = (event && event.detail && event.detail.globals) || window.openai || {};
      if (globals.toolInput !== undefined && globals.toolInput !== null) {
        context.toolInput = globals.toolInput;
        window.dispatchEvent(new CustomEvent('tool:input', { detail: { arguments: context.toolInput } }));
      }
      if (globals.toolOutput !== undefined && globals.toolOutput !== null) {
        context.structuredContent = globals.toolOutput;
        context.notifyToolResult(globals.toolOutput);
      }
      if (globals.theme && globals.theme !== context.hostContext.theme) {
        context.notifyContextChange({ theme: globals.theme });
      }
      if (globals.displayMode && globals.displayMode !== context.hostContext.displayMode) {
        context.notifyContextChange({ displayMode: globals.displayMode });
      }
    });
    return Promise.resolve();
  },
  callTool: function(context, name, args) {
    return context.sdk.callTool(name, args);
  },
  sendMessage: function(context, content) {
    if (typeof context.sdk.sendFollowUpMessage === 'function') {
      return context.sdk.sendFollowUpMessage({ prompt: content });
    }
    return Promise.reject(new Error('Messages not supported'));
  },
  openLink: function(context, url) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return Promise.resolve();
  },
  requestDisplayMode: function(context, mode) {
    return Promise.resolve();
  },
  setSize: function(context, size) {
    // OpenAI Apps SDK measures DOM height itself; if a sizing API surfaces on
    // window.openai, forward to it, otherwise no-op (CSS drives layout).
    try {
      if (window.openai && typeof window.openai.requestDisplayMode === 'function' && size && size.displayMode) {
        window.openai.requestDisplayMode(size.displayMode);
      }
      if (window.openai && typeof window.openai.setWidgetHeight === 'function' && size && typeof size.height === 'number') {
        window.openai.setWidgetHeight(size.height);
      }
    } catch (e) {}
    return Promise.resolve();
  },
  requestClose: function(context) {
    return Promise.resolve();
  }
};
`.trim();
}

/**
 * Generate ext-apps adapter code.
 */
function generateExtAppsAdapter(trustedOrigins: string[]): string {
  const originsArray = trustedOrigins.length > 0 ? JSON.stringify(trustedOrigins) : '[]';

  return `
var ExtAppsAdapter = {
  id: 'ext-apps',
  name: 'ext-apps (SEP-1865)',
  priority: 80,
  capabilities: Object.assign({}, DEFAULT_CAPABILITIES, { canPersistState: true, hasNetworkAccess: true }),
  trustedOrigins: ${originsArray},
  trustedOrigin: null,
  pendingRequests: {},
  requestId: 0,
  hostCapabilities: {},
  canHandle: function() {
    if (typeof window === 'undefined') return false;
    if (window.parent === window) return false;
    // Check for OpenAI SDK (window.openai.callTool) - defer to OpenAIAdapter
    if (window.openai && typeof window.openai.callTool === 'function') return false;
    if (window.__mcpPlatform === 'ext-apps') return true;
    return true;
  },
  initialize: function(context) {
    var self = this;
    context.extApps = this;

    window.addEventListener('message', function(event) {
      self.handleMessage(context, event);
    });

    return self.performHandshake(context);
  },
  handleMessage: function(context, event) {
    // Only the parent frame is the host: another window must not pin its origin as the trusted one
    if (event.source !== window.parent) return;
    if (!this.isOriginTrusted(event.origin)) return;
    var data = event.data;
    if (!data || typeof data !== 'object' || data.jsonrpc !== '2.0') return;

    if ('id' in data && (data.result !== undefined || data.error !== undefined)) {
      var pending = this.pendingRequests[data.id];
      if (pending) {
        clearTimeout(pending.timeout);
        delete this.pendingRequests[data.id];
        if (data.error) {
          pending.reject(new Error(data.error.message + ' (code: ' + data.error.code + ')'));
        } else {
          pending.resolve(data.result);
        }
      }
      return;
    }

    if ('method' in data && !('id' in data)) {
      this.handleNotification(context, data);
      return;
    }

    if ('method' in data && 'id' in data) {
      this.handleRequest(context, data, event.origin);
    }
  },
  handleRequest: function(context, request, origin) {
    // ui/resource-teardown: the host is about to unmount the view; reply once listeners have cleaned up.
    if (request.method !== 'ui/resource-teardown') return;
    window.dispatchEvent(new CustomEvent('bridge:teardown', { detail: {} }));
    window.parent.postMessage({ jsonrpc: '2.0', id: request.id, result: {} }, origin);
  },
  handleNotification: function(context, notification) {
    var params = notification.params || {};
    switch (notification.method) {
      case 'ui/notifications/tool-input':
        context.toolInput = params.arguments || {};
        window.dispatchEvent(new CustomEvent('tool:input', { detail: { arguments: context.toolInput } }));
        break;
      case 'ui/notifications/tool-result':
        var resultOutput = extractToolOutput(params);
        context.toolOutput = resultOutput;
        context.structuredContent = params.structuredContent;
        context.notifyToolResult(resultOutput);
        window.dispatchEvent(new CustomEvent('tool:result', { detail: params }));
        break;
      case 'ui/notifications/host-context-changed':
        Object.assign(context.hostContext, params);
        context.notifyContextChange(params);
        break;
      case 'ui/notifications/tool-cancelled':
      case 'ui/notifications/cancelled':
        window.dispatchEvent(new CustomEvent('tool:cancelled', { detail: { reason: params.reason } }));
        break;
    }
  },
  isOriginTrusted: function(origin) {
    if (this.trustedOrigins.length > 0) {
      return this.trustedOrigins.indexOf(origin) !== -1;
    }
    // When no trusted origins configured, only trust first message in iframe context
    // This helps mitigate race conditions where a malicious iframe could establish trust
    if (!this.trustedOrigin) {
      if (window.parent !== window && origin) {
        this.trustedOrigin = origin;
        return true;
      }
      return false;
    }
    return this.trustedOrigin === origin;
  },
  sendRequest: function(method, params, timeoutMs) {
    var self = this;
    return new Promise(function(resolve, reject) {
      // Security: Require trusted origin before sending requests to prevent message leaks
      if (!self.trustedOrigin && self.trustedOrigins.length === 0) {
        reject(new Error('Cannot send request: no trusted origin established'));
        return;
      }

      var id = ++self.requestId;
      var timeout = setTimeout(function() {
        delete self.pendingRequests[id];
        reject(new Error('Request ' + method + ' timed out'));
      }, timeoutMs || 10000);

      self.pendingRequests[id] = { resolve: resolve, reject: reject, timeout: timeout };

      var targetOrigin = self.trustedOrigin || self.trustedOrigins[0];
      window.parent.postMessage({ jsonrpc: '2.0', id: id, method: method, params: params }, targetOrigin);
    });
  },
  sendNotification: function(method, params) {
    // JSON-RPC notification: no id, no response. Same origin rule as sendRequest.
    if (!this.trustedOrigin && this.trustedOrigins.length === 0) {
      return Promise.reject(new Error('Cannot send notification: no trusted origin established'));
    }
    var targetOrigin = this.trustedOrigin || this.trustedOrigins[0];
    window.parent.postMessage({ jsonrpc: '2.0', method: method, params: params }, targetOrigin);
    return Promise.resolve();
  },
  performHandshake: function(context) {
    var self = this;
    var params = {
      appInfo: { name: 'FrontMCP Widget', version: '1.0.0' },
      appCapabilities: { tools: { listChanged: false }, availableDisplayModes: ${JSON.stringify(MCP_APPS_DISPLAY_MODES)} },
      protocolVersion: '2024-11-05'
    };

    return this.sendRequest('ui/initialize', params).then(function(result) {
      self.hostCapabilities = result.hostCapabilities || {};
      self.capabilities = Object.assign({}, self.capabilities, {
        canCallTools: Boolean(self.hostCapabilities.serverTools || self.hostCapabilities.serverToolProxy),
        canSendMessages: true,
        canOpenLinks: Boolean(self.hostCapabilities.openLinks || self.hostCapabilities.openLink),
        supportsDisplayModes: true
      });
      if (result.hostContext) {
        Object.assign(context.hostContext, result.hostContext);
      }
    });
  },
  callTool: function(context, name, args) {
    if (!this.hostCapabilities.serverTools && !this.hostCapabilities.serverToolProxy) {
      return Promise.reject(new Error('Server tool proxy not supported'));
    }
    var params = { name: name, arguments: args || {}, _meta: { '${WIDGET_CALL_META_KEY}': true } };
    return this.sendRequest('tools/call', params, ${PERSON_ANSWER_TIMEOUT_MS});
  },
  sendMessage: function(context, content) {
    var params = { role: 'user', content: [{ type: 'text', text: content }] };
    return this.sendRequest('ui/message', params, ${PERSON_ANSWER_TIMEOUT_MS}).then(function(result) {
      if (result && result.isError) throw new Error('The host did not send the message');
      return result;
    });
  },
  openLink: function(context, url) {
    if (!this.hostCapabilities.openLinks && !this.hostCapabilities.openLink) {
      window.open(url, '_blank', 'noopener,noreferrer');
      return Promise.resolve();
    }
    return this.sendRequest('ui/open-link', { url: url }, ${PERSON_ANSWER_TIMEOUT_MS});
  },
  requestDisplayMode: function(context, mode) {
    // Ask only for a mode the host offers; it answers with the mode it actually set.
    var offered = context.hostContext.availableDisplayModes;
    if (!Array.isArray(offered) || offered.indexOf(mode) === -1) {
      return Promise.reject(new Error('Display mode "' + mode + '" is not available on this host'));
    }
    return this.sendRequest('ui/request-display-mode', { mode: mode });
  },
  setSize: function(context, size) {
    // Standard ext-apps sizing: the view tells the host its dimensions with the
    // ui/notifications/size-changed notification ({ width?, height? } in px).
    var params = {};
    if (size && typeof size.width === 'number') params.width = size.width;
    if (size && typeof size.height === 'number') params.height = size.height;
    return this.sendNotification('ui/notifications/size-changed', params);
  },
  requestClose: function(context) {
    // The host decides whether to tear the view down; it answers with ui/resource-teardown if it does.
    return this.sendNotification('ui/notifications/request-teardown', {});
  }
};
`.trim();
}

/**
 * Generate Claude adapter code.
 */
function generateClaudeAdapter(): string {
  return `
var ClaudeAdapter = {
  id: 'claude',
  name: 'Claude (Anthropic)',
  priority: 60,
  capabilities: Object.assign({}, DEFAULT_CAPABILITIES, {
    canCallTools: false,
    canSendMessages: false,
    canOpenLinks: true,
    hasNetworkAccess: false,
    supportsDisplayModes: false
  }),
  canHandle: function() {
    if (typeof window === 'undefined') return false;
    if (window.__mcpPlatform === 'claude') return true;
    if (window.claude) return true;
    if (window.__claudeArtifact) return true;
    if (typeof location !== 'undefined') {
      var href = location.href;
      if (href.indexOf('claude.ai') !== -1 || href.indexOf('anthropic.com') !== -1) return true;
    }
    return false;
  },
  initialize: function(context) {
    return Promise.resolve();
  },
  callTool: function() {
    return Promise.reject(new Error('Tool calls not supported in Claude'));
  },
  sendMessage: function() {
    return Promise.reject(new Error('Messages not supported in Claude'));
  },
  openLink: function(context, url) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return Promise.resolve();
  },
  requestDisplayMode: function() {
    return Promise.resolve();
  },
  setSize: function() {
    // Claude measures the rendered DOM height itself — CSS-only, no reporting.
    return Promise.resolve();
  },
  requestClose: function() {
    return Promise.resolve();
  }
};
`.trim();
}

/**
 * Generate Gemini adapter code.
 */
function generateGeminiAdapter(): string {
  return `
var GeminiAdapter = {
  id: 'gemini',
  name: 'Google Gemini',
  priority: 40,
  capabilities: Object.assign({}, DEFAULT_CAPABILITIES, {
    canOpenLinks: true,
    hasNetworkAccess: true
  }),
  canHandle: function() {
    if (typeof window === 'undefined') return false;
    if (window.__mcpPlatform === 'gemini') return true;
    if (window.gemini) return true;
    if (typeof location !== 'undefined') {
      var href = location.href;
      if (href.indexOf('gemini.google.com') !== -1 || href.indexOf('bard.google.com') !== -1) return true;
    }
    return false;
  },
  initialize: function(context) {
    if (window.gemini && window.gemini.ui && window.gemini.ui.getTheme) {
      context.hostContext.theme = window.gemini.ui.getTheme() === 'dark' ? 'dark' : 'light';
    }
    return Promise.resolve();
  },
  callTool: function() {
    return Promise.reject(new Error('Tool calls not supported in Gemini'));
  },
  sendMessage: function(context, content) {
    if (window.gemini && window.gemini.ui && window.gemini.ui.sendMessage) {
      return window.gemini.ui.sendMessage(content);
    }
    return Promise.reject(new Error('Messages not supported in Gemini'));
  },
  openLink: function(context, url) {
    if (window.gemini && window.gemini.ui && window.gemini.ui.openLink) {
      return window.gemini.ui.openLink(url);
    }
    window.open(url, '_blank', 'noopener,noreferrer');
    return Promise.resolve();
  },
  requestDisplayMode: function() {
    return Promise.resolve();
  },
  setSize: function() {
    return Promise.resolve();
  },
  requestClose: function() {
    return Promise.resolve();
  }
};
`.trim();
}

/**
 * Generate Generic adapter code.
 */
function generateGenericAdapter(): string {
  return `
var GenericAdapter = {
  id: 'generic',
  name: 'Generic Web',
  priority: 0,
  capabilities: Object.assign({}, DEFAULT_CAPABILITIES, {
    canOpenLinks: true,
    hasNetworkAccess: true
  }),
  canHandle: function() {
    return typeof window !== 'undefined';
  },
  initialize: function(context) {
    return Promise.resolve();
  },
  callTool: function() {
    return Promise.reject(new Error('Tool calls not supported'));
  },
  sendMessage: function() {
    return Promise.reject(new Error('Messages not supported'));
  },
  openLink: function(context, url) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return Promise.resolve();
  },
  requestDisplayMode: function() {
    return Promise.resolve();
  },
  setSize: function() {
    return Promise.resolve();
  },
  requestClose: function() {
    return Promise.resolve();
  }
};
`.trim();
}

/**
 * Generate platform detection logic.
 */
function generatePlatformDetection(adapters: string[]): string {
  const adapterVars = adapters
    .map((a) => {
      switch (a) {
        case 'openai':
          return 'OpenAIAdapter';
        case 'ext-apps':
          return 'ExtAppsAdapter';
        case 'claude':
          return 'ClaudeAdapter';
        case 'gemini':
          return 'GeminiAdapter';
        case 'generic':
          return 'GenericAdapter';
        default:
          return '';
      }
    })
    .filter(Boolean);

  return `
var ADAPTERS = [${adapterVars.join(', ')}].sort(function(a, b) { return b.priority - a.priority; });

function detectPlatform() {
  for (var i = 0; i < ADAPTERS.length; i++) {
    if (ADAPTERS[i].canHandle()) {
      log('Detected platform: ' + ADAPTERS[i].id);
      return ADAPTERS[i];
    }
  }
  log('No platform detected, using generic');
  return GenericAdapter;
}
`.trim();
}

/**
 * Generate the main bridge class.
 */
function generateBridgeClass(): string {
  return `
function FrontMcpBridge() {
  this._adapter = null;
  this._initialized = false;
  this._context = {
    hostContext: {
      theme: detectTheme(),
      displayMode: 'inline',
      locale: detectLocale(),
      userAgent: detectUserAgent(),
      safeArea: DEFAULT_SAFE_AREA,
      viewport: detectViewport()
    },
    toolInput: {},
    toolOutput: undefined,
    structuredContent: undefined,
    widgetState: {},
    contextListeners: [],
    toolResultListeners: [],
    notifyContextChange: function(changes) {
      Object.assign(this.hostContext, changes);
      for (var i = 0; i < this.contextListeners.length; i++) {
        try { this.contextListeners[i](changes); } catch(e) {}
      }
    },
    notifyToolResult: function(result) {
      this.toolOutput = result;
      for (var i = 0; i < this.toolResultListeners.length; i++) {
        try { this.toolResultListeners[i](result); } catch(e) {}
      }
    }
  };

  var injected = readInjectedData();
  this._context.toolInput = injected.toolInput;
  this._context.toolOutput = injected.toolOutput;
  this._context.structuredContent = injected.structuredContent;

  this._loadWidgetState();
}

function widgetStateKey() {
  var server = window.__mcpServerName ? '@' + encodeURIComponent(window.__mcpServerName) : '';
  return 'frontmcp:widget' + server + ':' + (window.__mcpToolName || 'unknown');
}

function isOpenableLink(url) {
  try {
    return ['javascript:', 'vbscript:', 'data:', 'blob:', 'file:'].indexOf(new URL(url).protocol) === -1;
  } catch(e) {
    // A relative URL
    return true;
  }
}

FrontMcpBridge.prototype._loadWidgetState = function() {
  try {
    var key = widgetStateKey();
    var stored = localStorage.getItem(key);
    if (stored) this._context.widgetState = JSON.parse(stored);
  } catch(e) {}
};

FrontMcpBridge.prototype._saveWidgetState = function() {
  try {
    var key = widgetStateKey();
    localStorage.setItem(key, JSON.stringify(this._context.widgetState));
  } catch(e) {}
};

FrontMcpBridge.prototype.initialize = function() {
  if (this._initialized) return Promise.resolve();
  var self = this;
  this._adapter = detectPlatform();
  return this._adapter.initialize(this._context).then(function() {
    self._initialized = true;
    // Set up the data-tool-call click handler after initialization
    self._setupDataToolCallHandler();
  });
};

Object.defineProperty(FrontMcpBridge.prototype, 'initialized', { get: function() { return this._initialized; } });
Object.defineProperty(FrontMcpBridge.prototype, 'adapterId', { get: function() { return this._adapter ? this._adapter.id : undefined; } });
Object.defineProperty(FrontMcpBridge.prototype, 'capabilities', { get: function() { return this._adapter ? this._adapter.capabilities : DEFAULT_CAPABILITIES; } });

FrontMcpBridge.prototype.getTheme = function() { return this._context.hostContext.theme; };
FrontMcpBridge.prototype.getDisplayMode = function() { return this._context.hostContext.displayMode; };
FrontMcpBridge.prototype.getToolInput = function() { return this._context.toolInput; };
FrontMcpBridge.prototype.getToolOutput = function() { return this._context.toolOutput; };
FrontMcpBridge.prototype.getStructuredContent = function() { return this._context.structuredContent; };
FrontMcpBridge.prototype.getWidgetState = function() { return this._context.widgetState; };
FrontMcpBridge.prototype.getHostContext = function() { return Object.assign({}, this._context.hostContext); };
FrontMcpBridge.prototype.hasCapability = function(cap) { return this._adapter && this._adapter.capabilities[cap] === true; };

// Get tool response metadata (platform-agnostic)
// Used by inline mode widgets to detect when ui/html arrives
FrontMcpBridge.prototype.getToolResponseMetadata = function() {
  // OpenAI injects toolResponseMetadata for widget-producing tools
  if (typeof window !== 'undefined' && window.openai && window.openai.toolResponseMetadata) {
    return window.openai.toolResponseMetadata;
  }
  // Claude (future support)
  if (typeof window !== 'undefined' && window.claude && window.claude.toolResponseMetadata) {
    return window.claude.toolResponseMetadata;
  }
  // FrontMCP direct injection (for testing/ext-apps)
  if (typeof window !== 'undefined' && window.__mcpToolResponseMetadata) {
    return window.__mcpToolResponseMetadata;
  }
  return null;
};

// Subscribe to tool response metadata changes (for inline mode injection)
FrontMcpBridge.prototype.onToolResponseMetadata = function(callback) {
  var self = this;
  var called = false;

  // Check if already available
  var existing = self.getToolResponseMetadata();
  if (existing) {
    called = true;
    callback(existing);
  }

  // Set up property interceptors for OpenAI
  if (typeof window !== 'undefined') {
    // OpenAI: Intercept toolResponseMetadata assignment
    if (!window.__frontmcpMetadataIntercepted) {
      window.__frontmcpMetadataIntercepted = true;
      window.__frontmcpMetadataCallbacks = [];

      // Create openai object if it doesn't exist
      if (!window.openai) window.openai = {};

      var originalMetadata = window.openai.toolResponseMetadata;
      Object.defineProperty(window.openai, 'toolResponseMetadata', {
        get: function() { return originalMetadata; },
        set: function(val) {
          originalMetadata = val;
          log('toolResponseMetadata set, notifying ' + window.__frontmcpMetadataCallbacks.length + ' listeners');
          for (var i = 0; i < window.__frontmcpMetadataCallbacks.length; i++) {
            try { window.__frontmcpMetadataCallbacks[i](val); } catch(e) {}
          }
        },
        configurable: true
      });
    }

    // Register callback wrapper (store reference for unsubscribe)
    var wrapper = function(metadata) {
      if (!called) {
        called = true;
        callback(metadata);
      }
    };
    window.__frontmcpMetadataCallbacks.push(wrapper);

    // Return unsubscribe function that removes the wrapper (not the original callback)
    return function() {
      if (window.__frontmcpMetadataCallbacks) {
        var idx = window.__frontmcpMetadataCallbacks.indexOf(wrapper);
        if (idx !== -1) window.__frontmcpMetadataCallbacks.splice(idx, 1);
      }
    };
  }

  // Return no-op unsubscribe for non-window environments
  return function() {};
};

FrontMcpBridge.prototype.callTool = function(name, args) {
  // Priority 1: Direct OpenAI SDK call (most reliable in OpenAI iframe)
  // This bypasses adapter abstraction for maximum compatibility
  if (typeof window !== 'undefined' && window.openai && typeof window.openai.callTool === 'function') {
    log('callTool: Using OpenAI SDK directly');
    return window.openai.callTool(name, args);
  }

  // Priority 2: Use adapter (if initialized and supports tool calls)
  if (this._adapter && this._adapter.capabilities && this._adapter.capabilities.canCallTools) {
    log('callTool: Using adapter ' + this._adapter.id);
    return this._adapter.callTool(this._context, name, args);
  }

  // Not initialized or no tool support
  if (!this._adapter) {
    return Promise.reject(new Error('Bridge not initialized. Wait for bridge:ready event.'));
  }
  return Promise.reject(new Error('Tool calls not supported on this platform (' + this._adapter.id + ')'));
};

FrontMcpBridge.prototype.sendMessage = function(content) {
  if (!this._adapter) return Promise.reject(new Error('Not initialized'));
  return this._adapter.sendMessage(this._context, content);
};

FrontMcpBridge.prototype.openLink = function(url) {
  if (!this._adapter) return Promise.reject(new Error('Not initialized'));
  if (!isOpenableLink(url)) return Promise.reject(new Error('openLink refuses javascript:, vbscript:, data:, blob: and file: URLs'));
  return this._adapter.openLink(this._context, url);
};

FrontMcpBridge.prototype.requestDisplayMode = function(mode) {
  if (!this._adapter) return Promise.reject(new Error('Not initialized'));
  var self = this;
  return this._adapter.requestDisplayMode(this._context, mode).then(function(result) {
    // The host may set another mode than the one asked for, e.g. when it refuses the change.
    var setMode = result && result.mode;
    if (${JSON.stringify(MCP_APPS_DISPLAY_MODES)}.indexOf(setMode) !== -1) self._context.hostContext.displayMode = setMode;
  });
};

// Report a desired widget size to the host. \`size\` is { height?, width?, aspectRatio? }.
// Per-adapter behaviour: Claude/generic no-op (host measures the DOM),
// ext-apps sends ui/notifications/size-changed, OpenAI forwards to its SDK when available.
FrontMcpBridge.prototype.setSize = function(size) {
  if (!this._adapter) return Promise.reject(new Error('Not initialized'));
  if (!this._adapter.setSize) return Promise.resolve();
  return this._adapter.setSize(this._context, size || {});
};

FrontMcpBridge.prototype.requestClose = function() {
  if (!this._adapter) return Promise.reject(new Error('Not initialized'));
  return this._adapter.requestClose(this._context);
};

FrontMcpBridge.prototype.setWidgetState = function(state) {
  Object.assign(this._context.widgetState, state);
  this._saveWidgetState();
};

FrontMcpBridge.prototype.onContextChange = function(callback) {
  var listeners = this._context.contextListeners;
  listeners.push(callback);
  return function() {
    var idx = listeners.indexOf(callback);
    if (idx !== -1) listeners.splice(idx, 1);
  };
};

FrontMcpBridge.prototype.onToolResult = function(callback) {
  var listeners = this._context.toolResultListeners;
  listeners.push(callback);
  return function() {
    var idx = listeners.indexOf(callback);
    if (idx !== -1) listeners.splice(idx, 1);
  };
};

// ==================== data-tool-call Click Handler ====================

FrontMcpBridge.prototype._setupDataToolCallHandler = function() {
  var self = this;

  document.addEventListener('click', function(e) {
    // Find the closest element with data-tool-call attribute
    var target = e.target;
    while (target && target !== document) {
      if (target.hasAttribute && target.hasAttribute('data-tool-call')) {
        var toolName = target.getAttribute('data-tool-call');
        var argsAttr = target.getAttribute('data-tool-args');
        var args = {};

        try {
          if (argsAttr) {
            args = JSON.parse(argsAttr);
          }
        } catch (parseErr) {
          console.error('[frontmcp] Failed to parse data-tool-args:', parseErr);
        }

        log('data-tool-call clicked: ' + toolName);

        // Show loading state - save original content first
        var originalContent = target.innerHTML;
        var originalDisabled = target.disabled;
        target.disabled = true;
        target.classList.add('opacity-50', 'cursor-not-allowed');

        // Add spinner for buttons
        var spinner = '<svg class="animate-spin -ml-1 mr-2 h-4 w-4 inline" style="width:1em;height:1em;vertical-align:-0.125em" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>';
        if (target.tagName === 'BUTTON') {
          target.innerHTML = spinner + 'Loading...';
        }

        // Helper to reset button state
        function resetButton() {
          target.innerHTML = originalContent;
          target.disabled = originalDisabled;
          target.classList.remove('opacity-50', 'cursor-not-allowed');
        }

        // Determine how to call the tool
        var toolCallPromise;

        // Priority 1: Direct OpenAI SDK call (bypasses adapter abstraction)
        if (typeof window !== 'undefined' && window.openai && typeof window.openai.callTool === 'function') {
          log('Using OpenAI SDK directly for tool call');
          toolCallPromise = window.openai.callTool(toolName, args);
        }
        // Priority 2: Use adapter (if it supports tool calls)
        else if (self.hasCapability('canCallTools')) {
          log('Using adapter for tool call');
          toolCallPromise = self.callTool(toolName, args);
        }
        // No tool call capability
        else {
          console.error('[frontmcp] Tool calls not supported on this platform (' + self.adapterId + ')');
          resetButton();
          target.dispatchEvent(new CustomEvent('tool:error', {
            detail: { name: toolName, args: args, error: 'Tool calls not supported on this platform' },
            bubbles: true
          }));
          e.preventDefault();
          return;
        }

        // Handle the tool call result
        toolCallPromise.then(function(result) {
          log('Tool call succeeded: ' + toolName);
          resetButton();

          // Update bridge state to trigger widget re-render
          // React isn't hydrated in OpenAI iframe, so useState doesn't work
          // Instead, we use the bridge's reactive state system
          if (result && window.__frontmcp && window.__frontmcp.bridge && typeof window.__frontmcp.bridge.setWidgetState === 'function') {
            var newData = result.structuredContent || result;
            log('Updating bridge state with new data');
            window.__frontmcp.bridge.setWidgetState(newData);
          }

          // Dispatch success event
          target.dispatchEvent(new CustomEvent('tool:success', {
            detail: { name: toolName, args: args, result: result },
            bubbles: true
          }));
        }).catch(function(err) {
          console.error('[frontmcp] Tool call failed: ' + toolName, err);
          resetButton();
          // Dispatch error event
          target.dispatchEvent(new CustomEvent('tool:error', {
            detail: { name: toolName, args: args, error: err.message || err },
            bubbles: true
          }));
        });

        // Prevent default behavior (e.g., form submission)
        e.preventDefault();
        return;
      }
      target = target.parentElement;
    }
  }, true); // Use capture phase to handle before React handlers
};
`.trim();
}

const MAX_MINIFY_CODE_LENGTH = 500000;

/**
 * Simple JS minification: drops indentation, blank lines and whole-line comments.
 */
function minifyJS(code: string): string {
  // Guard against oversized inputs
  if (code.length > MAX_MINIFY_CODE_LENGTH) {
    return code;
  }

  // Line-based on purpose: string literals (messages, selectors, URLs) must reach the page
  // unchanged, and line breaks are kept so automatic semicolon insertion behaves as written.
  const out: string[] = [];
  let inBlockComment = false;
  for (const raw of code.split('\n')) {
    const line = raw.trim();
    if (inBlockComment) {
      if (line.includes('*/')) inBlockComment = false;
      continue;
    }
    if (line === '' || line.startsWith('//')) continue;
    if (line.startsWith('/*')) {
      if (!line.includes('*/')) inBlockComment = true;
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

/**
 * Generate platform-specific bundle IIFE.
 *
 * @example ChatGPT-specific bundle
 * ```typescript
 * const script = generatePlatformBundle('chatgpt');
 * ```
 */
export function generatePlatformBundle(
  platform: 'chatgpt' | 'claude' | 'gemini' | 'universal',
  options: Omit<IIFEGeneratorOptions, 'adapters'> = {},
): string {
  const platformAdapters: Record<string, IIFEGeneratorOptions['adapters']> = {
    chatgpt: ['openai', 'generic'],
    claude: ['claude', 'generic'],
    gemini: ['gemini', 'generic'],
    universal: ['openai', 'ext-apps', 'claude', 'gemini', 'generic'],
  };

  return generateBridgeIIFE({
    ...options,
    adapters: platformAdapters[platform],
  });
}

/**
 * Pre-generated universal bridge script (includes all adapters).
 * Use this for the simplest integration.
 */
export const UNIVERSAL_BRIDGE_SCRIPT = generateBridgeIIFE();

/**
 * Pre-generated bridge scripts wrapped in script tags.
 */
export const BRIDGE_SCRIPT_TAGS = {
  universal: `<script>${UNIVERSAL_BRIDGE_SCRIPT}</script>`,
  chatgpt: `<script>${generatePlatformBundle('chatgpt')}</script>`,
  claude: `<script>${generatePlatformBundle('claude')}</script>`,
  gemini: `<script>${generatePlatformBundle('gemini')}</script>`,
};
