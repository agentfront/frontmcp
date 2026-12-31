/**
 * @jest-environment jsdom
 */
/**
 * What an MCP Apps host may rely on: its requests are answered, the widget says once that it is ready, also after a
 * late answer to the handshake, and the host context is read by the names of the specification.
 */
import { createBridgeFrame, HOST_ORIGIN, type BridgeFrame, type FrameWindow } from './bridge-frame';

const ANSWER = { hostCapabilities: {}, hostContext: { theme: 'dark' } };

describe.each([
  ['minified', true],
  ['unminified', false],
])('the bridge and an MCP Apps host (%s)', (_label, minify) => {
  let frame: BridgeFrame;

  afterEach(() => {
    frame.destroy();
    jest.useRealTimers();
  });

  const request = (method: string, id: number) =>
    frame.win.dispatchEvent(
      new frame.win.MessageEvent('message', {
        data: { jsonrpc: '2.0', id, method, params: {} },
        origin: HOST_ORIGIN,
        source: window,
      }),
    );
  const readyMessages = () => frame.notifications('ui/notifications/initialized');

  it('answers ping, and a method it does not know with an error', async () => {
    frame = createBridgeFrame({ minify });
    await frame.settle();
    await frame.answer('ui/initialize', ANSWER);

    request('ping', 71);
    request('ui/unknown', 72);

    expect(frame.posted.filter((message) => (message.id ?? 0) > 70)).toEqual([
      { jsonrpc: '2.0', id: 71, result: {} },
      { jsonrpc: '2.0', id: 72, error: { code: -32601, message: 'Method not found' } },
    ]);
  });

  it('gives each field of the host context under the name of MCP Apps and the one it had before', async () => {
    frame = createBridgeFrame({ minify });
    await frame.settle();
    const insets = { top: 10, right: 0, bottom: 20, left: 0 };
    await frame.answer('ui/initialize', {
      hostCapabilities: {},
      hostContext: { timeZone: 'Europe/Oslo', safeAreaInsets: insets, containerDimensions: { maxHeight: 500 } },
    });

    expect(frame.bridge.getHostContext()).toMatchObject({
      timeZone: 'Europe/Oslo',
      timezone: 'Europe/Oslo',
      safeAreaInsets: insets,
      safeArea: insets,
      containerDimensions: { maxHeight: 500 },
      viewport: { maxHeight: 500 },
    });

    const changes = jest.fn();
    frame.bridge.onContextChange(changes);
    await frame.notify('ui/notifications/host-context-changed', { timeZone: 'Asia/Tokyo' });

    expect(changes).toHaveBeenCalledWith({ timeZone: 'Asia/Tokyo', timezone: 'Asia/Tokyo' });
    expect(frame.bridge.getHostContext()).toMatchObject({ timezone: 'Asia/Tokyo', safeArea: insets });
  });

  /** Opens the bridge and lets the time for the answer to the handshake pass. Later waits are as long as they are. */
  async function openWithoutAnswer(beforeBridge?: (win: FrameWindow) => void) {
    let restoreTimers: () => void = () => undefined;
    frame = createBridgeFrame({
      minify,
      beforeBridge(win) {
        beforeBridge?.(win);
        const { setTimeout: realTimeout } = win;
        restoreTimers = () => (win.setTimeout = realTimeout);
        // The bridge waits 10 s, or 1 s beside window.openai; here both are short
        win.setTimeout = ((run: () => void, ms = 0) => realTimeout.call(win, run, ms >= 1000 ? 5 : ms)) as never;
      },
    });
    while (!frame.bridge.initialized) await new Promise((resolve) => setTimeout(resolve, 5));
    restoreTimers();
    await frame.settle();
  }

  it('takes an answer that comes after the wait, and says then that it is ready', async () => {
    await openWithoutAnswer();
    expect(readyMessages()).toHaveLength(0);

    await frame.answer('ui/initialize', ANSWER);
    await frame.notify('ui/notifications/tool-result', { structuredContent: { temp: 18 } });

    expect(readyMessages()).toHaveLength(1);
    expect(frame.bridge.getTheme()).toBe('dark');
    expect(frame.bridge.getToolOutput()).toEqual({ temp: 18 });
  });

  it('goes from window.openai to the host when the host answers late', async () => {
    const callTool = jest.fn();
    await openWithoutAnswer((win) => Object.assign(win, { openai: { callTool, toolOutput: { temp: 1 } } }));
    // The host says nothing before the handshake, so what comes is not of it
    await frame.notify('ui/notifications/tool-result', { structuredContent: { temp: 99 } });
    expect(frame.bridge.getToolOutput()).toEqual({ temp: 1 });

    await frame.answer('ui/initialize', { hostCapabilities: { serverTools: {} }, hostContext: {} });
    await frame.notify('ui/notifications/tool-result', { structuredContent: { temp: 18 } });
    void frame.bridge.callTool('refresh', {});
    await frame.settle();

    expect(readyMessages()).toHaveLength(1);
    expect(frame.bridge.getToolOutput()).toEqual({ temp: 18 });
    expect(frame.requests('tools/call')).toHaveLength(1);
    expect(callTool).not.toHaveBeenCalled();
  });

  it('takes nothing more from window.openai once the host has answered late', async () => {
    await openWithoutAnswer((win) => Object.assign(win, { openai: { callTool: jest.fn(), toolOutput: { temp: 1 } } }));
    const setGlobals = (changed: Record<string, unknown>) =>
      frame.win.dispatchEvent(new frame.win.CustomEvent('openai:set_globals', { detail: { globals: changed } }));
    setGlobals({ toolOutput: { temp: 2 } });
    expect(frame.bridge.getToolOutput()).toEqual({ temp: 2 });

    await frame.answer('ui/initialize', { hostCapabilities: {}, hostContext: { theme: 'dark' } });
    await frame.notify('ui/notifications/tool-result', { structuredContent: { temp: 18 } });
    setGlobals({ toolOutput: { temp: 3 }, theme: 'light' });

    expect(frame.bridge.getToolOutput()).toEqual({ temp: 18 });
    expect(frame.bridge.getTheme()).toBe('dark');
  });

  it('keeps window.openai when the host refuses late', async () => {
    const callTool = jest.fn().mockResolvedValue({});
    await openWithoutAnswer((win) => Object.assign(win, { openai: { callTool } }));

    await frame.fail('ui/initialize', 'no', -32600);
    await frame.bridge.callTool('refresh', {});

    expect(callTool).toHaveBeenCalledTimes(1);
    expect(readyMessages()).toHaveLength(0);
  });

  it('goes on without a host that answers null', async () => {
    frame = createBridgeFrame({ minify });
    await frame.settle();
    await frame.answer('ui/initialize', null);

    expect(frame.bridge.initialized).toBe(true);
    expect(readyMessages()).toHaveLength(0);
  });
});
