/**
 * E2E: the bridge script that `@frontmcp/ui` hands out (`generateBridgeIIFE`, from the package root and
 * from `@frontmcp/ui/bridge`) listens to the widget's parent frame only. A message from another window
 * (a sibling frame, a frame inside the widget) does not change what the widget shows, and the host's
 * own tool result still arrives after it.
 *
 * The widget runs in a frame of a jsdom page (jsdom comes with jest-environment-jsdom), which plays the host.
 */
import { JSDOM } from 'jsdom';

import { generateBridgeIIFE as fromRoot } from '@frontmcp/ui';
import { generateBridgeIIFE as fromBridge } from '@frontmcp/ui/bridge';

const HOST_ORIGIN = 'https://host.example';

interface FrameWindow extends Window {
  eval(code: string): unknown;
  MessageEvent: typeof MessageEvent;
  FrontMcpBridge?: { getToolOutput(): unknown };
}

const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const toolResult = (structuredContent: Record<string, unknown>) => ({
  jsonrpc: '2.0',
  method: 'ui/notifications/tool-result',
  params: { structuredContent },
});

describe.each([
  ['@frontmcp/ui', fromRoot],
  ['@frontmcp/ui/bridge', fromBridge],
])('bridge script of %s: messages from a window other than the host frame', (_entry, generateBridgeIIFE) => {
  let host: JSDOM;
  let hostWindow: Window;
  let sibling: HTMLIFrameElement;
  let win: FrameWindow;

  beforeEach(() => {
    host = new JSDOM('<!DOCTYPE html><body></body>', { runScripts: 'outside-only', url: HOST_ORIGIN });
    hostWindow = host.window as unknown as Window;
    const iframe = hostWindow.document.createElement('iframe');
    sibling = hostWindow.document.createElement('iframe');
    hostWindow.document.body.append(iframe, sibling);
    win = iframe.contentWindow as unknown as FrameWindow;
    // The widget posts to its parent, the host page: nothing listens there
    hostWindow.postMessage = () => undefined;
    (win as unknown as Record<string, unknown>)['__mcpAppsEnabled'] = true;
    win.eval(generateBridgeIIFE({ adapters: ['ext-apps'] }));
  });

  afterEach(() => {
    host.window.close();
  });

  function post(data: Record<string, unknown>, origin: string, source: Window | null): void {
    win.dispatchEvent(new win.MessageEvent('message', { data, origin, source }));
  }

  it('ignores a tool result from a sibling frame, and takes the one its parent sends next', async () => {
    await settle();

    post(toolResult({ injected: true }), 'https://other.example', sibling.contentWindow);
    await settle();
    const afterSibling = win.FrontMcpBridge?.getToolOutput();
    post(toolResult({ temp: 18 }), HOST_ORIGIN, hostWindow);
    await settle();

    expect(afterSibling).not.toEqual({ injected: true });
    expect(win.FrontMcpBridge?.getToolOutput()).toEqual({ temp: 18 });
  });

  it('takes the tool result its parent frame sends', async () => {
    await settle();

    post(toolResult({ temp: 21 }), HOST_ORIGIN, hostWindow);
    await settle();

    expect(win.FrontMcpBridge?.getToolOutput()).toEqual({ temp: 21 });
  });
});
