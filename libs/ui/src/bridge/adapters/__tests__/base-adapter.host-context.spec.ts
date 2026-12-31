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

  it.each([
    ['the MCP Apps names', { timeZone: 'Asia/Tokyo', safeAreaInsets: { top: 9 } }],
    ['the earlier names', { timezone: 'Asia/Tokyo', safeArea: { top: 9 } }],
  ])('keeps both names in step when a change comes under %s', (_names, change) => {
    class ChangingAdapter extends GenericAdapter {
      change = (changes: object) => this._notifyContextChange(changes);
    }
    globals.window = { innerWidth: 1, innerHeight: 1 };
    const adapter = new ChangingAdapter();
    const heard: unknown[] = [];
    adapter.onContextChange((changes) => heard.push(changes));

    adapter.change({ timeZone: 'Europe/Berlin', safeAreaInsets: { top: 1 } });
    adapter.change(change);

    const both = { timeZone: 'Asia/Tokyo', timezone: 'Asia/Tokyo', safeAreaInsets: { top: 9 }, safeArea: { top: 9 } };
    expect(adapter.getHostContext()).toMatchObject(both);
    expect(heard.at(-1)).toEqual(both);
  });
});
