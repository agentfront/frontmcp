import { GenericAdapter } from '../generic.adapter';

const globals = globalThis as { window?: unknown };

describe('the host context a page brings along', () => {
  afterEach(() => {
    delete globals.window;
  });

  it.each([
    ['the MCP Apps names', { safeAreaInsets: { top: 9 }, containerDimensions: { width: 320 }, timeZone: 'Asia/Tokyo' }],
    ['the earlier names', { safeArea: { top: 9 }, viewport: { width: 320 }, timezone: 'Asia/Tokyo' }],
  ])('is read under both names when it has %s', async (_names, hostContext) => {
    globals.window = {
      innerWidth: 1,
      innerHeight: 1,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      __mcpHostContext: hostContext,
    };
    const adapter = new GenericAdapter();
    await adapter.initialize();

    expect(adapter.getHostContext()).toMatchObject({
      safeAreaInsets: { top: 9 },
      safeArea: { top: 9 },
      containerDimensions: { width: 320 },
      viewport: { width: 320 },
      timeZone: 'Asia/Tokyo',
      timezone: 'Asia/Tokyo',
    });
  });
});
