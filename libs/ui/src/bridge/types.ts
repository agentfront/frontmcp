/**
 * FrontMcpBridge Core Types
 *
 * Type definitions for the unified multi-platform adapter system.
 * Supports OpenAI, Claude, ext-apps (SEP-1865), Gemini, and custom adapters.
 *
 * @packageDocumentation
 */

// ============================================
// Display and UI Types
// ============================================

/**
 * Widget display mode preference.
 */
export type DisplayMode = 'inline' | 'fullscreen' | 'pip' | 'carousel';

/**
 * User agent information for device capability detection.
 */
export interface UserAgentInfo {
  /** Device type */
  type: 'web' | 'mobile' | 'desktop';
  /** Has hover capability (mouse/trackpad) */
  hover: boolean;
  /** Has touch capability */
  touch: boolean;
}

/**
 * Safe area insets for mobile devices (notch, home indicator, etc.)
 */
export interface SafeAreaInsets {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/**
 * Viewport information for responsive widgets.
 */
export interface ViewportInfo {
  width?: number;
  height?: number;
  maxWidth?: number;
  maxHeight?: number;
}

/**
 * Desired widget size reported to the host via {@link PlatformAdapter.setSize}.
 */
export interface WidgetSize {
  /** Desired content height in CSS pixels. */
  height?: number;
  /** Desired content width in CSS pixels. */
  width?: number;
  /** CSS aspect-ratio hint (e.g. `'16 / 9'` or `1.5`). */
  aspectRatio?: string | number;
  /** Optional display-mode hint forwarded to hosts that couple sizing to it. */
  displayMode?: DisplayMode;
}

/**
 * Host context provided by the AI platform.
 */
export interface HostContext {
  /** Current theme */
  theme: 'light' | 'dark';
  /** Current display mode */
  displayMode: DisplayMode;
  /** Display modes the host offers (MCP Apps) */
  availableDisplayModes?: DisplayMode[];
  /** BCP 47 locale */
  locale: string;
  /** IANA timezone */
  timeZone?: string;
  /** Another name for `timeZone` */
  timezone?: string;
  /** User agent capabilities */
  userAgent: UserAgentInfo;
  /** Safe area insets */
  safeAreaInsets?: SafeAreaInsets;
  /** Another name for `safeAreaInsets` */
  safeArea: SafeAreaInsets;
  /** The width and height of the widget's frame, or the most it can have */
  containerDimensions?: ViewportInfo;
  /** Another name for `containerDimensions` */
  viewport?: ViewportInfo;
  /** Platform identifier */
  platform?: 'web' | 'desktop' | 'ios' | 'android';
}

// ============================================
// Adapter Capabilities
// ============================================

/**
 * Capability flags for platform adapters.
 * Used for feature detection before calling unavailable features.
 */
export interface AdapterCapabilities {
  /** Can invoke server-side MCP tools */
  canCallTools: boolean;
  /** Can send follow-up messages to the conversation */
  canSendMessages: boolean;
  /** Can open external links */
  canOpenLinks: boolean;
  /** Can persist widget state across sessions */
  canPersistState: boolean;
  /** Has network access for fetch/XHR */
  hasNetworkAccess: boolean;
  /** Supports display mode changes (fullscreen, pip) */
  supportsDisplayModes: boolean;
  /** Supports theme detection */
  supportsTheme: boolean;
  /** Custom capability extensions */
  extensions?: Record<string, boolean>;
}

// ============================================
// Platform Adapter Interface
// ============================================

/**
 * Platform adapter interface - implemented by each platform.
 * Provides a consistent API across OpenAI, Claude, ext-apps, Gemini, etc.
 */
export interface PlatformAdapter {
  /** Unique adapter identifier (e.g., 'openai', 'claude', 'ext-apps') */
  readonly id: string;

  /** Human-readable adapter name */
  readonly name: string;

  /** Adapter priority for auto-detection (higher = checked first) */
  readonly priority: number;

  /** Static capability flags */
  readonly capabilities: AdapterCapabilities;

  // ============================================
  // Lifecycle
  // ============================================

  /**
   * Check if this adapter can handle the current environment.
   * Called during auto-detection to find the best adapter.
   */
  canHandle(): boolean;

  /**
   * Initialize the adapter.
   * For ext-apps, this performs the ui/initialize handshake.
   * @returns Promise that resolves when the adapter is ready
   */
  initialize(): Promise<void>;

  /**
   * Clean up adapter resources.
   * Called when switching adapters or disposing the bridge.
   */
  dispose(): void;

  // ============================================
  // Data Access
  // ============================================

  /** Get current theme */
  getTheme(): 'light' | 'dark';

  /** Get current display mode */
  getDisplayMode(): DisplayMode;

  /** Get user agent info */
  getUserAgent(): UserAgentInfo;

  /** Get BCP 47 locale */
  getLocale(): string;

  /** Get tool input arguments */
  getToolInput(): Record<string, unknown>;

  /** Get tool output/result */
  getToolOutput(): unknown;

  /** Get structured content (parsed output) */
  getStructuredContent<T = unknown>(): T | null;

  /** Get persisted widget state */
  getWidgetState(): Record<string, unknown>;

  /** Get safe area insets */
  getSafeArea(): SafeAreaInsets;

  /** Get viewport info */
  getViewport(): ViewportInfo | undefined;

  /** Get full host context */
  getHostContext(): HostContext;

  // ============================================
  // Actions
  // ============================================

  /**
   * Call a tool on the MCP server.
   * @param name - Tool name
   * @param args - Tool arguments
   * @returns Promise resolving to tool result
   */
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;

  /**
   * Send a follow-up message to the conversation.
   * @param content - Message content
   */
  sendMessage(content: string): Promise<void>;

  /**
   * Tell the model something about the widget, such as what the person picked, without a message in the chat.
   * An object is merged into the last one, unless `merge` is `false`. The model sees the latest state.
   */
  updateModelContext?(context: unknown, merge?: boolean): Promise<void>;

  /**
   * Open an external link.
   * @param url - URL to open
   */
  openLink(url: string): Promise<void>;

  /**
   * Request a display mode change.
   * @param mode - Desired display mode
   */
  requestDisplayMode(mode: DisplayMode): Promise<void>;

  /**
   * Report a desired widget size to the host.
   *
   * Behaviour is host-specific: hosts that measure the DOM themselves
   * (Claude, generic web) treat this as a no-op; ext-apps hosts receive a
   * `ui/notifications/size-changed` notification; OpenAI forwards to its Apps SDK when available.
   *
   * @param size - Desired widget dimensions
   */
  setSize(size: WidgetSize): Promise<void>;

  /**
   * Request widget close.
   */
  requestClose(): Promise<void>;

  /**
   * Set widget state (persisted across sessions).
   * @param state - State object to persist
   */
  setWidgetState(state: Record<string, unknown>): void;

  // ============================================
  // Events
  // ============================================

  /**
   * Subscribe to host context changes.
   * @param callback - Called when context changes (theme, displayMode, etc.)
   * @returns Unsubscribe function
   */
  onContextChange(callback: (changes: Partial<HostContext>) => void): () => void;

  /**
   * Subscribe to tool result updates.
   * @param callback - Called when tool result is received
   * @returns Unsubscribe function
   */
  onToolResult(callback: (result: unknown) => void): () => void;
}

// ============================================
// Adapter Configuration
// ============================================

/**
 * Per-adapter configuration options.
 */
export interface AdapterConfig {
  /** Enable/disable this adapter */
  enabled?: boolean;
  /** Priority override */
  priority?: number;
  /** Adapter-specific options */
  options?: Record<string, unknown>;
}

/**
 * FrontMcpBridge configuration.
 */
export interface BridgeConfig {
  /** Force a specific adapter (skip auto-detection) */
  forceAdapter?: string;

  /** Explicitly disable certain adapters */
  disabledAdapters?: string[];

  /** Debug mode (verbose logging) */
  debug?: boolean;

  /** Timeout for adapter initialization (ms) */
  initTimeout?: number;

  /** Trusted origins for postMessage (ext-apps security) */
  trustedOrigins?: string[];

  /** Per-adapter configurations */
  adapterConfigs?: Record<string, AdapterConfig>;
}

// ============================================
// SEP-1865 Protocol Types (ext-apps)
// ============================================

/**
 * JSON-RPC 2.0 message base.
 */
export interface JsonRpcMessage {
  jsonrpc: '2.0';
}

/**
 * JSON-RPC request message.
 */
export interface JsonRpcRequest extends JsonRpcMessage {
  id: string | number;
  method: string;
  params?: unknown;
}

/**
 * JSON-RPC response message.
 */
export interface JsonRpcResponse extends JsonRpcMessage {
  id: string | number;
  result?: unknown;
  error?: JsonRpcError;
}

/**
 * JSON-RPC notification message (no id, no response expected).
 */
export interface JsonRpcNotification extends JsonRpcMessage {
  method: string;
  params?: unknown;
}

/**
 * JSON-RPC error object.
 */
export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

/**
 * SEP-1865 ui/initialize request params.
 */
export interface ExtAppsInitializeParams {
  appInfo: {
    name: string;
    version: string;
  };
  appCapabilities: {
    tools?: {
      listChanged: boolean;
    };
    /** Display modes the widget supports */
    availableDisplayModes?: DisplayMode[];
  };
  protocolVersion: string;
}

/**
 * SEP-1865 ui/initialize response result.
 */
export interface ExtAppsInitializeResult {
  protocolVersion: string;
  hostInfo: {
    name: string;
    version: string;
  };
  hostCapabilities: {
    /** Host supports opening links (MCP Apps spec name) */
    openLinks?: Record<string, unknown>;
    /** Host supports opening links (earlier FrontMCP name) */
    openLink?: boolean;
    /** Host can proxy tool calls to the MCP server (MCP Apps spec name) */
    serverTools?: { listChanged?: boolean };
    /** Host supports proxying tool calls to the MCP server (earlier FrontMCP name) */
    serverToolProxy?: boolean;
    /** Host supports reading resources */
    resourceRead?: boolean;
    /** Host supports logging */
    logging?: boolean | Record<string, unknown>;
    /** Host accepts `ui/update-model-context`, with the content types it takes (MCP Apps spec name) */
    updateModelContext?: Record<string, unknown>;
    /** Host supports model context updates (earlier FrontMCP name) */
    modelContextUpdate?: boolean;
    /** Host supports widget-defined tools */
    widgetTools?: boolean;
    /** Supported display modes */
    displayModes?: ('inline' | 'fullscreen' | 'pip')[];
  };
  hostContext: HostContext;
}

/**
 * SEP-1865 tool input notification params.
 */
export interface ExtAppsToolInputParams {
  arguments: Record<string, unknown>;
}

/**
 * SEP-1865 tool result notification params.
 */
export interface ExtAppsToolResultParams {
  content: unknown;
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

/**
 * SEP-1865 host context change notification params.
 */
export type ExtAppsHostContextChangeParams = Partial<HostContext>;

// ============================================
// Bridge Events
// ============================================

/**
 * Bridge event types for CustomEvent dispatch.
 */
export type BridgeEventType =
  | 'bridge:ready'
  | 'bridge:error'
  | 'bridge:adapter-changed'
  | 'bridge:teardown'
  | 'context:change'
  | 'tool:input'
  | 'tool:input-partial'
  | 'tool:result'
  | 'tool:cancelled';

/**
 * Bridge event payload map.
 */
export interface BridgeEventPayloads {
  'bridge:ready': { adapter: string };
  'bridge:error': { error: Error; adapter?: string };
  'bridge:adapter-changed': { from?: string; to: string };
  /** The host is about to unmount the widget (MCP Apps `ui/resource-teardown`); clean up synchronously. */
  'bridge:teardown': Record<string, never>;
  'context:change': Partial<HostContext>;
  'tool:input': { arguments: Record<string, unknown> };
  'tool:input-partial': { arguments: Record<string, unknown> };
  'tool:result': {
    content: unknown;
    structuredContent?: unknown;
    isError?: boolean;
    _meta?: Record<string, unknown>;
  };
  'tool:cancelled': { reason?: string };
}

// ============================================
// Adapter Registry Types
// ============================================

/**
 * Adapter factory function type.
 */
export type AdapterFactory = (config?: AdapterConfig) => PlatformAdapter;

/**
 * Adapter registration entry.
 */
export interface AdapterRegistration {
  id: string;
  factory: AdapterFactory;
  defaultConfig?: AdapterConfig;
}

// ============================================
// FrontMcpBridge Interface
// ============================================

/**
 * FrontMcpBridge public interface.
 * Unified entry point for all platform interactions.
 */
export interface FrontMcpBridgeInterface {
  /** Whether the bridge is initialized */
  readonly initialized: boolean;

  /** Current adapter ID */
  readonly adapterId: string | undefined;

  /** Current adapter capabilities */
  readonly capabilities: AdapterCapabilities | undefined;

  /**
   * Initialize the bridge (auto-detects platform).
   */
  initialize(): Promise<void>;

  /**
   * Get the active adapter.
   */
  getAdapter(): PlatformAdapter | undefined;

  /**
   * Check if a specific capability is available.
   */
  hasCapability(cap: keyof AdapterCapabilities): boolean;

  /**
   * Dispose the bridge and release resources.
   */
  dispose(): void;

  // Delegate methods to active adapter
  getTheme(): 'light' | 'dark';
  getDisplayMode(): DisplayMode;
  getHostContext(): HostContext;
  getToolInput(): Record<string, unknown>;
  getToolOutput(): unknown;
  getStructuredContent<T = unknown>(): T | null;
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  sendMessage(content: string): Promise<void>;
  updateModelContext(context: unknown, merge?: boolean): Promise<void>;
  openLink(url: string): Promise<void>;
  requestDisplayMode(mode: DisplayMode): Promise<void>;
  setSize(size: WidgetSize): Promise<void>;
  setWidgetState(state: Record<string, unknown>): void;
  onContextChange(callback: (changes: Partial<HostContext>) => void): () => void;
  onToolResult(callback: (result: unknown) => void): () => void;
}
