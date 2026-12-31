import { widgetPageOf } from '../ui-resource.handler';
import { ToolUIRegistry } from '../ui-shared';

const logger = { warn: jest.fn() };
const injected = 'window.__mcpServerName = "billing";';

describe("the server's name in a widget page", () => {
  it('is in the page compiled at startup, in the placeholder, in the page of a call and in the one that shows it', async () => {
    const registry = new ToolUIRegistry(undefined, { serverName: 'billing', logger });
    const uiConfig = { template: '<p>Total</p>' };
    await registry.compileStaticWidgetAsync({ toolName: 'total', template: uiConfig.template, uiConfig });
    const { meta } = await registry.renderAndRegisterAsync({ toolName: 'total', uiConfig });
    await registry.compileCallPageShell('each_call', uiConfig);

    expect(widgetPageOf(registry, 'total')).toContain(injected);
    expect(widgetPageOf(registry, 'each_call')).toContain(injected);
    expect(widgetPageOf(registry, 'not_compiled')).toContain(injected);
    expect(meta['ui/html']).toContain(injected);
  });

  it('is left out when the registry does not know it', () => {
    expect(widgetPageOf(new ToolUIRegistry(undefined, { logger }), 'total')).not.toContain('__mcpServerName =');
  });
});
