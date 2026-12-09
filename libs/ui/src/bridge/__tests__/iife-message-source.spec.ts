/**
 * The ext-apps adapter of `@frontmcp/ui`'s bridge IIFE hears only its parent window, the host, as the
 * `@frontmcp/uipack` bridge does: a message from a frame inside the view, an opener or a popup is dropped, and
 * does not make its origin the trusted one.
 */
import * as vm from 'node:vm';

import { generateBridgeIIFE } from '../runtime/iife-generator';

interface FakeWindow {
  [key: string]: unknown;
  parent: { postMessage: jest.Mock };
  FrontMcpBridge?: {
    _context: { toolInput: Record<string, unknown>; hostContext: Record<string, unknown> };
    _adapter: { id: string; trustedOrigin: string | null };
  };
}

function loadBridge(options: Parameters<typeof generateBridgeIIFE>[0] = { adapters: ['ext-apps'] }) {
  const listeners: Array<(event: unknown) => void> = [];
  const parent = { postMessage: jest.fn() };
  const win: FakeWindow = {
    parent,
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (type === 'message') listeners.push(listener);
    },
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
    matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
    innerWidth: 800,
    innerHeight: 600,
  };
  const sandbox = {
    window: win,
    document: {
      readyState: 'complete',
      addEventListener: () => undefined,
      getElementById: () => null,
      querySelector: () => null,
      documentElement: { style: {}, lang: 'en' },
      head: { appendChild: () => undefined },
      createElement: () => ({ style: {}, setAttribute: () => undefined }),
    },
    navigator: { userAgent: 'jest', language: 'en' },
    localStorage: { getItem: () => null, setItem: () => undefined },
    CustomEvent: class {
      constructor(
        readonly type: string,
        readonly init?: unknown,
      ) {}
    },
    console: { log: () => undefined, warn: () => undefined, error: () => undefined },
    setTimeout: () => 0,
    clearTimeout: () => undefined,
    Promise,
    JSON,
    Object,
    Array,
  };
  win['window'] = win;
  vm.runInNewContext(generateBridgeIIFE(options), sandbox);
  const deliver = (source: unknown, origin: string, data: unknown) => {
    for (const listener of listeners) listener({ source, origin, data });
  };
  return { win, parent, deliver };
}

const toolInput = (args: Record<string, unknown>) => ({
  jsonrpc: '2.0',
  method: 'ui/notifications/tool-input',
  params: { arguments: args },
});

describe('@frontmcp/ui bridge IIFE: messages the ext-apps adapter hears', () => {
  it('takes tool input from its parent window', () => {
    const { win, parent, deliver } = loadBridge();

    deliver(parent, 'https://host.example', toolInput({ city: 'Paris' }));

    expect(win.FrontMcpBridge?._adapter.id).toBe('ext-apps');
    expect(win.FrontMcpBridge?._context.toolInput).toEqual({ city: 'Paris' });
    expect(win.FrontMcpBridge?._adapter.trustedOrigin).toBe('https://host.example');
  });

  it('drops a message from a frame inside the view and trusts no origin for it', () => {
    const { win, parent, deliver } = loadBridge();
    const childFrame = { postMessage: jest.fn() };

    deliver(childFrame, 'https://other.example', toolInput({ city: 'Nowhere' }));
    deliver(parent, 'https://host.example', toolInput({ city: 'Paris' }));

    expect(win.FrontMcpBridge?._context.toolInput).toEqual({ city: 'Paris' });
    expect(win.FrontMcpBridge?._adapter.trustedOrigin).toBe('https://host.example');
  });

  it('drops a message that comes from no window, or from the view itself', () => {
    const { win, deliver } = loadBridge();

    deliver(null, 'https://other.example', toolInput({ city: 'Nowhere' }));
    deliver(win, 'https://other.example', toolInput({ city: 'Nowhere' }));

    expect(win.FrontMcpBridge?._context.toolInput).toEqual({});
    expect(win.FrontMcpBridge?._adapter.trustedOrigin).toBeNull();
  });

  it('drops a message from another window even when its origin is a trusted one', () => {
    const { win, deliver } = loadBridge({ adapters: ['ext-apps'], trustedOrigins: ['https://host.example'] });

    deliver({ postMessage: jest.fn() }, 'https://host.example', toolInput({ city: 'Nowhere' }));

    expect(win.FrontMcpBridge?._context.toolInput).toEqual({});
  });
});
