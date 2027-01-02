/**
 * IIFE Generator for FrontMcpBridge Runtime
 *
 * Generates vanilla JavaScript IIFE scripts that can be embedded
 * in HTML templates for runtime platform detection and bridge setup.
 *
 * @packageDocumentation
 */

/**
 * The `_meta` key the bridge sets on a widget's own `tools/call`, so the server answers with the
 * data and does not render the tool's page again into a widget that is already on screen.
 */
export const WIDGET_CALL_META_KEY = 'frontmcp/widgetCall';

/** How long a widget waits for a request that the host may ask a person to allow: a tool call, a message, a link. */
export const PERSON_ANSWER_TIMEOUT_MS = 300_000;

/** The version of the MCP Apps specification a widget speaks, sent to the host in `ui/initialize`. */
export const MCP_APPS_PROTOCOL_VERSION = '2026-01-26';

/** The display modes a widget supports, declared to an MCP Apps host in `ui/initialize`. */
export const MCP_APPS_DISPLAY_MODES = ['inline', 'fullscreen', 'pip'] as const;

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
  parts.push('  if (window.FrontMcpBridge !== bridge) return;');
  parts.push('  window.dispatchEvent(new CustomEvent("bridge:ready", { detail: { adapter: bridge.adapterId } }));');
  // The display mode the tool's `ui.displayMode` asks for, requested only from a host that offers it
  parts.push('  if (window.__mcpDisplayMode) bridge.requestDisplayMode(window.__mcpDisplayMode).catch(function() {});');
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

  // Inject loading indicator into #root while esm.sh modules download.
  // This runs synchronously in <head>, so #root may not exist yet.
  // Use DOMContentLoaded or direct access if body is already available.
  parts.push('function __showLoading() {');
  parts.push('  var root = document.getElementById("root");');
  parts.push('  if (root && !root.hasChildNodes()) {');
  parts.push(
    '    root.innerHTML = \'<div style="display:flex;align-items:center;justify-content:center;padding:2rem;color:#6b7280;font-family:system-ui,sans-serif"><div style="text-align:center"><div style="width:24px;height:24px;border:2px solid #e5e7eb;border-top-color:#3b82f6;border-radius:50%;animation:__spin 0.6s linear infinite;margin:0 auto 12px"></div><div style="font-size:0.875rem">Loading widget...</div></div></div><style>@keyframes __spin{to{transform:rotate(360deg)}}</style>\';',
  );
  parts.push('  }');
  parts.push('}');
  parts.push('if (document.readyState === "loading") {');
  parts.push('  document.addEventListener("DOMContentLoaded", __showLoading);');
  parts.push('} else {');
  parts.push('  __showLoading();');
  parts.push('}');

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
 * `<html>`, `<body>` and `#root` that reports the document height to the host
 * via `bridge.setSize(...)`.
 *
 * The height is `<html>` measured at `height: fit-content`, extended by any
 * content overflowing `<body>` and clamped by a px `max-height` on `<html>`. That
 * counts body margins and margins collapsed through it, shrinks when content
 * does (unlike `scrollHeight`, which never drops below the frame), and keeps the
 * `preferredHeight` / `minHeight` / `maxHeight` CSS as the floor and ceiling.
 *
 * Reports wait for the bridge to initialize — in an ext-apps host a request sent
 * before `ui/initialize` is answered is rejected — and one is sent on
 * `bridge:ready`. A report the host rejected is not remembered, so the same
 * height is sent again on the next observation.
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

function __measureHeight() {
  // <html> at fit-content includes body margins and collapsed child margins;
  // content overflowing a fixed-height body is added; a px max-height clamps.
  var de = document.documentElement;
  var body = document.body;
  if (!de || !body) return 0;
  var prev = de.style.height;
  de.style.height = 'fit-content';
  var dr = de.getBoundingClientRect();
  var br = body.getBoundingClientRect();
  var h = Math.max(dr.height, br.top + body.scrollHeight + Math.max(0, dr.bottom - br.bottom) - dr.top);
  de.style.height = prev;
  var maxHeight = getComputedStyle(de).maxHeight;
  var mx = maxHeight && maxHeight.slice(-2) === 'px' ? parseFloat(maxHeight) : NaN;
  return Math.ceil(isNaN(mx) ? h : Math.min(h, mx));
}

function __initAutoResize() {
  if (typeof window === 'undefined') return;
  // Idempotent: a re-injected IIFE must not stack observers.
  if (window.__mcpAutoResizeInit) return;
  window.__mcpAutoResizeInit = true;
  var sizing = window.__mcpWidgetSizing || {};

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
    if (!document.body) return;
    var targets = [document.documentElement, document.body];
    var root = document.getElementById('root');
    if (root) targets.push(root);

    var rafId = null;
    var lastReported = -1;
    var lastBeyondFrame = 0;
    function report() {
      rafId = null;
      try {
        // Before the handshake an ext-apps host can't receive the report; the
        // bridge:ready listener below sends it once the bridge is up.
        if (window.FrontMcpBridge && window.FrontMcpBridge.initialized === false) return;
        var height = __measureHeight();
        var width = Math.ceil(document.documentElement.getBoundingClientRect().width);
        if (height === lastReported || height <= 0) return;
        // A page as high as its frame plus a margin (100vh) would grow with each report
        var beyondFrame = height - window.innerHeight;
        var frameFollows = window.innerHeight === lastReported;
        if (frameFollows && beyondFrame > 0 && beyondFrame === lastBeyondFrame) return;
        lastBeyondFrame = beyondFrame;
        lastReported = height;
        var payload = { height: height, width: width };
        if (sizing.aspectRatio != null) payload.aspectRatio = sizing.aspectRatio;
        if (window.FrontMcpBridge && typeof window.FrontMcpBridge.setSize === 'function') {
          window.FrontMcpBridge.setSize(payload).catch(function() {
            // Forget a rejected report so the same height is sent again.
            if (lastReported === height) lastReported = -1;
          });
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
      for (var i = 0; i < targets.length; i++) ro.observe(targets[i]);
      window.__mcpResizeObserver = ro;
    } catch (e) {}
    // Report once the bridge is ready (the report scheduled below is skipped
    // while the handshake is still pending).
    var readySent = false;
    window.addEventListener('bridge:ready', function() {
      if (readySent) return;
      readySent = true;
      schedule();
    });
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

// The names MCP Apps has for these fields, and the ones FrontMCP had for them before
var HOST_CONTEXT_NAMES = { timeZone: 'timezone', safeAreaInsets: 'safeArea', containerDimensions: 'viewport' };

function withBothNames(hostContext) {
  var named = Object.assign({}, hostContext);
  for (var name in HOST_CONTEXT_NAMES) {
    var alias = HOST_CONTEXT_NAMES[name];
    if (named[name] !== undefined) named[alias] = named[name];
    else if (named[alias] !== undefined) named[name] = named[alias];
  }
  return named;
}

function __applyHostTheme(theme) {
  // Follow a host-supplied theme: <meta name="color-scheme"> sets the frame's
  // canvas and form controls (a widget's own :root color-scheme still wins),
  // <html data-theme> is a styling hook. The OS fallback is never written.
  if (theme !== 'light' && theme !== 'dark') return;
  if (typeof document === 'undefined' || !document.documentElement) return;
  try {
    var meta = document.querySelector('meta[name="color-scheme"]');
    var head = document.head || document.getElementsByTagName('head')[0];
    if (!meta && head) {
      meta = document.createElement('meta');
      meta.setAttribute('name', 'color-scheme');
      head.appendChild(meta);
    }
    if (meta) meta.setAttribute('content', theme);
    document.documentElement.setAttribute('data-theme', theme);
  } catch (e) {}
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
    function takeData(globals) {
      if (globals.toolInput !== undefined && globals.toolInput !== null) {
        context.toolInput = globals.toolInput;
        window.dispatchEvent(new CustomEvent('tool:input', { detail: { arguments: context.toolInput } }));
      }
      if (globals.toolOutput !== undefined && globals.toolOutput !== null) {
        context.structuredContent = globals.toolOutput;
        context.notifyToolResult(globals.toolOutput);
      }
    }
    // What came while the MCP Apps handshake was waited for
    takeData(sdk);
    // The Apps SDK re-dispatches the changed globals in an 'openai:set_globals' event.
    window.addEventListener('openai:set_globals', function(event) {
      if (!context.sdk) return;
      var globals = (event && event.detail && event.detail.globals) || window.openai || {};
      takeData(globals);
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
  updateModelContext: function(context, data, merge) {
    if (typeof context.sdk.setWidgetState !== 'function') {
      return Promise.reject(new Error('Model context update not supported'));
    }
    // ChatGPT shows the model the \`modelContent\` of the widget state, and keeps it when the page is loaded again.
    var isObject = function(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); };
    var last = this.lastUpdate ? this.lastUpdate.content : (context.sdk.widgetState || {}).modelContent;
    var modelContent = isObject(data) && merge !== false ? Object.assign({}, isObject(last) && last, data) : data;
    var self = this;
    var update = { content: modelContent, before: this.lastUpdate };
    this.lastUpdate = update;
    return new Promise(function(resolve) {
      resolve(context.sdk.setWidgetState(Object.assign({}, context.sdk.widgetState, { modelContent: modelContent })));
    }).then(function(result) {
      update.before = undefined;
      return result;
    }, function(err) {
      update.refused = true;
      while (self.lastUpdate && self.lastUpdate.refused) self.lastUpdate = self.lastUpdate.before;
      throw err;
    });
  },
  openLink: function(context, url) {
    window.open(url, '_blank', 'noopener,noreferrer');
    return Promise.resolve();
  },
  requestDisplayMode: function(context, mode) {
    if (window.openai && typeof window.openai.requestDisplayMode === 'function') {
      return Promise.resolve(window.openai.requestDisplayMode({ mode: mode }));
    }
    return Promise.resolve();
  },
  setSize: function(context, size) {
    try {
      if (typeof context.sdk.notifyIntrinsicHeight === 'function' && size && typeof size.height === 'number') {
        context.sdk.notifyIntrinsicHeight(size.height);
      }
    } catch (e) {}
    return Promise.resolve();
  },
  requestClose: function(context) {
    return Promise.resolve(typeof context.sdk.requestClose === 'function' ? context.sdk.requestClose() : undefined);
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
  // Before window.openai: ChatGPT has both, and calls this one the standard
  priority: 110,
  capabilities: Object.assign({}, DEFAULT_CAPABILITIES, { canPersistState: true, hasNetworkAccess: true }),
  trustedOrigins: ${originsArray},
  trustedOrigin: null,
  originTrustPending: false,
  pendingRequests: Object.create(null),
  requestId: 0,
  hostCapabilities: {},
  handshakeSettled: false,
  hasLeft: false,
  pendingSize: null,
  modelContext: null,
  canHandle: function() {
    if (typeof window === 'undefined') return false;
    if (window.parent === window) return false;

    // Explicit ext-apps marker
    if (window.__mcpPlatform === 'ext-apps') return true;
    if (window.__extAppsInitialized) return true;

    // Claude MCP Apps mode (2026+) - uses ext-apps protocol
    if (window.__mcpAppsEnabled) return true;

    // Legacy Claude detection - defer to ClaudeAdapter
    if (window.claude) return false;
    if (window.__claudeArtifact) return false;
    if (window.__mcpPlatform === 'claude') return false;
    if (typeof location !== 'undefined') {
      try {
        var url = new URL(location.href);
        var hostname = url.hostname.toLowerCase();
        var isClaudeHost = hostname === 'claude.ai' || (hostname.length > 10 && hostname.slice(-10) === '.claude.ai');
        var isAnthropicHost = hostname === 'anthropic.com' || (hostname.length > 14 && hostname.slice(-14) === '.anthropic.com');
        if (isClaudeHost || isAnthropicHost) return false;
      } catch (e) {
        // If URL parsing fails, fall through to other checks
      }
    }

    // Do NOT default to true for any iframe
    return false;
  },
  initialize: function(context) {
    var self = this;
    context.extApps = this;

    this.listener = function(event) {
      self.handleMessage(context, event);
    };
    window.addEventListener('message', this.listener);
    this.acceptEarlierHost(context);

    // Defer handshake until after the document is fully loaded.
    // During document.write() (used by the sandbox proxy), postMessage
    // from the inner iframe may not reach the parent. Waiting for DOMContentLoaded
    // or using setTimeout ensures the iframe is fully attached.
    return new Promise(function(resolve) {
      function doHandshake() {
        self.sendHandshake(context).then(resolve, resolve);
      }
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', doHandshake);
      } else {
        setTimeout(doHandshake, 0);
      }
    });
  },
  handleMessage: function(context, event) {
    if (event.source !== window.parent) return;
    if (!this.isOriginTrusted(event.origin)) return;
    var data = event.data;
    if (!data || typeof data !== 'object' || data.jsonrpc !== '2.0') return;
    // Once window.openai is used, only an answer to the handshake counts
    if (this.hasLeft && !this.pendingRequests[data.id]) return;

    if ('id' in data && (data.result !== undefined || data.error !== undefined)) {
      var pending = this.pendingRequests[data.id];
      if (pending) {
        clearTimeout(pending.timeout);
        delete this.pendingRequests[data.id];
        if (data.error) {
          var error = new Error(data.error.message + ' (code: ' + data.error.code + ')');
          error.code = data.error.code;
          pending.reject(error);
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
    var answer = { jsonrpc: '2.0', id: request.id, result: {} };
    if (request.method === 'ui/resource-teardown') {
      // The host is about to unmount the view; reply once listeners have cleaned up.
      window.dispatchEvent(new CustomEvent('bridge:teardown', { detail: {} }));
    } else if (request.method !== 'ping') {
      answer = { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } };
    }
    window.parent.postMessage(answer, origin);
  },
  handleNotification: function(context, notification) {
    var params = notification.params || {};
    switch (notification.method) {
      case 'ui/notifications/tool-input':
        context.toolInput = params.arguments || {};
        window.dispatchEvent(new CustomEvent('tool:input', { detail: { arguments: context.toolInput } }));
        break;
      case 'ui/notifications/tool-input-partial':
        // Streaming: merge partial input with existing
        context.toolInput = Object.assign({}, context.toolInput, params.arguments || {});
        window.dispatchEvent(new CustomEvent('tool:input-partial', { detail: { arguments: context.toolInput } }));
        break;
      case 'ui/notifications/tool-result':
        var resultOutput = extractToolOutput(params);
        context.toolOutput = resultOutput;
        context.structuredContent = params.structuredContent;
        window.__mcpToolResponseMetadata = params._meta;
        context.notifyToolResult(resultOutput);
        window.dispatchEvent(new CustomEvent('tool:result', { detail: params }));
        break;
      case 'ui/notifications/host-context-changed':
        params = withBothNames(params);
        // Also for the page of a later call, which takes the context from the handshake
        var handshake = (window.__frontmcpHandshake || {}).result;
        if (handshake) handshake.hostContext = Object.assign({}, handshake.hostContext, params);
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
      var isTrusted = this.trustedOrigins.indexOf(origin) !== -1;
      if (isTrusted && !this.trustedOrigin) this.trustedOrigin = origin;
      return isTrusted;
    }
    // Trust-on-first-use: trust first message origin.
    // SECURITY WARNING: For production, always configure trustedOrigins.
    if (!this.trustedOrigin) {
      // Guard against race condition where multiple messages arrive simultaneously
      if (this.originTrustPending) {
        return false;
      }
      if (window.parent !== window && origin) {
        this.originTrustPending = true;
        this.trustedOrigin = origin;
        this.originTrustPending = false; // Reset after successful trust establishment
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
  sendHandshake: function(context) {
    // Send ui/initialize using '*' as target origin since TOFU hasn't
    // been established yet. The response from the host will establish
    // TOFU trust via handleMessage → isOriginTrusted.
    var self = this;
    if (this.acceptEarlierHost(context)) return Promise.resolve();
    var id = ++this.requestId;
    // A host with window.openai that knows MCP Apps answers at once; an old one never does
    var patience = findOpenAiAdapter() ? 1000 : 10000;
    var params = {
      appInfo: { name: 'FrontMCP Widget', version: '1.0.0' },
      appCapabilities: { tools: { listChanged: false }, availableDisplayModes: ${JSON.stringify(MCP_APPS_DISPLAY_MODES)} },
      protocolVersion: '${MCP_APPS_PROTOCOL_VERSION}'
    };

    return new Promise(function(resolve, reject) {
      var timeout = setTimeout(function() {
        // Not fatal: the host may still answer, and sends the tool's data only after that
        self.settleHandshake();
        resolve();
      }, patience);

      // The host knows MCP Apps and said no: the widget goes on without a host, and without its window.openai
      function endRefused() {
        if (self.hasLeft) return;
        window.__frontmcpHandshake = { refused: true };
        self.settleHandshake();
        resolve();
      }

      self.pendingRequests[id] = {
        resolve: function(result) {
          var isValid = isRecord(result) && isRecordOrMissing(result.hostCapabilities) && isRecordOrMissing(result.hostContext);
          if (!isValid) return endRefused();
          var isKnownHost = Boolean((window.__frontmcpHandshake || {}).result);
          result = Object.assign({}, result, { hostContext: withBothNames(result.hostContext) });
          window.__frontmcpHandshake = { origin: self.trustedOrigin, result: result };
          self.acceptHost(context, result);
          if (self.hasLeft) {
            self.hasLeft = false;
            context.returnToExtApps();
          }
          if (isKnownHost) return resolve();
          // Send ui/notifications/initialized to tell the host the view is ready.
          // Per MCP Apps spec, the host waits for this before sending tool-result.
          var targetOrigin = self.trustedOrigin || '*';
          window.parent.postMessage({
            jsonrpc: '2.0',
            method: 'ui/notifications/initialized',
            params: {}
          }, targetOrigin);
          resolve();
        },
        reject: function(err) {
          if (err.code !== -32601) return endRefused();
          // Method not found: like a host that never answers
          self.settleHandshake();
          resolve();
        },
        timeout: timeout
      };

      // Use '*' for the initial handshake — we don't know the host origin yet.
      // The sandbox proxy will relay this to the host.
      window.parent.postMessage({
        jsonrpc: '2.0', id: id, method: 'ui/initialize', params: params
      }, '*');
    });
  },
  // A page a call's result brought replaces the one that shook hands, in the same window
  acceptEarlierHost: function(context) {
    var earlier = window.__frontmcpHandshake;
    if (!earlier || !this.isOriginTrusted(earlier.origin)) return false;
    this.acceptHost(context, earlier.result);
    return true;
  },
  performHandshake: function(context) {
    return this.sendHandshake(context);
  },
  acceptHost: function(context, result) {
    this.hostCapabilities = result.hostCapabilities || {};
    this.capabilities = Object.assign({}, this.capabilities, {
      canCallTools: Boolean(this.hostCapabilities.serverTools || this.hostCapabilities.serverToolProxy),
      canSendMessages: true,
      canOpenLinks: Boolean(this.hostCapabilities.openLinks || this.hostCapabilities.openLink),
      supportsDisplayModes: true
    });
    // Notify (not a silent merge) so onContextChange listeners and the host theme see the handshake's context.
    if (result.hostContext) context.notifyContextChange(result.hostContext);
    this.settleHandshake();
  },
  // The host may answer the handshake later, and is used from then on
  leave: function() {
    this.hasLeft = true;
  },
  settleHandshake: function() {
    // Deliver the latest size requested while no host origin was trusted.
    this.handshakeSettled = true;
    var pending = this.pendingSize;
    if (!pending) return;
    this.pendingSize = null;
    this.sendNotification('ui/notifications/size-changed', pending.params).then(function(result) {
      for (var i = 0; i < pending.waiters.length; i++) pending.waiters[i].resolve(result);
    }, function(err) {
      for (var i = 0; i < pending.waiters.length; i++) pending.waiters[i].reject(err);
    });
  },
  callTool: function(context, name, args) {
    if (!this.hostCapabilities.serverTools && !this.hostCapabilities.serverToolProxy) {
      return Promise.reject(new Error('Server tool proxy not supported'));
    }
    // Per ext-apps spec: use standard MCP method 'tools/call' (not 'ui/callServerTool')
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
    if (!this.handshakeSettled && !this.trustedOrigin && this.trustedOrigins.length === 0) {
      // No host origin yet: keep only the latest size and send it when the
      // handshake settles; every caller's promise follows that one request.
      var self = this;
      if (!this.pendingSize) this.pendingSize = { params: params, waiters: [] };
      this.pendingSize.params = params;
      return new Promise(function(resolve, reject) {
        self.pendingSize.waiters.push({ resolve: resolve, reject: reject });
      });
    }
    return this.sendNotification('ui/notifications/size-changed', params);
  },
  requestClose: function(context) {
    // The host decides whether to tear the view down; it answers with ui/resource-teardown if it does.
    return this.sendNotification('ui/notifications/request-teardown', {});
  },
  // Extended ext-apps methods (full specification)
  updateModelContext: function(context, data, merge) {
    if (!this.hostCapabilities.updateModelContext && !this.hostCapabilities.modelContextUpdate) {
      return Promise.reject(new Error('Model context update not supported'));
    }
    // The host keeps only the latest update, so an object merges into the last one here.
    var isObject = data !== null && typeof data === 'object' && !Array.isArray(data);
    var modelContext = isObject && merge !== false ? Object.assign({}, this.modelContext, data) : data;
    this.modelContext = isObject ? modelContext : null;
    var text = typeof modelContext === 'string' ? modelContext : JSON.stringify(modelContext);
    var params = { content: [{ type: 'text', text: text }] };
    if (isObject) params.structuredContent = modelContext;
    return this.sendRequest('ui/update-model-context', params);
  },
  log: function(context, level, message, data) {
    if (!this.hostCapabilities.logging) {
      // Fallback to console logging if host doesn't support it
      var logFn = console[level] || console.log;
      logFn('[Widget] ' + message, data);
      return Promise.resolve();
    }
    return this.sendNotification('notifications/message', {
      level: level === 'warn' ? 'warning' : level,
      data: data === undefined ? message : { message: message, data: data }
    });
  },
  registerTool: function(context, name, description, inputSchema) {
    if (!this.hostCapabilities.widgetTools) {
      return Promise.reject(new Error('Widget tool registration not supported'));
    }
    return this.sendRequest('ui/registerTool', { name: name, description: description, inputSchema: inputSchema });
  },
  unregisterTool: function(context, name) {
    if (!this.hostCapabilities.widgetTools) {
      return Promise.reject(new Error('Widget tool unregistration not supported'));
    }
    return this.sendRequest('ui/unregisterTool', { name: name });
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

    // If MCP Apps is enabled, let ext-apps adapter handle it
    if (window.__mcpAppsEnabled) return false;
    if (window.__mcpPlatform === 'ext-apps') return false;
    if (window.__extAppsInitialized) return false;

    // Legacy Claude detection
    if (window.__mcpPlatform === 'claude') return true;
    if (window.claude) return true;
    if (window.__claudeArtifact) return true;
    if (typeof location !== 'undefined') {
      try {
        var url = new URL(location.href);
        var hostname = url.hostname.toLowerCase();
        var isClaudeHost = hostname === 'claude.ai' || (hostname.length > 10 && hostname.slice(-10) === '.claude.ai');
        var isAnthropicHost = hostname === 'anthropic.com' || (hostname.length > 14 && hostname.slice(-14) === '.anthropic.com');
        if (isClaudeHost || isAnthropicHost) return true;
      } catch (e) {
        // If URL parsing fails, fall through
      }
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

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isRecordOrMissing(value) {
  return value === undefined || isRecord(value);
}

// Only for a host that has not answered the MCP Apps handshake, not even with a refusal
function findOpenAiAdapter() {
  if (window.__frontmcpHandshake) return undefined;
  return ADAPTERS.filter(function(adapter) { return adapter.id === 'openai' && adapter.canHandle(); })[0];
}

// Also where the handshake offers no serverTools, as it may be in ChatGPT; never after a refusal
function canCallThroughOpenAi() {
  var refused = window.__frontmcpHandshake && window.__frontmcpHandshake.refused;
  return !refused && Boolean(window.openai) && typeof window.openai.callTool === 'function';
}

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
    hostContext: withBothNames({
      theme: detectTheme(),
      displayMode: 'inline',
      locale: detectLocale(),
      userAgent: detectUserAgent(),
      safeArea: DEFAULT_SAFE_AREA,
      viewport: detectViewport()
    }),
    toolInput: {},
    toolOutput: undefined,
    structuredContent: undefined,
    widgetState: {},
    contextListeners: [],
    toolResultListeners: [],
    notifyContextChange: function(changes) {
      Object.assign(this.hostContext, changes);
      if (changes && changes.theme) __applyHostTheme(changes.theme);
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
    return !/^(javascript|vbscript|data|blob|file):$/.test(new URL(url).protocol);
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
    // An older ChatGPT has only window.openai, and leaves the handshake without an answer
    var openAiAdapter = self._adapter.id === 'ext-apps' && findOpenAiAdapter();
    // The page of a call may have replaced this one meanwhile, with a bridge of its own
    if (!openAiAdapter || window.FrontMcpBridge !== self) return;
    var extAppsAdapter = self._adapter;
    self._context.returnToExtApps = function() {
      self._adapter = extAppsAdapter;
      self._context.sdk = null;
    };
    extAppsAdapter.leave();
    self._adapter = openAiAdapter;
    return openAiAdapter.initialize(self._context);
  }).then(function() {
    self._initialized = true;
    if (window.FrontMcpBridge !== self) return;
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
FrontMcpBridge.prototype.hasCapability = function(cap) {
  if (cap === 'canCallTools' && canCallThroughOpenAi()) return true;
  return this._adapter && this._adapter.capabilities[cap] === true;
};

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
  if (this._adapter && this._adapter.capabilities && this._adapter.capabilities.canCallTools) {
    log('callTool: Using adapter ' + this._adapter.id);
    return this._adapter.callTool(this._context, name, args);
  }

  if (canCallThroughOpenAi()) {
    log('callTool: Using window.openai');
    return window.openai.callTool(name, args);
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

// Extended ext-apps methods (full specification)
FrontMcpBridge.prototype.updateModelContext = function(context, merge) {
  if (!this._adapter) return Promise.reject(new Error('Not initialized'));
  if (!this._adapter.updateModelContext) {
    return Promise.reject(new Error('updateModelContext not supported on this platform'));
  }
  return this._adapter.updateModelContext(this._context, context, merge);
};

FrontMcpBridge.prototype.log = function(level, message, data) {
  if (!this._adapter) return Promise.reject(new Error('Not initialized'));
  if (!this._adapter.log) {
    // Fallback to console
    var logFn = console[level] || console.log;
    logFn('[Widget] ' + message, data);
    return Promise.resolve();
  }
  return this._adapter.log(this._context, level, message, data);
};

FrontMcpBridge.prototype.registerTool = function(name, description, inputSchema) {
  if (!this._adapter) return Promise.reject(new Error('Not initialized'));
  if (!this._adapter.registerTool) {
    return Promise.reject(new Error('registerTool not supported on this platform'));
  }
  return this._adapter.registerTool(this._context, name, description, inputSchema);
};

FrontMcpBridge.prototype.unregisterTool = function(name) {
  if (!this._adapter) return Promise.reject(new Error('Not initialized'));
  if (!this._adapter.unregisterTool) {
    return Promise.reject(new Error('unregisterTool not supported on this platform'));
  }
  return this._adapter.unregisterTool(this._context, name);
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

        if (self.hasCapability('canCallTools') || canCallThroughOpenAi()) {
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

/**
 * Maximum code length for JS minification (ReDoS prevention).
 */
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
