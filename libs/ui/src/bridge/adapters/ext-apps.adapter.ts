/**
 * ext-apps (SEP-1865) Platform Adapter
 *
 * Implements the MCP Apps Extension protocol (SEP-1865) for embedded
 * widget communication with AI hosts via JSON-RPC 2.0 over postMessage.
 *
 * @see https://github.com/modelcontextprotocol/ext-apps
 * @packageDocumentation
 */

import {
  MCP_APPS_DISPLAY_MODES,
  MCP_APPS_PROTOCOL_VERSION,
  PERSON_ANSWER_TIMEOUT_MS,
  WIDGET_CALL_META_KEY,
} from '@frontmcp/uipack/bridge-runtime';

import { NoAnswerError } from '../core/no-answer.error';
import type {
  AdapterConfig,
  DisplayMode,
  ExtAppsHostContextChangeParams,
  ExtAppsInitializeParams,
  ExtAppsInitializeResult,
  ExtAppsToolInputParams,
  ExtAppsToolResultParams,
  HostContext,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  WidgetSize,
} from '../types';
import { BaseAdapter, DEFAULT_CAPABILITIES } from './base-adapter';

const METHOD_NOT_FOUND = -32601;

/**
 * Configuration options for ext-apps adapter.
 */
export interface ExtAppsAdapterConfig extends AdapterConfig {
  options?: {
    /** Trusted origins for postMessage security (trust-on-first-use if not specified) */
    trustedOrigins?: string[];
    /** Application name for handshake */
    appName?: string;
    /** Application version for handshake */
    appVersion?: string;
    /** Protocol version (defaults to '2026-01-26') */
    protocolVersion?: string;
    /** Timeout for initialization handshake (ms) */
    initTimeout?: number;
  };
}

/**
 * ext-apps (SEP-1865) adapter.
 *
 * Provides communication between embedded widgets and AI hosts using
 * the standardized JSON-RPC 2.0 over postMessage protocol.
 *
 * @example
 * ```typescript
 * import { ExtAppsAdapter } from '@frontmcp/ui/bridge';
 *
 * const adapter = new ExtAppsAdapter({
 *   options: {
 *     trustedOrigins: ['https://claude.ai'],
 *   }
 * });
 * if (adapter.canHandle()) {
 *   await adapter.initialize();
 * }
 * ```
 */
export class ExtAppsAdapter extends BaseAdapter {
  readonly id = 'ext-apps';
  readonly name = 'ext-apps (SEP-1865)';
  readonly priority = 110; // Before window.openai, which ChatGPT keeps for older widgets

  private _config: ExtAppsAdapterConfig;
  private _messageListener: ((event: MessageEvent) => void) | undefined;
  private _pendingRequests: Map<
    string | number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timeout: ReturnType<typeof setTimeout>;
    }
  > = new Map();
  private _requestId = 0;
  private _trustedOrigin: string | undefined;
  private _originTrustPending = false; // Guard against race condition in trust-on-first-use
  private _hostCapabilities: ExtAppsInitializeResult['hostCapabilities'] = {};
  private modelContext: Record<string, unknown> | undefined;

  constructor(config?: ExtAppsAdapterConfig) {
    super();
    this._config = config || {};

    // Start with minimal capabilities, updated after handshake
    this._capabilities = {
      ...DEFAULT_CAPABILITIES,
      canPersistState: true,
      hasNetworkAccess: true, // ext-apps usually allows network
      supportsTheme: true,
    };
  }

  /**
   * Check if we're in an iframe with explicit ext-apps context.
   *
   * This adapter requires explicit ext-apps markers to avoid incorrectly
   * matching other iframe-based platforms (e.g., Claude legacy artifacts).
   *
   * Claude MCP Apps (2026+) uses the ext-apps protocol - detected via
   * __mcpAppsEnabled flag, which takes precedence over legacy Claude markers.
   */
  canHandle(): boolean {
    if (typeof window === 'undefined') return false;

    // Check if we're in an iframe
    const inIframe = window.parent !== window;
    if (!inIframe) return false;

    const win = window as any;

    // Explicit ext-apps marker
    if (win.__mcpPlatform === 'ext-apps') return true;

    // ext-apps initialization flag (set by handshake)
    if (win.__extAppsInitialized) return true;

    // Claude MCP Apps mode (2026+) - uses ext-apps protocol
    // See: https://blog.modelcontextprotocol.io/posts/2026-01-26-mcp-apps/
    if (win.__mcpAppsEnabled) return true;

    // Legacy Claude detection - defer to Claude adapter
    if (win.claude) return false;
    if (win.__claudeArtifact) return false;
    if (win.__mcpPlatform === 'claude') return false;
    if (typeof location !== 'undefined') {
      try {
        const url = new URL(location.href);
        const hostname = url.hostname.toLowerCase();
        const isClaudeHost = hostname === 'claude.ai' || hostname.endsWith('.claude.ai');
        const isAnthropicHost = hostname === 'anthropic.com' || hostname.endsWith('.anthropic.com');
        if (isClaudeHost || isAnthropicHost) return false;
      } catch {
        // If URL parsing fails, fall through to other checks
      }
    }

    // Do NOT default to true for any iframe
    return false;
  }

  /**
   * Initialize the ext-apps adapter with protocol handshake.
   */
  override async initialize(): Promise<void> {
    if (this._initialized) return;

    // Setup message listener
    this._setupMessageListener();

    try {
      // Call base initialization
      await super.initialize();

      // Perform ui/initialize handshake
      await this._performHandshake();

      // A host sends the tool's result only after this
      this._sendNotification('ui/notifications/initialized', {});

      this._initialized = true;
    } catch (error) {
      // Clean up message listener on failure to prevent memory leak
      if (this._messageListener && typeof window !== 'undefined') {
        window.removeEventListener('message', this._messageListener);
        this._messageListener = undefined;
      }
      throw error;
    }
  }

  /**
   * Dispose adapter resources.
   */
  override dispose(): void {
    // Remove message listener
    if (this._messageListener && typeof window !== 'undefined') {
      window.removeEventListener('message', this._messageListener);
      this._messageListener = undefined;
    }

    // Reject all pending requests
    for (const [_id, pending] of this._pendingRequests) {
      clearTimeout(pending.timeout);
      pending.reject(new Error('Adapter disposed'));
    }
    this._pendingRequests.clear();

    super.dispose();
  }

  // ============================================
  // Actions (via JSON-RPC)
  // ============================================

  override async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this._hostCapabilities.serverTools && !this._hostCapabilities.serverToolProxy) {
      throw new ExtAppsNotSupportedError('Server tool proxy not supported by host');
    }

    const params = { name, arguments: args, _meta: { [WIDGET_CALL_META_KEY]: true } };
    return this._sendRequest('tools/call', params, PERSON_ANSWER_TIMEOUT_MS);
  }

  override async sendMessage(content: string): Promise<void> {
    const params = { role: 'user', content: [{ type: 'text', text: content }] };
    const result = (await this._sendRequest('ui/message', params, PERSON_ANSWER_TIMEOUT_MS)) as
      { isError?: boolean } | undefined;
    if (result?.isError) throw new Error('The host did not send the message');
  }

  override async openLink(url: string): Promise<void> {
    if (!this._hostCapabilities.openLinks && !this._hostCapabilities.openLink) {
      // Fallback to window.open
      return super.openLink(url);
    }

    await this._sendRequest('ui/open-link', { url }, PERSON_ANSWER_TIMEOUT_MS);
  }

  /**
   * Ask the host for a display mode it offers (`hostContext.availableDisplayModes`), and keep the
   * mode it answers with, which differs from `mode` when the host refuses the change.
   */
  override async requestDisplayMode(mode: DisplayMode): Promise<void> {
    if (!this._hostContext.availableDisplayModes?.includes(mode)) {
      throw new ExtAppsNotSupportedError(`Display mode "${mode}" is not available on this host`);
    }
    const result = (await this._sendRequest('ui/request-display-mode', { mode })) as { mode?: unknown } | undefined;
    const setMode = MCP_APPS_DISPLAY_MODES.find((displayMode) => displayMode === result?.mode);
    if (setMode) {
      this._hostContext = { ...this._hostContext, displayMode: setMode };
    }
  }

  /**
   * Report the widget's size to the host with the standard
   * `ui/notifications/size-changed` notification (`{ width?, height? }` in px).
   */
  override async setSize(size: WidgetSize): Promise<void> {
    const params: { width?: number; height?: number } = {};
    if (typeof size.width === 'number') params.width = size.width;
    if (typeof size.height === 'number') params.height = size.height;
    this._sendNotification('ui/notifications/size-changed', params);
  }

  /**
   * Ask the host to tear the widget down with `ui/notifications/request-teardown`. The host
   * decides; if it agrees, it sends `ui/resource-teardown`.
   */
  override async requestClose(): Promise<void> {
    this._sendNotification('ui/notifications/request-teardown', {});
  }

  // ============================================
  // Extended ext-apps Methods (Full Specification)
  // ============================================

  /**
   * Tell the model about the widget's state.
   *
   * This allows the widget to pass contextual information to the model,
   * which can be used to inform subsequent interactions. It is sent as
   * `ui/update-model-context`: an object as `structuredContent` and as a JSON
   * text block, anything else as a text block. The host keeps only the latest
   * update, so with `merge` an object is merged into the last one here.
   *
   * @param context - The context data to update
   * @param merge - Whether to merge with existing context (default: true)
   */
  async updateModelContext(context: unknown, merge = true): Promise<void> {
    if (!this._hostCapabilities.updateModelContext && !this._hostCapabilities.modelContextUpdate) {
      throw new ExtAppsNotSupportedError('Model context update not supported by host');
    }

    const isObject = typeof context === 'object' && context !== null && !Array.isArray(context);
    const structuredContent = isObject
      ? { ...(merge ? this.modelContext : undefined), ...(context as Record<string, unknown>) }
      : undefined;
    this.modelContext = structuredContent;
    const sentContext = structuredContent ?? context;
    const text = typeof sentContext === 'string' ? sentContext : JSON.stringify(sentContext);

    await this._sendRequest('ui/update-model-context', {
      content: [{ type: 'text', text }],
      ...(structuredContent ? { structuredContent } : {}),
    });
  }

  /**
   * Send a log message to the host.
   *
   * Allows the widget to forward log messages to the host for debugging
   * or monitoring purposes, with the standard MCP `notifications/message`.
   *
   * @param level - Log level (debug, info, warn, error)
   * @param message - Log message
   * @param data - Optional additional data
   */
  async log(level: 'debug' | 'info' | 'warn' | 'error', message: string, data?: unknown): Promise<void> {
    if (!this._hostCapabilities.logging) {
      // Fallback to console logging if host doesn't support it
      const logFn = console[level] || console.log;
      logFn(`[Widget] ${message}`, data);
      return;
    }

    this._sendNotification('notifications/message', {
      level: level === 'warn' ? 'warning' : level,
      data: data === undefined ? message : { message, data },
    });
  }

  /**
   * Register a widget-defined tool.
   *
   * Allows the widget to dynamically register tools that can be
   * invoked by the model or user.
   *
   * @param name - Tool name
   * @param description - Tool description
   * @param inputSchema - Tool input schema (JSON Schema format)
   */
  async registerTool(name: string, description: string, inputSchema: Record<string, unknown>): Promise<void> {
    if (!this._hostCapabilities.widgetTools) {
      throw new ExtAppsNotSupportedError('Widget tool registration not supported by host');
    }

    await this._sendRequest('ui/registerTool', { name, description, inputSchema });
  }

  /**
   * Unregister a widget-defined tool.
   *
   * Removes a previously registered tool.
   *
   * @param name - Tool name to unregister
   */
  async unregisterTool(name: string): Promise<void> {
    if (!this._hostCapabilities.widgetTools) {
      throw new ExtAppsNotSupportedError('Widget tool unregistration not supported by host');
    }

    await this._sendRequest('ui/unregisterTool', { name });
  }

  // ============================================
  // Private: Message Handling
  // ============================================

  /**
   * Setup postMessage listener for incoming messages.
   */
  private _setupMessageListener(): void {
    if (typeof window === 'undefined') return;

    this._messageListener = (event: MessageEvent) => {
      this._handleMessage(event);
    };

    window.addEventListener('message', this._messageListener);
  }

  /**
   * Handle incoming postMessage events.
   */
  private _handleMessage(event: MessageEvent): void {
    if (event.source !== window.parent) return;
    if (!this._isOriginTrusted(event.origin)) {
      return;
    }

    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.jsonrpc !== '2.0') return;

    // Handle response to our request
    if ('id' in data && (data.result !== undefined || data.error !== undefined)) {
      this._handleResponse(data as JsonRpcResponse);
      return;
    }

    // Handle notification from host
    if ('method' in data && !('id' in data)) {
      this._handleNotification(data as JsonRpcNotification);
      return;
    }

    // Handle request from host
    if ('method' in data && 'id' in data) {
      this._handleHostRequest(data as JsonRpcRequest, event.origin);
    }
  }

  /**
   * Handle a JSON-RPC request from the host. `ui/resource-teardown` means the host is about to
   * unmount the widget: emit `bridge:teardown` for cleanup, then answer `{}` to the origin it came from.
   */
  private _handleHostRequest(request: JsonRpcRequest, origin: string): void {
    if (request.method !== 'ui/resource-teardown') return;

    this._emitBridgeEvent('bridge:teardown', {});
    this._postMessage({ jsonrpc: '2.0', id: request.id, result: {} }, origin);
  }

  /**
   * Handle JSON-RPC response.
   */
  private _handleResponse(response: JsonRpcResponse): void {
    const pending = this._pendingRequests.get(response.id);
    if (!pending) return;

    clearTimeout(pending.timeout);
    this._pendingRequests.delete(response.id);

    if (response.error) {
      const ErrorType = response.error.code === METHOD_NOT_FOUND ? NoAnswerError : Error;
      pending.reject(new ErrorType(`${response.error.message} (code: ${response.error.code})`));
    } else {
      pending.resolve(response.result);
    }
  }

  /**
   * Handle JSON-RPC notification from host.
   */
  private _handleNotification(notification: JsonRpcNotification): void {
    switch (notification.method) {
      case 'ui/notifications/tool-input':
        this._handleToolInput(notification.params as ExtAppsToolInputParams);
        break;

      case 'ui/notifications/tool-input-partial':
        this._handleToolInputPartial(notification.params as ExtAppsToolInputParams);
        break;

      case 'ui/notifications/tool-result':
        this._handleToolResult(notification.params as ExtAppsToolResultParams);
        break;

      case 'ui/notifications/host-context-changed':
        this._handleHostContextChange(notification.params as ExtAppsHostContextChangeParams);
        break;

      case 'ui/notifications/initialized':
        // Host confirms initialization complete
        break;

      case 'ui/notifications/tool-cancelled':
      case 'ui/notifications/cancelled':
        this._handleCancelled(notification.params);
        break;
    }
  }

  /**
   * Handle tool input notification.
   */
  private _handleToolInput(params: ExtAppsToolInputParams): void {
    this._toolInput = params.arguments || {};

    // Emit tool:input event
    this._emitBridgeEvent('tool:input', { arguments: this._toolInput });
  }

  /**
   * Handle partial tool input (streaming).
   */
  private _handleToolInputPartial(params: ExtAppsToolInputParams): void {
    this._toolInput = { ...this._toolInput, ...(params.arguments || {}) };

    // Emit tool:input-partial event
    this._emitBridgeEvent('tool:input-partial', { arguments: this._toolInput });
  }

  /**
   * Handle tool result notification.
   */
  private _handleToolResult(params: ExtAppsToolResultParams): void {
    this._toolOutput = params.content;
    this._structuredContent = params.structuredContent;

    // Notify listeners
    this._notifyToolResult(params.content);

    // Emit tool:result event
    this._emitBridgeEvent('tool:result', {
      content: params.content,
      structuredContent: params.structuredContent,
    });
  }

  /**
   * Handle host context change notification.
   */
  private _handleHostContextChange(params: ExtAppsHostContextChangeParams): void {
    const changes: Partial<HostContext> = {};

    if (params.theme !== undefined) {
      changes.theme = params.theme;
    }
    if (params.displayMode !== undefined) {
      changes.displayMode = params.displayMode;
    }
    if (params.availableDisplayModes !== undefined) {
      changes.availableDisplayModes = params.availableDisplayModes;
    }
    if (params.viewport !== undefined) {
      changes.viewport = params.viewport;
    }
    if (params.locale !== undefined) {
      changes.locale = params.locale;
    }
    if (params.timezone !== undefined) {
      changes.timezone = params.timezone;
    }

    this._notifyContextChange(changes);
  }

  /**
   * Handle cancellation notification.
   */
  private _handleCancelled(params: unknown): void {
    const reason = (params as { reason?: string })?.reason;
    this._emitBridgeEvent('tool:cancelled', { reason });
  }

  // ============================================
  // Private: JSON-RPC Transport
  // ============================================

  /**
   * Send a JSON-RPC request to the host.
   */
  private _sendRequest(
    method: string,
    params?: unknown,
    timeout = this._config.options?.initTimeout || 10000,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = ++this._requestId;

      const request: JsonRpcRequest = {
        jsonrpc: '2.0',
        id,
        method,
        params,
      };

      const timeoutHandle = setTimeout(() => {
        this._pendingRequests.delete(id);
        reject(new NoAnswerError(`Request ${method} timed out after ${timeout}ms`));
      }, timeout);

      this._pendingRequests.set(id, {
        resolve,
        reject,
        timeout: timeoutHandle,
      });

      this._postMessage(request);
    });
  }

  /**
   * Send a JSON-RPC notification (no response expected).
   *
   * Unlike the handshake request, a notification is never broadcast with `'*'`:
   * it goes to the pinned host origin or the first configured trusted origin,
   * and is refused when neither exists.
   */
  private _sendNotification(method: string, params?: unknown): void {
    const targetOrigin = this._trustedOrigin || this._config.options?.trustedOrigins?.[0];
    if (!targetOrigin) {
      throw new Error('Cannot send notification: no trusted origin established');
    }

    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      params,
    };
    this._postMessage(notification, targetOrigin);
  }

  /**
   * Post a message to the parent window. Without an explicit `targetOrigin` it
   * uses the pinned host origin, or `'*'` before one exists (the handshake).
   */
  private _postMessage(
    message: JsonRpcRequest | JsonRpcResponse | JsonRpcNotification,
    targetOrigin: string = this._trustedOrigin || '*',
  ): void {
    if (typeof window === 'undefined' || typeof window.parent?.postMessage !== 'function') return;

    window.parent.postMessage(message, targetOrigin);
  }

  // ============================================
  // Private: Handshake
  // ============================================

  /**
   * Validate that the handshake response has the expected structure.
   */
  private _isValidInitializeResult(result: unknown): result is ExtAppsInitializeResult {
    if (!result || typeof result !== 'object') return false;

    const r = result as Record<string, unknown>;

    // hostCapabilities is optional but must be a non-null, non-array object if present
    if (
      r['hostCapabilities'] !== undefined &&
      (typeof r['hostCapabilities'] !== 'object' ||
        r['hostCapabilities'] === null ||
        Array.isArray(r['hostCapabilities']))
    ) {
      return false;
    }

    // hostContext is optional but must be a non-null, non-array object if present
    if (
      r['hostContext'] !== undefined &&
      (typeof r['hostContext'] !== 'object' || r['hostContext'] === null || Array.isArray(r['hostContext']))
    ) {
      return false;
    }

    return true;
  }

  /**
   * Perform the ui/initialize handshake with the host.
   */
  private async _performHandshake(): Promise<void> {
    const params: ExtAppsInitializeParams = {
      appInfo: {
        name: this._config.options?.appName || 'FrontMCP Widget',
        version: this._config.options?.appVersion || '1.0.0',
      },
      appCapabilities: {
        tools: {
          listChanged: false,
        },
        availableDisplayModes: [...MCP_APPS_DISPLAY_MODES],
      },
      protocolVersion: this._config.options?.protocolVersion || MCP_APPS_PROTOCOL_VERSION,
    };

    try {
      const rawResult = await this._sendRequest('ui/initialize', params);

      // Validate response structure
      if (!this._isValidInitializeResult(rawResult)) {
        throw new Error('Invalid ui/initialize response structure');
      }

      const result = rawResult;

      // Store host capabilities
      this._hostCapabilities = result.hostCapabilities || {};

      // Update adapter capabilities based on host
      this._capabilities = {
        ...this._capabilities,
        canCallTools: Boolean(this._hostCapabilities.serverTools || this._hostCapabilities.serverToolProxy),
        canSendMessages: true,
        canOpenLinks: Boolean(this._hostCapabilities.openLinks || this._hostCapabilities.openLink),
        supportsDisplayModes: true,
      };

      // Update host context
      if (result.hostContext) {
        this._hostContext = {
          ...this._hostContext,
          ...result.hostContext,
        };
      }

      // Trust the origin that successfully completed handshake
      // (trust-on-first-use if no explicit trusted origins)
      if (!this._config.options?.trustedOrigins?.length) {
        // Origin is already set from first successful message
      }
    } catch (error) {
      throw new Error(`ext-apps handshake failed: ${error}`, { cause: error });
    }
  }

  // ============================================
  // Private: Origin Security
  // ============================================

  /**
   * Check if an origin is trusted.
   * Uses trust-on-first-use if no explicit origins configured.
   *
   * Security note: Trust-on-first-use has inherent risks. For production,
   * always configure explicit trustedOrigins in adapter config.
   */
  private _isOriginTrusted(origin: string): boolean {
    // Explicit trusted origins from config (preferred for security)
    const trustedOrigins = this._config.options?.trustedOrigins;
    if (trustedOrigins && trustedOrigins.length > 0) {
      const isTrusted = trustedOrigins.includes(origin);
      if (isTrusted) this._trustedOrigin ??= origin;
      return isTrusted;
    }

    // Trust-on-first-use: trust the first origin we receive from
    // Use a guard flag to prevent race condition where multiple
    // messages arrive simultaneously before _trustedOrigin is set
    if (!this._trustedOrigin) {
      // Check if another message is already establishing trust
      if (this._originTrustPending) {
        // Another message is in the process of establishing trust
        // Reject this message to prevent race condition
        return false;
      }

      // Mark that we're establishing trust
      this._originTrustPending = true;
      this._trustedOrigin = origin;
      this._originTrustPending = false; // Reset after successful trust establishment
      return true;
    }

    return this._trustedOrigin === origin;
  }

  // ============================================
  // Private: Events
  // ============================================

  /**
   * Emit a bridge event via CustomEvent.
   */
  private _emitBridgeEvent(type: string, detail: unknown): void {
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      try {
        const event = new CustomEvent(type, { detail });
        window.dispatchEvent(event);
      } catch {
        // Ignore event dispatch errors
      }
    }
  }
}

/**
 * Factory function for creating ext-apps adapter instances.
 */
export function createExtAppsAdapter(config?: ExtAppsAdapterConfig): ExtAppsAdapter {
  return new ExtAppsAdapter(config);
}

/**
 * Error thrown when a feature is not supported by the host.
 */
export class ExtAppsNotSupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtAppsNotSupportedError';
  }
}
