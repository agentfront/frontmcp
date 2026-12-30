/**
 * OpenAI Platform Adapter
 *
 * Adapter for OpenAI's ChatGPT Apps SDK.
 * Provides full widget functionality including tool calls, messaging,
 * and display mode changes via the window.openai API.
 *
 * @packageDocumentation
 */

import type { DisplayMode, HostContext, WidgetSize } from '../types';
import { BaseAdapter, DEFAULT_CAPABILITIES } from './base-adapter';

/** The values of `window.openai`, which ChatGPT also sends with `openai:set_globals` when they change. */
interface OpenAIGlobals {
  theme?: string;
  displayMode?: string;
  toolInput?: Record<string, unknown> | null;
  toolOutput?: unknown;
}

/**
 * OpenAI SDK global interface (simplified type).
 */
interface OpenAISDK extends OpenAIGlobals {
  callTool?(name: string, args: Record<string, unknown>): Promise<unknown>;
  sendFollowUpMessage?(message: { prompt: string }): Promise<void>;
  openExternal?(link: { href: string }): void;
  requestDisplayMode?(request: { mode: DisplayMode }): Promise<{ mode?: DisplayMode } | undefined>;
  notifyIntrinsicHeight?(height: number): void;
  requestClose?(): Promise<void> | void;
  canvas?: {
    getTheme(): string;
    getDisplayMode(): string;
    setDisplayMode(mode: string): Promise<void>;
    sendMessage(text: string): Promise<void>;
    openLink(url: string): Promise<void>;
    callServerTool(name: string, args: Record<string, unknown>): Promise<unknown>;
    onContextChange(callback: (context: Partial<HostContext>) => void): () => void;
    onToolResult?(callback: (result: unknown) => void): () => void;
    close(): Promise<void>;
    getContext?(): Partial<HostContext>;
    /** Optional sizing hint API (forward-compat; some Apps SDK builds expose it). */
    setWidgetHeight?(height: number): Promise<void> | void;
  };
}

/**
 * OpenAI Apps SDK adapter.
 *
 * Detects the presence of `window.openai` and proxies all operations
 * through the ChatGPT Apps SDK.
 *
 * @example
 * ```typescript
 * import { OpenAIAdapter } from '@frontmcp/ui/bridge';
 *
 * const adapter = new OpenAIAdapter();
 * if (adapter.canHandle()) {
 *   await adapter.initialize();
 *   const theme = adapter.getTheme();
 * }
 * ```
 */
export class OpenAIAdapter extends BaseAdapter {
  readonly id = 'openai';
  readonly name = 'OpenAI ChatGPT';
  readonly priority = 100;

  private _unsubscribeGlobals: (() => void) | undefined;
  private _unsubscribeContext: (() => void) | undefined;
  private _unsubscribeToolResult: (() => void) | undefined;

  constructor() {
    super();
    this._capabilities = {
      ...DEFAULT_CAPABILITIES,
      canCallTools: true,
      canSendMessages: true,
      canOpenLinks: true,
      canPersistState: true,
      hasNetworkAccess: true,
      supportsDisplayModes: true,
      supportsTheme: true,
    };
  }

  /**
   * Check if OpenAI Apps SDK is available.
   */
  canHandle(): boolean {
    return Boolean(this._openai?.canvas) || typeof this._openai?.callTool === 'function';
  }

  private get _openai(): OpenAISDK | undefined {
    return typeof window === 'undefined' ? undefined : (window as { openai?: OpenAISDK }).openai;
  }

  /**
   * Initialize the OpenAI adapter.
   */
  override async initialize(): Promise<void> {
    if (this._initialized) return;

    // Call base initialization (loads widget state, reads injected data)
    await super.initialize();

    // Get initial context from OpenAI SDK
    this._syncContextFromSDK();
    this._syncData(this._openai ?? {});
    this._listenToGlobals();

    // Subscribe to context changes
    if (this._openai?.canvas?.onContextChange) {
      this._unsubscribeContext = this._openai.canvas.onContextChange((changes) => {
        this._notifyContextChange(changes);
      });
    }

    // Subscribe to tool results if available
    if (this._openai?.canvas?.onToolResult) {
      this._unsubscribeToolResult = this._openai.canvas.onToolResult((result) => {
        this._notifyToolResult(result);
      });
    }
  }

  /**
   * Dispose adapter resources.
   */
  override dispose(): void {
    this._unsubscribeGlobals?.();
    this._unsubscribeGlobals = undefined;
    if (this._unsubscribeContext) {
      this._unsubscribeContext();
      this._unsubscribeContext = undefined;
    }
    if (this._unsubscribeToolResult) {
      this._unsubscribeToolResult();
      this._unsubscribeToolResult = undefined;
    }
    super.dispose();
  }

  // ============================================
  // Data Access (override with SDK calls)
  // ============================================

  override getTheme(): 'light' | 'dark' {
    if (this._openai?.canvas?.getTheme) {
      const theme = this._openai.canvas.getTheme();
      return theme === 'dark' ? 'dark' : 'light';
    }
    return super.getTheme();
  }

  override getDisplayMode(): DisplayMode {
    if (this._openai?.canvas?.getDisplayMode) {
      const mode = this._openai.canvas.getDisplayMode();
      if (mode === 'fullscreen' || mode === 'pip' || mode === 'carousel') {
        return mode;
      }
      return 'inline';
    }
    return super.getDisplayMode();
  }

  // ============================================
  // Actions (proxy to SDK)
  // ============================================

  override async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (this._openai?.callTool) return this._openai.callTool(name, args);
    if (!this._openai?.canvas?.callServerTool) {
      throw new Error('callTool not available in OpenAI SDK');
    }
    return this._openai.canvas.callServerTool(name, args);
  }

  override async sendMessage(content: string): Promise<void> {
    if (this._openai?.sendFollowUpMessage) return this._openai.sendFollowUpMessage({ prompt: content });
    if (!this._openai?.canvas?.sendMessage) {
      throw new Error('sendFollowUpMessage not available in OpenAI SDK');
    }
    await this._openai.canvas.sendMessage(content);
  }

  override async openLink(url: string): Promise<void> {
    if (this._openai?.openExternal) {
      this._openai.openExternal({ href: url });
    } else if (this._openai?.canvas?.openLink) {
      await this._openai.canvas.openLink(url);
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }

  override async requestDisplayMode(mode: DisplayMode): Promise<void> {
    if (this._openai?.requestDisplayMode) {
      const answer = await this._openai.requestDisplayMode({ mode });
      this._hostContext = { ...this._hostContext, displayMode: answer?.mode ?? mode };
      return;
    }
    if (!this._openai?.canvas?.setDisplayMode) {
      return super.requestDisplayMode(mode);
    }
    await this._openai.canvas.setDisplayMode(mode);
    this._hostContext = { ...this._hostContext, displayMode: mode };
  }

  /**
   * Report a desired widget size to ChatGPT.
   *
   * The height goes to `notifyIntrinsicHeight`, or to `canvas.setWidgetHeight`, where one of
   * them exists. A `displayMode` hint is forwarded to `canvas.setDisplayMode`.
   */
  override async setSize(size: WidgetSize): Promise<void> {
    if (typeof size.height === 'number') this._openai?.notifyIntrinsicHeight?.(size.height);
    const canvas = this._openai?.canvas;
    if (!canvas) return;
    if (size.displayMode && canvas.setDisplayMode) {
      await canvas.setDisplayMode(size.displayMode);
    }
    if (typeof size.height === 'number' && canvas.setWidgetHeight) {
      await canvas.setWidgetHeight(size.height);
    }
  }

  override async requestClose(): Promise<void> {
    if (this._openai?.requestClose) {
      await this._openai.requestClose();
    } else if (this._openai?.canvas?.close) {
      await this._openai.canvas.close();
    }
  }

  // ============================================
  // Private Helpers
  // ============================================

  /** The call's data, which may have come while the MCP Apps handshake was waited for. */
  private _syncData({ toolInput, toolOutput }: OpenAIGlobals): void {
    if (toolInput) this._toolInput = toolInput;
    if (toolOutput !== undefined && toolOutput !== null) {
      this._structuredContent = toolOutput;
      this._notifyToolResult(toolOutput);
    }
  }

  private _listenToGlobals(): void {
    const onGlobals = (event: Event): void => {
      const globals = (event as CustomEvent<{ globals?: OpenAIGlobals } | undefined>).detail?.globals ?? {};
      this._syncData(globals);
      const changes = this._contextOf(globals);
      if (Object.keys(changes).length > 0) this._notifyContextChange(changes);
    };
    window.addEventListener('openai:set_globals', onGlobals);
    this._unsubscribeGlobals = () => window.removeEventListener('openai:set_globals', onGlobals);
  }

  private _contextOf({ theme, displayMode }: OpenAIGlobals): Partial<HostContext> {
    const context: Partial<HostContext> = {};
    if (theme === 'dark' || theme === 'light') context.theme = theme;
    if (displayMode === 'fullscreen' || displayMode === 'pip' || displayMode === 'inline') {
      context.displayMode = displayMode;
    }
    return context;
  }

  /**
   * Sync context from OpenAI SDK.
   */
  private _syncContextFromSDK(): void {
    this._hostContext = { ...this._hostContext, ...this._contextOf(this._openai ?? {}) };
    if (!this._openai?.canvas) return;

    // Update theme
    if (this._openai.canvas.getTheme) {
      const theme = this._openai.canvas.getTheme();
      this._hostContext.theme = theme === 'dark' ? 'dark' : 'light';
    }

    // Update display mode
    if (this._openai.canvas.getDisplayMode) {
      const mode = this._openai.canvas.getDisplayMode();
      if (mode === 'fullscreen' || mode === 'pip' || mode === 'carousel' || mode === 'inline') {
        this._hostContext.displayMode = mode;
      }
    }

    // Get full context if available
    if (this._openai.canvas.getContext) {
      const ctx = this._openai.canvas.getContext();
      if (ctx) {
        this._hostContext = { ...this._hostContext, ...ctx };
      }
    }
  }
}

/**
 * Factory function for creating OpenAI adapter instances.
 */
export function createOpenAIAdapter(): OpenAIAdapter {
  return new OpenAIAdapter();
}
