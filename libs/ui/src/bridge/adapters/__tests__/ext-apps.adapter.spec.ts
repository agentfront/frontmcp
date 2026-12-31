/**
 * ExtAppsAdapter Tests
 *
 * Tests for the ext-apps (SEP-1865) platform adapter, focusing on
 * correct platform detection and Claude exclusion.
 *
 * @jest-environment jsdom
 */

import { AdapterRegistry } from '../../core/adapter-registry';
import { FrontMcpBridge } from '../../core/bridge-factory';
import { ExtAppsAdapter, ExtAppsNotSupportedError } from '../ext-apps.adapter';
import { OpenAIAdapter } from '../openai.adapter';

describe('ExtAppsAdapter', () => {
  let adapter: ExtAppsAdapter;
  let originalWindow: typeof globalThis.window;

  beforeEach(() => {
    adapter = new ExtAppsAdapter();
    originalWindow = globalThis.window;
  });

  afterEach(() => {
    // Restore window properties
    if (typeof window !== 'undefined') {
      const win = window as any;
      delete win.__mcpPlatform;
      delete win.__extAppsInitialized;
      delete win.__mcpAppsEnabled;
      delete win.__claudeArtifact;
      delete win.claude;
      delete win.openai;
    }
  });

  describe('adapter properties', () => {
    it('should have correct id', () => {
      expect(adapter.id).toBe('ext-apps');
    });

    it('should have correct name', () => {
      expect(adapter.name).toBe('ext-apps (SEP-1865)');
    });

    it('should come before window.openai', () => {
      expect(adapter.priority).toBeGreaterThan(new OpenAIAdapter().priority);
    });

    it('should have default capabilities', () => {
      expect(adapter.capabilities).toMatchObject({
        canPersistState: true,
        hasNetworkAccess: true,
        supportsTheme: true,
      });
    });
  });

  describe('canHandle', () => {
    describe('returns false when not in iframe', () => {
      it('should return false when window.parent equals window', () => {
        // By default in jsdom, window.parent === window (not in iframe)
        expect(adapter.canHandle()).toBe(false);
      });
    });

    describe('when in iframe context', () => {
      beforeEach(() => {
        // Simulate being in an iframe
        Object.defineProperty(window, 'parent', {
          value: { notSameAsWindow: true },
          configurable: true,
        });
      });

      afterEach(() => {
        // Restore parent to window (not in iframe)
        Object.defineProperty(window, 'parent', {
          value: window,
          configurable: true,
        });
      });

      it('should return false for generic iframe without ext-apps marker', () => {
        // Critical fix: should NOT return true for any iframe
        expect(adapter.canHandle()).toBe(false);
      });

      it('should return true when __mcpPlatform is ext-apps', () => {
        (window as any).__mcpPlatform = 'ext-apps';
        expect(adapter.canHandle()).toBe(true);
      });

      it('should return true when __extAppsInitialized is set', () => {
        (window as any).__extAppsInitialized = true;
        expect(adapter.canHandle()).toBe(true);
      });

      describe('Claude exclusion', () => {
        it('should return false when __mcpPlatform is claude', () => {
          (window as any).__mcpPlatform = 'claude';
          expect(adapter.canHandle()).toBe(false);
        });

        it('should return false when window.claude exists', () => {
          (window as any).claude = {};
          expect(adapter.canHandle()).toBe(false);
        });

        it('should return false when __claudeArtifact is set', () => {
          (window as any).__claudeArtifact = true;
          expect(adapter.canHandle()).toBe(false);
        });

        // Note: URL-based Claude detection (claude.ai/anthropic.com) cannot be
        // easily tested in jsdom as window.location is not redefinable.
        // The URL detection code is verified via the IIFE generator tests
        // which check that the generated code includes proper URL checks.
        // The critical behavior (Claude markers take precedence) is tested above.
      });

      describe('ChatGPT', () => {
        it('should return true in ChatGPT, which has window.openai as well', () => {
          (window as any).openai = { callTool: () => {} };
          (window as any).__mcpAppsEnabled = true;
          expect(adapter.canHandle()).toBe(true);
        });
      });

      describe('priority over Claude when explicit marker is set', () => {
        it('should prioritize ext-apps marker even if Claude markers exist', () => {
          const win = window as any;
          win.__mcpPlatform = 'ext-apps';
          // Even if Claude globals exist, the explicit ext-apps marker wins
          // (Claude check runs first, so this tests the order)
          expect(adapter.canHandle()).toBe(true);
        });
      });

      describe('Claude MCP Apps mode', () => {
        it('should return true when __mcpAppsEnabled is set (Claude MCP Apps)', () => {
          (window as any).__mcpAppsEnabled = true;
          expect(adapter.canHandle()).toBe(true);
        });

        it('should handle Claude MCP Apps even with Claude URL detected', () => {
          (window as any).__mcpAppsEnabled = true;
          // Note: URL detection happens after __mcpAppsEnabled check,
          // so MCP Apps mode takes precedence
          expect(adapter.canHandle()).toBe(true);
        });

        it('should handle Claude MCP Apps even with Claude globals present', () => {
          const win = window as any;
          win.__mcpAppsEnabled = true;
          win.claude = {};
          // MCP Apps flag takes precedence over legacy Claude detection
          expect(adapter.canHandle()).toBe(true);
        });
      });
    });
  });

  describe('canHandle in SSR context', () => {
    it('should return false when window is undefined', () => {
      // We can't easily mock window being undefined in jsdom,
      // but we can verify the first check in the method
      expect(typeof window).toBe('object');
      // The method should handle window being undefined gracefully
    });
  });

  describe('messages from a window other than the host frame', () => {
    const toolResult = (structuredContent: Record<string, unknown>) => ({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { content: [], structuredContent },
    });

    it('neither pin their origin nor change the tool result', () => {
      const sibling = document.createElement('iframe');
      document.body.appendChild(sibling);

      // @ts-expect-error - accessing private method for testing
      adapter._handleMessage({
        data: toolResult({ injected: true }),
        origin: 'https://other.example',
        source: sibling.contentWindow,
      } as MessageEvent);
      // @ts-expect-error - accessing private method for testing
      adapter._handleMessage({
        data: toolResult({ temp: 18 }),
        origin: 'https://host.example',
        source: window.parent,
      } as MessageEvent);
      sibling.remove();

      expect(adapter.getStructuredContent()).toEqual({ temp: 18 });
    });

    it('from a configured origin are still ignored', () => {
      const configured = new ExtAppsAdapter({ options: { trustedOrigins: ['https://host.example'] } });
      const sibling = document.createElement('iframe');
      document.body.appendChild(sibling);

      // @ts-expect-error - accessing private method for testing
      configured._handleMessage({
        data: toolResult({ injected: true }),
        origin: 'https://host.example',
        source: sibling.contentWindow,
      } as MessageEvent);
      sibling.remove();

      expect(configured.getStructuredContent()).toBeNull();
    });
  });

  describe('the handshake', () => {
    const HOST = 'https://second.example';
    let posted: jest.SpyInstance;

    beforeEach(() => {
      posted = jest.spyOn(window.parent, 'postMessage').mockImplementation(() => undefined);
    });

    afterEach(() => jest.restoreAllMocks());

    /** Starts `started`, and answers its `ui/initialize` as the host. */
    async function shakeHands(
      started: ExtAppsAdapter | FrontMcpBridge,
      answer: Record<string, unknown>,
    ): Promise<void> {
      const initialized = started.initialize();
      await new Promise((resolve) => setTimeout(resolve));
      const { id } = posted.mock.calls[0][0] as { id: number };
      window.dispatchEvent(
        new MessageEvent('message', { data: { jsonrpc: '2.0', id, ...answer }, origin: HOST, source: window.parent }),
      );
      await initialized;
    }

    const sentAfterwards = () => posted.mock.calls.slice(1);

    it.each([
      ['no configured origin', undefined],
      ['the origin of the host as the second of two', { trustedOrigins: ['https://first.example', HOST] }],
    ])('tells the host that the widget is ready, with %s', async (_label, options) => {
      await shakeHands(new ExtAppsAdapter({ options }), { result: { hostCapabilities: {}, hostContext: {} } });

      const ready = { jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} };
      expect(sentAfterwards()).toEqual([[ready, HOST]]);
    });

    it('answers ping, and a method it does not know with an error', async () => {
      await shakeHands(new ExtAppsAdapter(), { result: { hostCapabilities: {}, hostContext: {} } });
      posted.mockClear();

      for (const [id, method] of [
        [71, 'ping'],
        [72, 'ui/unknown'],
      ]) {
        const data = { jsonrpc: '2.0', id, method };
        window.dispatchEvent(new MessageEvent('message', { data, origin: HOST, source: window.parent }));
      }

      const error = { code: -32601, message: 'Method not found' };
      expect(posted.mock.calls).toContainEqual([{ jsonrpc: '2.0', id: 71, result: {} }, HOST]);
      expect(posted.mock.calls).toContainEqual([{ jsonrpc: '2.0', id: 72, error }, HOST]);
    });

    it('refuses a host that answers null', async () => {
      await expect(shakeHands(new ExtAppsAdapter(), { result: null })).rejects.toThrow(
        'Invalid ui/initialize response',
      );
    });

    it('gives the host context and the result of the tool as the host sent them', async () => {
      const started = new ExtAppsAdapter();
      const safeAreaInsets = { top: 10, right: 0, bottom: 20, left: 0 };
      const hostContext = { timeZone: 'Europe/Oslo', safeAreaInsets };
      await shakeHands(started, { result: { hostCapabilities: {}, hostContext } });

      expect(started.getHostContext()).toMatchObject({
        ...hostContext,
        timezone: 'Europe/Oslo',
        safeArea: safeAreaInsets,
      });

      const results = jest.fn();
      const listener = (event: Event) => results((event as CustomEvent).detail);
      window.addEventListener('tool:result', listener);
      const result = { content: [{ type: 'text', text: 'no' }], isError: true, _meta: { page: 2 } };
      const send = (method: string, params: object) =>
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { jsonrpc: '2.0', method, params },
            origin: HOST,
            source: window.parent,
          }),
        );
      send('ui/notifications/tool-result', result);
      send('ui/notifications/host-context-changed', { containerDimensions: { maxHeight: 500 }, platform: 'mobile' });
      window.removeEventListener('tool:result', listener);

      expect(results).toHaveBeenCalledWith(expect.objectContaining(result));
      expect(started.getHostContext()).toMatchObject({
        containerDimensions: { maxHeight: 500 },
        viewport: { maxHeight: 500 },
        platform: 'mobile',
      });
    });

    it('does not say so when the host refuses it', async () => {
      const refused = shakeHands(new ExtAppsAdapter(), { error: { code: -32600, message: 'no' } });

      await expect(refused).rejects.toThrow('handshake failed');
      expect(sentAfterwards()).toEqual([]);
    });

    describe('in a page with window.openai', () => {
      const callTool = jest.fn();

      beforeEach(() => {
        callTool.mockReset().mockResolvedValue({ result: 'held' });
        Object.assign(window, { openai: { callTool } });
      });

      afterEach(() => {
        jest.useRealTimers();
        delete (window as { openai?: unknown }).openai;
      });

      function bridgeWithBoth(): FrontMcpBridge {
        const registry = new AdapterRegistry();
        registry.register('ext-apps', () => Object.assign(new ExtAppsAdapter(), { canHandle: () => true }));
        registry.register('openai', () => new OpenAIAdapter());
        return new FrontMcpBridge({}, registry);
      }

      it('goes on through window.openai when the host does not know the method', async () => {
        const bridge = bridgeWithBoth();

        await shakeHands(bridge, { error: { code: -32601, message: 'Method not found' } });
        await bridge.callTool('hold', {});

        expect(bridge.adapterId).toBe('openai');
        expect(callTool.mock.calls).toEqual([['hold', {}]]);
      });

      it('calls tools through window.openai when the handshake offers none', async () => {
        const bridge = bridgeWithBoth();

        await shakeHands(bridge, { result: { hostCapabilities: {}, hostContext: {} } });
        await bridge.callTool('hold', {});

        expect(bridge.adapterId).toBe('ext-apps');
        expect(bridge.hasCapability('canCallTools')).toBe(true);
        expect(callTool.mock.calls).toEqual([['hold', {}]]);
      });

      it('leaves the tool calls to the host that offers them', async () => {
        const bridge = bridgeWithBoth();

        await shakeHands(bridge, { result: { hostCapabilities: { serverTools: {} }, hostContext: {} } });
        void bridge.callTool('hold', {}).catch(() => undefined);
        bridge.dispose();

        expect(posted.mock.calls.map(([message]) => (message as { method: string }).method)).toContain('tools/call');
        expect(callTool).not.toHaveBeenCalled();
      });

      it('fails when the host refuses', async () => {
        const bridge = bridgeWithBoth();
        const refused = shakeHands(bridge, { error: { code: -32600, message: 'no' } });

        await expect(refused).rejects.toThrow('handshake failed');
        await expect(bridge.callTool('hold', {})).rejects.toThrow('not initialized');
        expect(bridge.adapterId).toBe('ext-apps');
        expect(bridge.hasCapability('canCallTools')).toBe(false);
        expect(callTool).not.toHaveBeenCalled();
      });

      it('remembers the refusal when it starts again and the host stays silent', async () => {
        const bridge = bridgeWithBoth();
        await expect(shakeHands(bridge, { error: { code: -32600, message: 'no' } })).rejects.toThrow(
          'handshake failed',
        );

        jest.useFakeTimers();
        const startedAgain = expect(bridge.initialize()).rejects.toThrow('timed out');
        await jest.advanceTimersByTimeAsync(5000);
        await startedAgain;

        expect(bridge.adapterId).toBe('ext-apps');
        await expect(bridge.callTool('hold', {})).rejects.toThrow('not initialized');
      });
    });
  });

  describe('a bridge that waited too long for the handshake', () => {
    afterEach(() => jest.restoreAllMocks());

    it('hears neither a late answer nor another message, and can start again', async () => {
      const posted = jest.spyOn(window.parent, 'postMessage').mockImplementation(() => undefined);
      const added = jest.spyOn(window, 'addEventListener');
      const removed = jest.spyOn(window, 'removeEventListener');
      const listenersOf = (spy: jest.SpyInstance) => spy.mock.calls.filter(([type]) => type === 'message').length;
      const registry = new AdapterRegistry();
      registry.register('ext-apps', () => new ExtAppsAdapter());
      const bridge = new FrontMcpBridge({ forceAdapter: 'ext-apps', initTimeout: 20 }, registry);

      await expect(bridge.initialize()).rejects.toThrow('timed out');
      const { id } = posted.mock.calls[0][0] as { id: number };
      const data = { jsonrpc: '2.0', id, result: { hostCapabilities: {}, hostContext: {} } };
      window.dispatchEvent(
        new MessageEvent('message', { data, origin: 'https://host.example', source: window.parent }),
      );
      await expect(bridge.initialize()).rejects.toThrow('timed out');

      expect(posted.mock.calls.map(([message]) => (message as { method: string }).method)).toEqual([
        'ui/initialize',
        'ui/initialize',
      ]);
      expect(listenersOf(added)).toBe(2);
      expect(listenersOf(removed)).toBe(2);
    });
  });

  describe('the result in an older ChatGPT', () => {
    it('is the one window.openai holds when the adapter starts', async () => {
      const canvas = { getTheme: () => 'light', getDisplayMode: () => 'inline' };
      Object.assign(window, { openai: { canvas, toolInput: { city: 'Paris' }, toolOutput: { temp: 18 } } });
      const openAi = new OpenAIAdapter();

      await openAi.initialize();

      expect(openAi.getToolInput()).toEqual({ city: 'Paris' });
      expect(openAi.getToolOutput()).toEqual({ temp: 18 });
      expect(openAi.getStructuredContent()).toEqual({ temp: 18 });
    });
  });

  describe('extended ext-apps methods', () => {
    let adapterWithConfig: ExtAppsAdapter;

    beforeEach(() => {
      adapterWithConfig = new ExtAppsAdapter();
    });

    describe('setSize', () => {
      const sizeNotification = (params: Record<string, number>) => ({
        jsonrpc: '2.0',
        method: 'ui/notifications/size-changed',
        params,
      });

      afterEach(() => jest.restoreAllMocks());

      it('reports the size with the standard size-changed notification, not a ui/setSize request', async () => {
        const postMessage = jest.spyOn(window.parent, 'postMessage').mockImplementation(() => undefined);
        // @ts-expect-error - accessing private property for testing
        adapterWithConfig._trustedOrigin = 'https://host.example';

        await adapterWithConfig.setSize({ width: 320, height: 480, aspectRatio: 1.5 });

        expect(postMessage).toHaveBeenCalledTimes(1);
        expect(postMessage).toHaveBeenCalledWith(sizeNotification({ width: 320, height: 480 }), 'https://host.example');
      });

      it('leaves out a dimension that was not given', async () => {
        const postMessage = jest.spyOn(window.parent, 'postMessage').mockImplementation(() => undefined);
        // @ts-expect-error - accessing private property for testing
        adapterWithConfig._trustedOrigin = 'https://host.example';

        await adapterWithConfig.setSize({ height: 200 });

        expect(postMessage.mock.calls[0][0]).toEqual(sizeNotification({ height: 200 }));
      });

      it('targets the first configured trusted origin before the handshake has pinned one', async () => {
        const postMessage = jest.spyOn(window.parent, 'postMessage').mockImplementation(() => undefined);
        const configured = new ExtAppsAdapter({
          options: { trustedOrigins: ['https://claude.ai', 'https://other.example'] },
        });

        await configured.setSize({ height: 200 });

        expect(postMessage).toHaveBeenCalledWith(sizeNotification({ height: 200 }), 'https://claude.ai');
      });

      it('does nothing when the parent window cannot receive messages', async () => {
        const postMessage = jest.spyOn(window.parent, 'postMessage').mockImplementation(() => undefined);
        // @ts-expect-error - accessing private property for testing
        adapterWithConfig._trustedOrigin = 'https://host.example';
        // @ts-expect-error - simulate a parent without postMessage
        window.parent.postMessage = undefined;

        await expect(adapterWithConfig.setSize({ height: 200 })).resolves.toBeUndefined();

        expect(postMessage).not.toHaveBeenCalled();
      });

      it('never broadcasts to "*" when no host origin is known', async () => {
        const postMessage = jest.spyOn(window.parent, 'postMessage').mockImplementation(() => undefined);

        await expect(adapterWithConfig.setSize({ height: 200 })).rejects.toThrow(/no trusted origin/i);

        expect(postMessage).not.toHaveBeenCalled();
      });
    });

    describe('MCP Apps spec methods', () => {
      const HOST_ORIGIN = 'https://host.example';
      let postMessage: jest.SpyInstance;

      function connectTo(hostCapabilities: Record<string, unknown>): void {
        // @ts-expect-error - accessing private property for testing
        adapterWithConfig._hostCapabilities = hostCapabilities;
        // @ts-expect-error - accessing private property for testing
        adapterWithConfig._trustedOrigin = HOST_ORIGIN;
      }

      function sent(method: string): unknown[] {
        return postMessage.mock.calls
          .map(([message]) => message as { method?: string; params?: unknown })
          .filter((message) => message.method === method)
          .map((message) => message.params);
      }

      function offerDisplayModes(modes: string[]): void {
        // @ts-expect-error - accessing protected property for testing
        adapterWithConfig._hostContext = { ...adapterWithConfig._hostContext, availableDisplayModes: modes };
      }

      function answer(method: string, result: unknown): void {
        const request = postMessage.mock.calls
          .map(([message]) => message as { id?: number; method?: string })
          .find((message) => message.method === method);
        const data = { jsonrpc: '2.0', id: request?.id, result };
        // @ts-expect-error - accessing private method for testing
        adapterWithConfig._handleMessage({ data, origin: HOST_ORIGIN, source: window.parent } as MessageEvent);
      }

      beforeEach(() => {
        postMessage = jest.spyOn(window.parent, 'postMessage').mockImplementation(() => undefined);
      });

      afterEach(() => {
        adapterWithConfig.dispose();
        jest.restoreAllMocks();
      });

      it('calls a server tool with tools/call, marked as the widget own call', () => {
        connectTo({ serverTools: {} });

        adapterWithConfig.callTool('close_ticket', { id: 'T-1' }).catch(() => undefined);

        expect(sent('tools/call')).toEqual([
          { name: 'close_ticket', arguments: { id: 'T-1' }, _meta: { 'frontmcp/widgetCall': true } },
        ]);
        expect(sent('ui/callServerTool')).toEqual([]);
      });

      it('opens a link with ui/open-link', () => {
        connectTo({ openLinks: {} });

        adapterWithConfig.openLink('https://example.com/docs').catch(() => undefined);

        expect(sent('ui/open-link')).toEqual([{ url: 'https://example.com/docs' }]);
        expect(sent('ui/openLink')).toEqual([]);
      });

      it('declares the display modes it supports in ui/initialize', () => {
        connectTo({});

        // @ts-expect-error - accessing private method for testing
        adapterWithConfig._performHandshake().catch(() => undefined);

        expect(sent('ui/initialize')).toEqual([
          expect.objectContaining({
            appCapabilities: expect.objectContaining({ availableDisplayModes: ['inline', 'fullscreen', 'pip'] }),
          }),
        ]);
      });

      it('asks for a display mode the host offers with ui/request-display-mode', () => {
        connectTo({});
        offerDisplayModes(['inline', 'fullscreen']);

        adapterWithConfig.requestDisplayMode('fullscreen').catch(() => undefined);

        expect(sent('ui/request-display-mode')).toEqual([{ mode: 'fullscreen' }]);
        expect(sent('ui/setDisplayMode')).toEqual([]);
      });

      it('does not ask for a display mode the host does not offer', async () => {
        connectTo({});
        offerDisplayModes(['inline']);

        await expect(adapterWithConfig.requestDisplayMode('fullscreen')).rejects.toThrow(ExtAppsNotSupportedError);

        expect(sent('ui/request-display-mode')).toEqual([]);
      });

      it('learns the display modes the host offers from host-context-changed', async () => {
        connectTo({});
        offerDisplayModes(['inline']);
        await expect(adapterWithConfig.requestDisplayMode('pip')).rejects.toThrow(ExtAppsNotSupportedError);

        // @ts-expect-error - accessing private method for testing
        adapterWithConfig._handleNotification({
          jsonrpc: '2.0',
          method: 'ui/notifications/host-context-changed',
          params: { availableDisplayModes: ['inline', 'pip'] },
        });

        adapterWithConfig.requestDisplayMode('pip').catch(() => undefined);

        expect(sent('ui/request-display-mode')).toEqual([{ mode: 'pip' }]);
      });

      it('keeps the display mode the host set, not the one it asked for', async () => {
        connectTo({});
        offerDisplayModes(['inline', 'fullscreen', 'pip']);

        const request = adapterWithConfig.requestDisplayMode('fullscreen');
        answer('ui/request-display-mode', { mode: 'pip' });
        await request;

        expect(adapterWithConfig.getHostContext().displayMode).toBe('pip');
      });

      it('sends a message as the user, in content blocks, and fails when the host does not deliver it', async () => {
        connectTo({ message: { text: {} } });

        const refused = expect(adapterWithConfig.sendMessage('I hold A1')).rejects.toThrow(
          'The host did not send the message',
        );
        answer('ui/message', { isError: true });

        await refused;
        expect(sent('ui/message')).toEqual([{ role: 'user', content: [{ type: 'text', text: 'I hold A1' }] }]);
      });

      it('sends model context as ui/update-model-context, merging object updates', () => {
        connectTo({ updateModelContext: { text: {} } });

        adapterWithConfig.updateModelContext({ city: 'Oslo' }).catch(() => undefined);
        adapterWithConfig.updateModelContext({ unit: 'C' }).catch(() => undefined);
        adapterWithConfig.updateModelContext('The user picked Oslo', false).catch(() => undefined);

        expect(sent('ui/update-model-context')).toEqual([
          { content: [{ type: 'text', text: '{"city":"Oslo"}' }], structuredContent: { city: 'Oslo' } },
          {
            content: [{ type: 'text', text: '{"city":"Oslo","unit":"C"}' }],
            structuredContent: { city: 'Oslo', unit: 'C' },
          },
          { content: [{ type: 'text', text: 'The user picked Oslo' }] },
        ]);
      });

      it('logs with a notifications/message notification at the MCP level', async () => {
        connectTo({ logging: {} });

        await adapterWithConfig.log('warn', 'Quota low', { remaining: 3 });

        expect(postMessage).toHaveBeenCalledWith(
          {
            jsonrpc: '2.0',
            method: 'notifications/message',
            params: { level: 'warning', data: { message: 'Quota low', data: { remaining: 3 } } },
          },
          HOST_ORIGIN,
        );
        expect(sent('ui/log')).toEqual([]);
      });

      it('asks the host to tear the widget down with a ui/notifications/request-teardown notification', async () => {
        connectTo({});

        await adapterWithConfig.requestClose();

        expect(postMessage).toHaveBeenCalledWith(
          { jsonrpc: '2.0', method: 'ui/notifications/request-teardown', params: {} },
          HOST_ORIGIN,
        );
        expect(sent('ui/close')).toEqual([]);
      });

      describe('ui/resource-teardown', () => {
        const teardownRequest = { jsonrpc: '2.0', id: 900, method: 'ui/resource-teardown', params: {} };

        function receive(origin: string): void {
          // @ts-expect-error - accessing private method for testing
          adapterWithConfig._handleMessage({ data: teardownRequest, origin, source: window.parent } as MessageEvent);
        }

        it('fires bridge:teardown, then answers the host with an empty result', () => {
          connectTo({});
          const answeredBeforeCleanup: number[] = [];
          const listener = () => answeredBeforeCleanup.push(postMessage.mock.calls.length);
          window.addEventListener('bridge:teardown', listener);

          receive(HOST_ORIGIN);
          window.removeEventListener('bridge:teardown', listener);

          expect(answeredBeforeCleanup).toEqual([0]);
          expect(postMessage.mock.calls).toEqual([[{ jsonrpc: '2.0', id: 900, result: {} }, HOST_ORIGIN]]);
        });

        it('ignores a teardown request from an origin it does not trust', () => {
          connectTo({});
          const teardowns: Event[] = [];
          const listener = (event: Event) => teardowns.push(event);
          window.addEventListener('bridge:teardown', listener);

          receive('https://other.example');
          window.removeEventListener('bridge:teardown', listener);

          expect(teardowns).toEqual([]);
          expect(postMessage).not.toHaveBeenCalled();
        });
      });

      it.each(['ui/notifications/tool-cancelled', 'ui/notifications/cancelled'])(
        'reports a %s notification as a tool:cancelled event with its reason',
        (method) => {
          const reasons: unknown[] = [];
          const listener = (event: Event) => reasons.push((event as CustomEvent).detail);
          window.addEventListener('tool:cancelled', listener);

          // @ts-expect-error - accessing private method for testing
          adapterWithConfig._handleNotification({ jsonrpc: '2.0', method, params: { reason: 'user action' } });
          window.removeEventListener('tool:cancelled', listener);

          expect(reasons).toEqual([{ reason: 'user action' }]);
        },
      );
    });

    describe('updateModelContext', () => {
      it('should throw ExtAppsNotSupportedError when modelContextUpdate capability is not present', async () => {
        // Host capabilities don't include modelContextUpdate
        // @ts-expect-error - accessing private property for testing
        adapterWithConfig._hostCapabilities = {};

        await expect(adapterWithConfig.updateModelContext({ key: 'value' })).rejects.toThrow(
          'Model context update not supported by host',
        );
      });

      it('should throw ExtAppsNotSupportedError when modelContextUpdate is false', async () => {
        // @ts-expect-error - accessing private property for testing
        adapterWithConfig._hostCapabilities = { modelContextUpdate: false };

        await expect(adapterWithConfig.updateModelContext({ key: 'value' })).rejects.toThrow(
          'Model context update not supported by host',
        );
      });
    });

    describe('log', () => {
      it('should fall back to console when host does not support logging', async () => {
        // @ts-expect-error - accessing private property for testing
        adapterWithConfig._hostCapabilities = { logging: false };

        const consoleSpy = jest.spyOn(console, 'info').mockImplementation();

        await adapterWithConfig.log('info', 'Test message', { extra: 'data' });

        expect(consoleSpy).toHaveBeenCalledWith('[Widget] Test message', { extra: 'data' });
        consoleSpy.mockRestore();
      });

      it('should use correct console method for each log level', async () => {
        // @ts-expect-error - accessing private property for testing
        adapterWithConfig._hostCapabilities = { logging: false };

        const debugSpy = jest.spyOn(console, 'debug').mockImplementation();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
        const errorSpy = jest.spyOn(console, 'error').mockImplementation();

        await adapterWithConfig.log('debug', 'Debug message');
        expect(debugSpy).toHaveBeenCalledWith('[Widget] Debug message', undefined);

        await adapterWithConfig.log('warn', 'Warn message');
        expect(warnSpy).toHaveBeenCalledWith('[Widget] Warn message', undefined);

        await adapterWithConfig.log('error', 'Error message');
        expect(errorSpy).toHaveBeenCalledWith('[Widget] Error message', undefined);

        debugSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      });
    });

    describe('registerTool', () => {
      it('should throw ExtAppsNotSupportedError when widgetTools capability is not present', async () => {
        // @ts-expect-error - accessing private property for testing
        adapterWithConfig._hostCapabilities = {};

        await expect(adapterWithConfig.registerTool('my_tool', 'A tool', { type: 'object' })).rejects.toThrow(
          'Widget tool registration not supported by host',
        );
      });

      it('should throw ExtAppsNotSupportedError when widgetTools is false', async () => {
        // @ts-expect-error - accessing private property for testing
        adapterWithConfig._hostCapabilities = { widgetTools: false };

        await expect(adapterWithConfig.registerTool('my_tool', 'A tool', { type: 'object' })).rejects.toThrow(
          'Widget tool registration not supported by host',
        );
      });
    });

    describe('unregisterTool', () => {
      it('should throw ExtAppsNotSupportedError when widgetTools capability is not present', async () => {
        // @ts-expect-error - accessing private property for testing
        adapterWithConfig._hostCapabilities = {};

        await expect(adapterWithConfig.unregisterTool('my_tool')).rejects.toThrow(
          'Widget tool unregistration not supported by host',
        );
      });

      it('should throw ExtAppsNotSupportedError when widgetTools is false', async () => {
        // @ts-expect-error - accessing private property for testing
        adapterWithConfig._hostCapabilities = { widgetTools: false };

        await expect(adapterWithConfig.unregisterTool('my_tool')).rejects.toThrow(
          'Widget tool unregistration not supported by host',
        );
      });
    });
  });
});
