import type { ToolEntry } from '../../common';
import { assertPluginToolSources } from '../plugin-tool-names.check';

class StatusTool {}

function pluginTool(pluginRef: object, pluginId: string, provide: unknown, metadata: Record<string, unknown> = {}) {
  return {
    owner: { kind: 'plugin', id: pluginId, ref: pluginRef },
    record: { provide },
    metadata: { name: 'status', ...metadata },
  } as unknown as ToolEntry;
}

describe('assertPluginToolSources', () => {
  const darwinOnly = { availableWhen: { platform: ['darwin'] } };
  const linuxOnly = { availableWhen: { platform: ['linux'] } };

  it('accepts two plugins whose tools of one name never run on the same platform', () => {
    const tools = [
      pluginTool(class A {}, 'mac-status', StatusTool, darwinOnly),
      pluginTool(class B {}, 'linux-status', StatusTool, linuxOnly),
    ];

    expect(() => assertPluginToolSources(tools)).not.toThrow();
  });

  it('refuses two different plugins that share a name and a tool class name', () => {
    class OtherStatusTool {}
    Object.defineProperty(OtherStatusTool, 'name', { value: 'StatusTool' });

    expect(() =>
      assertPluginToolSources([
        pluginTool(class A {}, 'status', StatusTool),
        pluginTool(class B {}, 'status', OtherStatusTool),
      ]),
    ).toThrow(/tool "status" comes from plugin "status" \(StatusTool\) and plugin "status" \(StatusTool\)/);
  });

  it('accepts one plugin installed twice, even when each installation builds its own tool class', () => {
    class SharedPlugin {}

    expect(() =>
      assertPluginToolSources([
        pluginTool(SharedPlugin, 'shared', class {}),
        pluginTool(SharedPlugin, 'shared', class {}),
      ]),
    ).not.toThrow();
  });
});
