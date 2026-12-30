import { GenericAdapter } from '../generic.adapter';

const globals = globalThis as { window?: unknown };

function pageWith(properties: Record<string, unknown>): void {
  globals.window = { addEventListener: () => undefined, removeEventListener: () => undefined, ...properties };
}

describe('the widget state an adapter saves', () => {
  const saved = new Map<string, string>();

  beforeEach(() => {
    saved.clear();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get: () => ({
        getItem: (key: string) => saved.get(key) ?? null,
        setItem: (key: string, value: string) => saved.set(key, value),
      }),
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'localStorage');
    delete globals.window;
  });

  it('is kept by server and tool', async () => {
    pageWith({ __mcpServerName: 'billing', __mcpToolName: 'search' });
    const adapter = new GenericAdapter();
    await adapter.initialize();
    adapter.setWidgetState({ page: 2 });

    expect([...saved]).toEqual([['frontmcp:widget@billing:search', '{"page":2}']]);
  });

  it('is not saved in a sandboxed page, where reading localStorage throws, and the adapter starts', async () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get: () => {
        throw new Error('The document is sandboxed');
      },
    });
    pageWith({ __mcpToolName: 'search' });
    const adapter = new GenericAdapter();

    await expect(adapter.initialize()).resolves.toBeUndefined();
    expect(() => adapter.setWidgetState({ page: 2 })).not.toThrow();
  });
});
