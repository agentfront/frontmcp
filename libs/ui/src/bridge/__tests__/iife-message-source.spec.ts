/**
 * @jest-environment jsdom
 */
/**
 * The ext-apps adapter in `@frontmcp/ui`'s own bridge IIFE listens to its parent frame only, as the
 * `@frontmcp/uipack` bridge does. A message from another window (a sibling frame, a frame inside the
 * widget) neither becomes the origin the widget trusts (this bridge trusts the first origin it hears from
 * when no trusted origins are configured) nor changes what it shows, so the host's own tool result
 * still arrives.
 */
import { generateBridgeIIFE } from '../runtime/iife-generator';

const HOST_ORIGIN = 'https://host.example';

interface Message {
  jsonrpc: '2.0';
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
}

interface FrameWindow extends Window {
  eval(code: string): unknown;
  MessageEvent: typeof MessageEvent;
  FrontMcpBridge?: { getToolOutput(): unknown };
}

const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('@frontmcp/ui bridge IIFE: messages from a window other than the host frame', () => {
  let iframe: HTMLIFrameElement;
  let sibling: HTMLIFrameElement;
  let win: FrameWindow;
  let posted: Message[];
  let postSpy: jest.SpyInstance;

  beforeEach(() => {
    iframe = document.createElement('iframe');
    sibling = document.createElement('iframe');
    document.body.append(iframe, sibling);
    win = iframe.contentWindow as unknown as FrameWindow;
    posted = [];
    // The widget posts to window.parent, which is this test's window: it plays the host
    postSpy = jest.spyOn(window, 'postMessage').mockImplementation((message: unknown) => {
      posted.push(message as Message);
    });
    (win as unknown as Record<string, unknown>)['__mcpAppsEnabled'] = true;
    win.eval(generateBridgeIIFE({ adapters: ['ext-apps'] }));
  });

  afterEach(() => {
    postSpy.mockRestore();
    iframe.remove();
    sibling.remove();
  });

  function post(data: Message, origin: string, source: Window | null): void {
    win.dispatchEvent(new win.MessageEvent('message', { data, origin, source }));
  }

  it('ignores a sibling frame, so the tool result of the host still arrives', async () => {
    await settle();
    post(
      { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { injected: true } } },
      'https://other.example',
      sibling.contentWindow,
    );
    await settle();

    post(
      { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { temp: 18 } } },
      HOST_ORIGIN,
      window,
    );
    await settle();

    expect(win.FrontMcpBridge?.getToolOutput()).toEqual({ temp: 18 });
  });

  it('ignores a message with no source window', async () => {
    await settle();
    post(
      { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { injected: true } } },
      HOST_ORIGIN,
      null,
    );
    await settle();

    expect(win.FrontMcpBridge?.getToolOutput()).not.toEqual({ injected: true });
  });

  it('takes the tool result its parent frame sends', async () => {
    await settle();
    post(
      { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { temp: 21 } } },
      HOST_ORIGIN,
      window,
    );
    await settle();

    expect(win.FrontMcpBridge?.getToolOutput()).toEqual({ temp: 21 });
  });
});
