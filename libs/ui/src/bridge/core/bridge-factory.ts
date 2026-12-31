/**
 * FrontMcpBridge Factory
 *
 * Main entry point for the unified multi-platform adapter system.
 * Provides automatic platform detection and a consistent API across
 * OpenAI, Claude, ext-apps, Gemini, and custom adapters.
 *
 * @packageDocumentation
 */

import type {
  AdapterCapabilities,
  AdapterConfig,
  BridgeConfig,
  BridgeEventPayloads,
  BridgeEventType,
  DisplayMode,
  FrontMcpBridgeInterface,
  HostContext,
  PlatformAdapter,
  WidgetSize,
} from '../types';
import { defaultRegistry, type AdapterRegistry } from './adapter-registry';
import { NoAnswerError } from './no-answer.error';

const REFUSED_LINK_SCHEMES = ['javascript:', 'vbscript:', 'data:', 'blob:', 'file:'];

function isOpenableLink(url: string): boolean {
  try {
    return !REFUSED_LINK_SCHEMES.includes(new URL(url).protocol);
  } catch {
    // A relative URL
    return true;
  }
}

/**
 * Default bridge configuration.
 */
const DEFAULT_CONFIG: BridgeConfig = {
  debug: false,
  initTimeout: 5000,
};

/** How long a host with `window.openai` may take to answer the MCP Apps handshake: a new ChatGPT answers at once. */
const OPENAI_HOST_PATIENCE_MS = 1000;

/**
 * Return the ext-apps adapter config limited to the bridge's trusted origins: its own list can narrow them, not widen them.
 */
function limitToTrustedOrigins(adapterConfig: AdapterConfig | undefined, trustedOrigins: string[]): AdapterConfig {
  const ownOrigins = adapterConfig?.options?.['trustedOrigins'];
  const origins =
    Array.isArray(ownOrigins) && ownOrigins.length > 0
      ? ownOrigins.filter((origin) => trustedOrigins.includes(origin))
      : trustedOrigins;
  if (origins.length === 0) {
    throw new Error(
      'The bridge trustedOrigins and adapterConfigs["ext-apps"].options.trustedOrigins have no origin in common. List the host origin in both, or set only one of them.',
    );
  }
  return { ...adapterConfig, options: { ...adapterConfig?.options, trustedOrigins: origins } };
}

/**
 * FrontMcpBridge - Unified multi-platform bridge for MCP tool widgets.
 *
 * @example Basic usage with auto-detection
 * ```typescript
 * const bridge = new FrontMcpBridge();
 * await bridge.initialize();
 *
 * const theme = bridge.getTheme();
 * const toolInput = bridge.getToolInput();
 * ```
 *
 * @example Force specific adapter
 * ```typescript
 * const bridge = new FrontMcpBridge({
 *   forceAdapter: 'openai',
 *   debug: true,
 * });
 * await bridge.initialize();
 * ```
 *
 * @example With custom registry
 * ```typescript
 * const registry = new AdapterRegistry();
 * registry.register('custom', createCustomAdapter);
 *
 * const bridge = new FrontMcpBridge({ forceAdapter: 'custom' }, registry);
 * await bridge.initialize();
 * ```
 */
export class FrontMcpBridge implements FrontMcpBridgeInterface {
  private _config: BridgeConfig;
  private _registry: AdapterRegistry;
  private _adapter: PlatformAdapter | undefined;
  private _initialized = false;
  private _wasRefused = false;
  private _initPromise: Promise<void> | undefined;

  /**
   * Create a new FrontMcpBridge instance.
   * @param config - Bridge configuration
   * @param registry - Optional custom adapter registry (uses default if not provided)
   */
  constructor(config: BridgeConfig = {}, registry?: AdapterRegistry) {
    this._config = { ...DEFAULT_CONFIG, ...config };
    this._registry = registry || defaultRegistry;

    if (this._config.debug) {
      this._registry.setDebug(true);
    }

    // Apply disabled adapters
    if (this._config.disabledAdapters) {
      this._registry.disable(...this._config.disabledAdapters);
    }

    // Apply adapter configs
    if (this._config.adapterConfigs) {
      for (const [id, adapterConfig] of Object.entries(this._config.adapterConfigs)) {
        this._registry.configure(id, adapterConfig);
      }
    }

    if (this._config.trustedOrigins?.length) {
      const extAppsConfig = limitToTrustedOrigins(
        this._config.adapterConfigs?.['ext-apps'],
        this._config.trustedOrigins,
      );
      this._registry.configure('ext-apps', extAppsConfig);
    }
  }

  // ============================================
  // Public Properties
  // ============================================

  /**
   * Whether the bridge has been initialized.
   */
  get initialized(): boolean {
    return this._initialized;
  }

  /**
   * Current adapter ID, or undefined if not initialized.
   */
  get adapterId(): string | undefined {
    return this._adapter?.id;
  }

  /**
   * Current adapter capabilities, or undefined if not initialized.
   */
  get capabilities(): AdapterCapabilities | undefined {
    return this._adapter?.capabilities;
  }

  // ============================================
  // Lifecycle
  // ============================================

  /**
   * Initialize the bridge.
   * Auto-detects the best adapter for the current platform unless
   * `forceAdapter` is specified in the config.
   *
   * @throws Error if no suitable adapter is found
   */
  async initialize(): Promise<void> {
    // Ensure only one initialization runs at a time
    if (this._initPromise) {
      return this._initPromise;
    }

    if (this._initialized) {
      return;
    }

    this._initPromise = this._doInitialize();
    try {
      await this._initPromise;
    } finally {
      this._initPromise = undefined;
    }
  }

  /**
   * Internal initialization logic.
   */
  private async _doInitialize(): Promise<void> {
    this._log('Initializing FrontMcpBridge...');

    // Select adapter
    if (this._config.forceAdapter) {
      this._adapter = this._registry.get(this._config.forceAdapter);
      if (!this._adapter) {
        throw new Error(`Forced adapter "${this._config.forceAdapter}" not found or disabled`);
      }
      this._log(`Using forced adapter: ${this._config.forceAdapter}`);
    } else {
      this._adapter = this._registry.detect();
      if (!this._adapter) {
        throw new Error('No suitable adapter detected for current environment');
      }
      this._log(`Auto-detected adapter: ${this._adapter.id}`);
    }

    // Initialize adapter with timeout
    try {
      await this._startAdapter(this._adapter);
      this._initialized = true;
      this._log(`Bridge initialized with adapter: ${this._adapter.id}`);
      this._emitEvent('bridge:ready', { adapter: this._adapter.id });
    } catch (error) {
      this._emitEvent('bridge:error', {
        error: error instanceof Error ? error : new Error(String(error)),
        adapter: this._adapter?.id,
      });
      throw error;
    }
  }

  /** Starts `adapter`, or the openai adapter in an older ChatGPT, which leaves the MCP Apps handshake without an answer. */
  private async _startAdapter(adapter: PlatformAdapter): Promise<void> {
    const timeout = this._config.initTimeout || 5000;
    const patience = this._findOpenAiAdapter() ? Math.min(OPENAI_HOST_PATIENCE_MS, timeout) : timeout;
    try {
      await this._withTimeout(adapter.initialize(), patience);
    } catch (error) {
      adapter.dispose();
      const reason = error instanceof Error && error.cause ? error.cause : error;
      const isDisposed = this._adapter !== adapter;
      if (!isDisposed && !(reason instanceof NoAnswerError)) this._wasRefused = true;
      const openAiAdapter = this._wasRefused ? undefined : this._findOpenAiAdapter();
      if (!openAiAdapter) throw error;
      this._log('No answer to the MCP Apps handshake, using window.openai');
      this._adapter = openAiAdapter;
      await this._withTimeout(openAiAdapter.initialize(), timeout);
    }
  }

  /** The openai adapter, where the ext-apps one was detected and the page has `window.openai` too. */
  private _findOpenAiAdapter(): PlatformAdapter | undefined {
    if (this._config.forceAdapter || this._adapter?.id !== 'ext-apps') return undefined;
    const adapter = this._registry.get('openai');
    return adapter?.canHandle() ? adapter : undefined;
  }

  /**
   * Dispose the bridge and release resources.
   */
  dispose(): void {
    if (this._adapter) {
      this._adapter.dispose();
      this._log(`Disposed adapter: ${this._adapter.id}`);
    }
    this._adapter = undefined;
    this._initialized = false;
  }

  // ============================================
  // Adapter Access
  // ============================================

  /**
   * Get the active adapter instance.
   */
  getAdapter(): PlatformAdapter | undefined {
    return this._adapter;
  }

  /**
   * Check if a specific capability is available.
   * @param cap - Capability key to check
   */
  hasCapability(cap: keyof AdapterCapabilities): boolean {
    if (this._adapter?.capabilities[cap] === true) return true;
    return cap === 'canCallTools' && this._initialized && this._findOpenAiAdapter() !== undefined;
  }

  // ============================================
  // Data Access (delegate to adapter)
  // ============================================

  /**
   * Get current theme.
   */
  getTheme(): 'light' | 'dark' {
    const adapter = this._ensureInitialized();
    return adapter.getTheme();
  }

  /**
   * Get current display mode.
   */
  getDisplayMode(): DisplayMode {
    const adapter = this._ensureInitialized();
    return adapter.getDisplayMode();
  }

  /**
   * Get tool input arguments.
   */
  getToolInput(): Record<string, unknown> {
    const adapter = this._ensureInitialized();
    return adapter.getToolInput();
  }

  /**
   * Get tool output/result.
   */
  getToolOutput(): unknown {
    const adapter = this._ensureInitialized();
    return adapter.getToolOutput();
  }

  /**
   * Get structured content (parsed output).
   */
  getStructuredContent<T = unknown>(): T | null {
    const adapter = this._ensureInitialized();
    return adapter.getStructuredContent<T>();
  }

  /**
   * Get persisted widget state.
   */
  getWidgetState(): Record<string, unknown> {
    const adapter = this._ensureInitialized();
    return adapter.getWidgetState();
  }

  /**
   * Get full host context.
   */
  getHostContext(): HostContext {
    const adapter = this._ensureInitialized();
    return adapter.getHostContext();
  }

  // ============================================
  // Actions (delegate to adapter)
  // ============================================

  /**
   * Call a tool on the MCP server.
   * @param name - Tool name
   * @param args - Tool arguments
   */
  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const adapter = this._ensureInitialized();
    // An MCP Apps host that offers no tool calls, as it may be in ChatGPT, still has them in `window.openai`
    const callingAdapter = adapter.capabilities.canCallTools ? adapter : this._findOpenAiAdapter();
    if (!callingAdapter) {
      throw new Error('Tool calls are not supported by the current adapter');
    }
    return callingAdapter.callTool(name, args);
  }

  /**
   * Send a follow-up message to the conversation.
   * @param content - Message content
   */
  async sendMessage(content: string): Promise<void> {
    const adapter = this._ensureInitialized();
    if (!this.hasCapability('canSendMessages')) {
      throw new Error('Sending messages is not supported by the current adapter');
    }
    return adapter.sendMessage(content);
  }

  /**
   * Tell the model something about the widget, without a message in the chat.
   * @param context - What the model sees; an object is merged into the last one
   * @param merge - `false` replaces the last one
   */
  async updateModelContext(context: unknown, merge?: boolean): Promise<void> {
    const adapter = this._ensureInitialized();
    if (!adapter.updateModelContext) {
      throw new Error('Model context updates are not supported by the current adapter');
    }
    return adapter.updateModelContext(context, merge);
  }

  /**
   * Open an external link.
   * @param url - Any URL but a `javascript:`, `vbscript:`, `data:`, `blob:` or `file:` one
   */
  async openLink(url: string): Promise<void> {
    const adapter = this._ensureInitialized();
    if (!isOpenableLink(url)) throw new Error('openLink refuses javascript:, vbscript:, data:, blob: and file: URLs');
    return adapter.openLink(url);
  }

  /**
   * Request a display mode change.
   * @param mode - Desired display mode
   */
  async requestDisplayMode(mode: DisplayMode): Promise<void> {
    const adapter = this._ensureInitialized();
    return adapter.requestDisplayMode(mode);
  }

  /**
   * Report a desired widget size to the host.
   * @param size - Desired widget dimensions
   */
  async setSize(size: WidgetSize): Promise<void> {
    const adapter = this._ensureInitialized();
    return adapter.setSize(size);
  }

  /**
   * Request widget close.
   */
  async requestClose(): Promise<void> {
    const adapter = this._ensureInitialized();
    return adapter.requestClose();
  }

  /**
   * Set widget state (persisted across sessions).
   * @param state - State object to persist
   */
  setWidgetState(state: Record<string, unknown>): void {
    const adapter = this._ensureInitialized();
    adapter.setWidgetState(state);
  }

  // ============================================
  // Events (delegate to adapter)
  // ============================================

  /**
   * Subscribe to host context changes.
   * @param callback - Called when context changes
   * @returns Unsubscribe function
   */
  onContextChange(callback: (changes: Partial<HostContext>) => void): () => void {
    const adapter = this._ensureInitialized();
    return adapter.onContextChange(callback);
  }

  /**
   * Subscribe to tool result updates.
   * @param callback - Called when tool result is received
   * @returns Unsubscribe function
   */
  onToolResult(callback: (result: unknown) => void): () => void {
    const adapter = this._ensureInitialized();
    return adapter.onToolResult(callback);
  }

  // ============================================
  // Private Helpers
  // ============================================

  /**
   * Ensure the bridge is initialized before operations.
   * Returns the adapter for type-safe access.
   */
  private _ensureInitialized(): PlatformAdapter {
    if (!this._initialized || !this._adapter) {
      throw new Error('FrontMcpBridge is not initialized. Call initialize() first.');
    }
    return this._adapter;
  }

  /**
   * Wrap a promise with a timeout.
   */
  private _withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new NoAnswerError(`Operation timed out after ${ms}ms`));
      }, ms);

      promise
        .then((result) => {
          clearTimeout(timer);
          resolve(result);
        })
        .catch((error) => {
          clearTimeout(timer);
          reject(error);
        });
    });
  }

  /**
   * Emit a bridge event via CustomEvent.
   */
  private _emitEvent<T extends BridgeEventType>(type: T, payload: BridgeEventPayloads[T]): void {
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      try {
        const event = new CustomEvent(type, { detail: payload });
        window.dispatchEvent(event);
      } catch {
        // Ignore event dispatch errors
      }
    }
  }

  /**
   * Log debug message if debugging is enabled.
   */
  private _log(message: string): void {
    if (this._config.debug) {
      console.log(`[FrontMcpBridge] ${message}`);
    }
  }
}

/**
 * Create and initialize a bridge instance.
 * Convenience function for one-liner initialization.
 *
 * @example
 * ```typescript
 * const bridge = await createBridge({ debug: true });
 * const theme = bridge.getTheme();
 * ```
 */
export async function createBridge(config?: BridgeConfig, registry?: AdapterRegistry): Promise<FrontMcpBridge> {
  const bridge = new FrontMcpBridge(config, registry);
  await bridge.initialize();
  return bridge;
}

/**
 * Global bridge instance for singleton pattern.
 * Use with caution - prefer creating instances when possible.
 */
let _globalBridge: FrontMcpBridge | undefined;

/**
 * Get or create the global bridge instance.
 * Initializes automatically on first call.
 */
export async function getGlobalBridge(config?: BridgeConfig): Promise<FrontMcpBridge> {
  if (!_globalBridge) {
    _globalBridge = new FrontMcpBridge(config);
    await _globalBridge.initialize();
  }
  return _globalBridge;
}

/**
 * Reset the global bridge instance.
 * Useful for testing or when switching configurations.
 */
export function resetGlobalBridge(): void {
  if (_globalBridge) {
    _globalBridge.dispose();
    _globalBridge = undefined;
  }
}
