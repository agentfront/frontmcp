/**
 * @jest-environment jsdom
 */
/**
 * A widget's `tools/call` through an MCP Apps host carries `_meta['frontmcp/widgetCall']`, so a
 * FrontMCP server answers it with the tool's data and not a new page for a widget already on screen.
 */
import { generateBridgeIIFE, WIDGET_CALL_META_KEY } from '../iife-generator';
import { createBridgeFrame, HOST_ORIGIN, type BridgeFrame, type FrameWindow } from './bridge-frame';

describe('bridge tool calls through an MCP Apps host', () => {
  let frame: BridgeFrame | undefined;

  afterEach(() => {
    frame?.destroy();
    frame = undefined;
  });

  it('marks the tools/call as the widget own', async () => {
    frame = createBridgeFrame({ bodyHtml: '<div id="root"></div>' });
    await frame.settle();
    await frame.answer('ui/initialize', { hostCapabilities: { serverTools: {} }, hostContext: {} });

    void frame.bridge.callTool('close_ticket', { id: 'T-1' });
    await frame.settle();

    expect(frame.requests('tools/call').map((request) => request.params)).toEqual([
      { name: 'close_ticket', arguments: { id: 'T-1' }, _meta: { [WIDGET_CALL_META_KEY]: true } },
    ]);
  });

  it('go to the origin of the host, the second of two trusted ones', async () => {
    frame = createBridgeFrame({ trustedOrigins: ['https://first.example', HOST_ORIGIN] });
    await frame.settle();
    await frame.answer('ui/initialize', { hostCapabilities: { serverTools: {} }, hostContext: {} });

    void frame.bridge.callTool('close_ticket', { id: 'T-1' });

    expect(jest.mocked(window.postMessage).mock.lastCall?.[1]).toBe(HOST_ORIGIN);
  });
});

describe('bridge tool calls through window.openai', () => {
  let frame: BridgeFrame;
  let callTool: jest.Mock;

  beforeEach(async () => {
    callTool = jest.fn(() => Promise.resolve({ from: 'window.openai' }));
    frame = createBridgeFrame({
      bodyHtml: '<div id="root"></div><button data-tool-call="hold">Hold</button>',
      beforeBridge: (win: FrameWindow) => {
        (win as unknown as { openai: unknown }).openai = { callTool };
      },
    });
    await frame.settle();
  });

  afterEach(() => frame.destroy());

  async function click(): Promise<void> {
    frame.doc.querySelector('button')?.click();
    await frame.settle();
  }

  it('are made when the host does not know MCP Apps', async () => {
    await frame.fail('ui/initialize');

    await click();

    expect(callTool.mock.calls).toEqual([['hold', {}]]);
  });

  it('are made when the handshake offers none', async () => {
    await frame.answer('ui/initialize', { hostCapabilities: {}, hostContext: {} });

    await click();
    await frame.bridge.callTool('hold', {});

    expect(callTool.mock.calls).toEqual([
      ['hold', {}],
      ['hold', {}],
    ]);
    expect(frame.bridge.hasCapability('canCallTools')).toBe(true);
  });

  it('are made while the host has not answered', async () => {
    await expect(frame.bridge.callTool('hold', {})).resolves.toEqual({ from: 'window.openai' });
  });

  it('are left to the host that offers them, also in the page of a call before it is ready', async () => {
    await frame.answer('ui/initialize', { hostCapabilities: { serverTools: {} }, hostContext: {} });
    frame.win.eval(generateBridgeIIFE());

    void frame.bridge.callTool('hold', {});

    expect(frame.requests('tools/call')).toHaveLength(1);
    expect(callTool).not.toHaveBeenCalled();
  });

  describe.each([
    ['refuses the handshake', (host: BridgeFrame) => host.fail('ui/initialize', 'Not allowed', -32000)],
    ['gives an invalid answer', (host: BridgeFrame) => host.answer('ui/initialize', null)],
    ['gives capabilities that are none', (host: BridgeFrame) => host.answer('ui/initialize', { hostCapabilities: 1 })],
    ['gives null as capabilities', (host: BridgeFrame) => host.answer('ui/initialize', { hostCapabilities: null })],
    ['gives a list as context', (host: BridgeFrame) => host.answer('ui/initialize', { hostContext: [] })],
  ])('when the host %s', (_label, answer) => {
    beforeEach(() => answer(frame));

    it('are not made', async () => {
      const errors: unknown[] = [];
      frame.doc.addEventListener('tool:error', (event) => errors.push((event as CustomEvent).detail.name));
      const logged = jest.spyOn((frame.win as unknown as { console: Console }).console, 'error').mockReturnValue();

      await expect(frame.bridge.callTool('hold', {})).rejects.toThrow('not supported on this platform (ext-apps)');
      await click();

      expect(frame.bridge.initialized).toBe(true);
      expect(errors).toEqual(['hold']);
      expect(frame.bridge.hasCapability('canCallTools')).toBe(false);
      expect(callTool).not.toHaveBeenCalled();
      logged.mockRestore();
    });

    it('are not made by the page of a call either, before its own handshake', async () => {
      frame.win.eval(generateBridgeIIFE());

      await expect(frame.bridge.callTool('hold', {})).rejects.toThrow('not supported');
      expect(callTool).not.toHaveBeenCalled();
    });
  });
});
