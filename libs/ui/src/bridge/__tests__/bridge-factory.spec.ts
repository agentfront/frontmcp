/**
 * FrontMcpBridge Factory Tests
 */

import { ExtAppsAdapter } from '../adapters/ext-apps.adapter';
import { AdapterRegistry } from '../core/adapter-registry';
import { createBridge, FrontMcpBridge, resetGlobalBridge } from '../core/bridge-factory';
import type { AdapterCapabilities, AdapterConfig, DisplayMode, HostContext, PlatformAdapter } from '../types';

// Minimal mock adapter that doesn't need window
class MockAdapter implements PlatformAdapter {
  readonly id: string = 'mock';
  readonly name = 'Mock Adapter';
  readonly priority: number = 100;
  readonly capabilities: AdapterCapabilities = {
    canCallTools: true,
    canSendMessages: true,
    canOpenLinks: false,
    canPersistState: true,
    hasNetworkAccess: true,
    supportsDisplayModes: false,
    supportsTheme: true,
  };
  public initializeCalled = false;
  public disposeCalled = false;

  canHandle(): boolean {
    return true;
  }

  async initialize(): Promise<void> {
    this.initializeCalled = true;
  }

  dispose(): void {
    this.disposeCalled = true;
  }

  getTheme(): 'light' | 'dark' {
    return 'light';
  }
  getDisplayMode(): DisplayMode {
    return 'inline';
  }
  getUserAgent() {
    return { type: 'web' as const, hover: true, touch: false };
  }
  getLocale(): string {
    return 'en-US';
  }
  getToolInput(): Record<string, unknown> {
    return {};
  }
  getToolOutput(): unknown {
    return undefined;
  }
  getStructuredContent<T = unknown>(): T | null {
    return null;
  }
  getWidgetState(): Record<string, unknown> {
    return {};
  }
  getSafeArea() {
    return { top: 0, bottom: 0, left: 0, right: 0 };
  }
  getViewport() {
    return undefined;
  }
  getHostContext(): HostContext {
    return {
      theme: 'light',
      displayMode: 'inline',
      locale: 'en-US',
      userAgent: { type: 'web', hover: true, touch: false },
      safeArea: { top: 0, bottom: 0, left: 0, right: 0 },
    };
  }
  async callTool(): Promise<unknown> {
    throw new Error('Not implemented');
  }
  async sendMessage(): Promise<void> {
    throw new Error('Not implemented');
  }
  async openLink(): Promise<void> {
    /* noop */
  }
  async requestDisplayMode(): Promise<void> {
    /* noop */
  }
  async setSize(): Promise<void> {
    /* noop */
  }
  async requestClose(): Promise<void> {
    /* noop */
  }
  setWidgetState(): void {
    /* noop */
  }
  onContextChange(): () => void {
    return () => {
      /* noop */
    };
  }
  onToolResult(): () => void {
    return () => {
      /* noop */
    };
  }
}

describe('FrontMcpBridge', () => {
  let registry: AdapterRegistry;
  let mockAdapter: MockAdapter;

  beforeEach(() => {
    registry = new AdapterRegistry();
    mockAdapter = new MockAdapter();
    registry.register('mock', () => mockAdapter);
    resetGlobalBridge();
  });

  describe('initialization', () => {
    it('should initialize with detected adapter', async () => {
      const bridge = new FrontMcpBridge({}, registry);
      await bridge.initialize();

      expect(bridge.initialized).toBe(true);
      expect(bridge.adapterId).toBe('mock');
      expect(mockAdapter.initializeCalled).toBe(true);
    });

    it('should initialize with forced adapter', async () => {
      const bridge = new FrontMcpBridge({ forceAdapter: 'mock' }, registry);
      await bridge.initialize();

      expect(bridge.adapterId).toBe('mock');
    });

    it('should throw when forced adapter not found', async () => {
      const bridge = new FrontMcpBridge({ forceAdapter: 'nonexistent' }, registry);

      await expect(bridge.initialize()).rejects.toThrow('Forced adapter "nonexistent" not found or disabled');
    });

    it('should throw when no adapter detected', async () => {
      const emptyRegistry = new AdapterRegistry();
      const bridge = new FrontMcpBridge({}, emptyRegistry);

      await expect(bridge.initialize()).rejects.toThrow('No suitable adapter detected');
    });

    it('should not reinitialize if already initialized', async () => {
      const bridge = new FrontMcpBridge({}, registry);
      await bridge.initialize();
      mockAdapter.initializeCalled = false;

      await bridge.initialize();

      expect(mockAdapter.initializeCalled).toBe(false);
    });
  });

  describe('properties', () => {
    it('should expose adapter capabilities', async () => {
      const bridge = new FrontMcpBridge({}, registry);
      await bridge.initialize();

      expect(bridge.capabilities?.canCallTools).toBe(true);
      expect(bridge.capabilities?.canSendMessages).toBe(true);
    });

    it('should check capabilities', async () => {
      const bridge = new FrontMcpBridge({}, registry);
      await bridge.initialize();

      expect(bridge.hasCapability('canCallTools')).toBe(true);
      expect(bridge.hasCapability('supportsDisplayModes')).toBe(false);
    });
  });

  describe('data access', () => {
    it('should delegate getTheme to adapter', async () => {
      const bridge = new FrontMcpBridge({}, registry);
      await bridge.initialize();

      const theme = bridge.getTheme();
      expect(theme).toBe('light'); // Default from BaseAdapter
    });

    it('should delegate getDisplayMode to adapter', async () => {
      const bridge = new FrontMcpBridge({}, registry);
      await bridge.initialize();

      const mode = bridge.getDisplayMode();
      expect(mode).toBe('inline'); // Default
    });

    it('should delegate getToolInput to adapter', async () => {
      const bridge = new FrontMcpBridge({}, registry);
      await bridge.initialize();

      const input = bridge.getToolInput();
      expect(input).toEqual({});
    });

    it('should throw if not initialized', () => {
      const bridge = new FrontMcpBridge({}, registry);

      expect(() => bridge.getTheme()).toThrow('not initialized');
    });
  });

  describe('model context', () => {
    it('goes to an adapter that can take it', async () => {
      const updateModelContext = jest.fn().mockResolvedValue(undefined);
      Object.assign(mockAdapter, { updateModelContext });
      const bridge = new FrontMcpBridge({}, registry);
      await bridge.initialize();

      await bridge.updateModelContext({ city: 'Oslo' }, false);

      expect(updateModelContext).toHaveBeenCalledWith({ city: 'Oslo' }, false);
    });

    it('is refused by an adapter that can not', async () => {
      const bridge = new FrontMcpBridge({}, registry);
      await bridge.initialize();

      await expect(bridge.updateModelContext('Oslo')).rejects.toThrow('Model context updates are not supported');
    });
  });

  describe('links', () => {
    it('opens links, and refuses those that can run code', async () => {
      const openLink = jest.spyOn(mockAdapter, 'openLink');
      const bridge = new FrontMcpBridge({}, registry);
      await bridge.initialize();

      for (const url of ['https://example.com/', 'mailto:help@example.com', '/docs']) await bridge.openLink(url);
      await expect(bridge.openLink('javascript:alert(1)')).rejects.toThrow('openLink refuses javascript:');

      expect(openLink.mock.calls.flat()).toEqual(['https://example.com/', 'mailto:help@example.com', '/docs']);
    });
  });

  describe('disposal', () => {
    it('should dispose adapter on bridge disposal', async () => {
      const bridge = new FrontMcpBridge({}, registry);
      await bridge.initialize();

      bridge.dispose();

      expect(mockAdapter.disposeCalled).toBe(true);
      expect(bridge.initialized).toBe(false);
    });
  });

  describe('createBridge helper', () => {
    it('should create and initialize bridge', async () => {
      const bridge = await createBridge({}, registry);

      expect(bridge.initialized).toBe(true);
      expect(bridge.adapterId).toBe('mock');
    });
  });

  describe('disabled adapters', () => {
    it('should respect disabledAdapters config', async () => {
      registry.register('fallback', () => {
        const adapter = new MockAdapter();
        (adapter as any).id = 'fallback';
        (adapter as any).priority = 10;
        return adapter;
      });

      const bridge = new FrontMcpBridge({ disabledAdapters: ['mock'] }, registry);
      await bridge.initialize();

      expect(bridge.adapterId).toBe('fallback');
    });
  });

  describe('a host that leaves the MCP Apps handshake without an answer', () => {
    class ExtAppsWithoutAnswer extends MockAdapter {
      override readonly id = 'ext-apps';
      override readonly priority = 110;
      override async initialize(): Promise<void> {
        await new Promise(() => undefined);
      }
    }

    class OpenAi extends MockAdapter {
      override readonly id = 'openai';
      constructor(private readonly hasWindowOpenAi: boolean) {
        super();
      }
      override canHandle(): boolean {
        return this.hasWindowOpenAi;
      }
    }

    let extApps: MockAdapter;

    beforeEach(() => {
      jest.useFakeTimers();
      extApps = new ExtAppsWithoutAnswer();
      registry.clear();
      registry.register('ext-apps', () => extApps);
    });

    afterEach(() => jest.useRealTimers());

    it('is used through window.openai after a second', async () => {
      registry.register('openai', () => new OpenAi(true));
      const bridge = new FrontMcpBridge({}, registry);
      const started = bridge.initialize();

      await jest.advanceTimersByTimeAsync(1000);
      await started;

      expect(bridge.adapterId).toBe('openai');
      expect(bridge.initialized).toBe(true);
      expect(extApps.disposeCalled).toBe(true);
    });

    it.each([
      ['window.openai is missing', {}, false],
      ['the ext-apps adapter is forced', { forceAdapter: 'ext-apps' }, true],
      ['the openai adapter is disabled', { disabledAdapters: ['openai'] }, true],
    ])('fails when %s', async (_label, config, hasWindowOpenAi) => {
      registry.register('openai', () => new OpenAi(hasWindowOpenAi));
      const bridge = new FrontMcpBridge(config, registry);
      const failed = expect(bridge.initialize()).rejects.toThrow('timed out after 5000ms');

      await jest.advanceTimersByTimeAsync(5000);

      await failed;
      expect(bridge.initialized).toBe(false);
      expect(extApps.disposeCalled).toBe(true);
    });

    it('fails when the host refuses the handshake', async () => {
      extApps.initialize = () => Promise.reject(new Error('Not allowed'));
      registry.register('openai', () => new OpenAi(true));
      const bridge = new FrontMcpBridge({}, registry);

      await expect(bridge.initialize()).rejects.toThrow('Not allowed');

      expect(bridge.adapterId).toBe('ext-apps');
      expect(extApps.disposeCalled).toBe(true);
    });

    it('is used through window.openai when the adapter waits less than a second', async () => {
      const windowBefore = globalThis.window;
      const parent = { postMessage: jest.fn() };
      const listeners = { addEventListener: jest.fn(), removeEventListener: jest.fn(), dispatchEvent: jest.fn() };
      Object.assign(globalThis, { window: { parent, __mcpAppsEnabled: true, ...listeners } });
      registry.register('ext-apps', () => new ExtAppsAdapter({ options: { initTimeout: 200 } }));
      registry.register('openai', () => new OpenAi(true));
      const bridge = new FrontMcpBridge({}, registry);
      const started = bridge.initialize();

      await jest.advanceTimersByTimeAsync(200);
      await started;
      Object.assign(globalThis, { window: windowBefore });

      expect(bridge.adapterId).toBe('openai');
    });
  });

  describe('trustedOrigins', () => {
    function extAppsOrigins(): unknown {
      const configs: (AdapterConfig | undefined)[] = [];
      registry.register('ext-apps', (config) => {
        configs.push(config);
        return new MockAdapter();
      });
      registry.get('ext-apps');
      return configs[0]?.options?.['trustedOrigins'];
    }

    it('limits the ext-apps adapter to the bridge trusted origins', () => {
      new FrontMcpBridge({ trustedOrigins: ['https://host.example'] }, registry);

      expect(extAppsOrigins()).toEqual(['https://host.example']);
    });

    it('lets the ext-apps adapter options narrow the bridge trusted origins but not widen them', () => {
      new FrontMcpBridge(
        {
          trustedOrigins: ['https://host.example'],
          adapterConfigs: {
            'ext-apps': { options: { trustedOrigins: ['https://host.example', 'https://other.example'] } },
          },
        },
        registry,
      );

      expect(extAppsOrigins()).toEqual(['https://host.example']);
    });

    it('refuses ext-apps adapter options that share no origin with the bridge trusted origins', () => {
      expect(
        () =>
          new FrontMcpBridge(
            {
              trustedOrigins: ['https://host.example'],
              adapterConfigs: { 'ext-apps': { options: { trustedOrigins: ['https://other.example'] } } },
            },
            registry,
          ),
      ).toThrow('have no origin in common');
    });
  });
});
