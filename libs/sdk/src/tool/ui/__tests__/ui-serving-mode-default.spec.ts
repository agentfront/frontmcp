/**
 * Server- and app-level `ui.servingMode` defaults (#720).
 *
 * MCP Apps hosts, ChatGPT among them, load a widget from its `ui://` resource. With the default `'auto'` that
 * resource is the widget, and a `tools/call` result carries a page only for a template that needs the call's data. A
 * server (`@FrontMcp({ ui })`) or an app (`@App({ ui })`) can set another default, and a tool's own
 * `ui.servingMode` wins.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type JsonRpcMessage,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  App,
  frontMcpMetadataSchema,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type LogRecord,
  type WidgetServingMode,
} from '../../../common';
import {
  HYBRID_REMOVED_URL,
  normalizeWidgetServingMode,
  resolveWidgetServingMode,
  WIDGET_SERVING_MODES,
} from '../../../common/metadata/ui-serving-mode';
import { toolServingMode, type ServingModeScope } from '../serving-mode-default';
import { describeServingModeDefault } from '../ui-option-warnings';

/** The 1.x `'hybrid'` mode, removed from the type in 2.0 (BC2-043), as a JavaScript config still says it. */
const HYBRID = 'hybrid' as unknown as WidgetServingMode;

/** An MCP Apps host: declares the `io.modelcontextprotocol/ui` extension. */
const MCP_APPS_HOST = { capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } } };

@Tool({
  name: 'weather',
  inputSchema: { city: z.string() },
  ui: { template: '<div id="weather-widget">forecast</div>' },
})
class WeatherTool extends ToolContext {
  async execute(input: { city: string }) {
    return { city: input.city, temperature: 21 };
  }
}

@Tool({
  name: 'map',
  inputSchema: {},
  ui: { template: '<div id="map-widget">map</div>', servingMode: 'inline' },
})
class InlineMapTool extends ToolContext {
  async execute() {
    return { zoom: 3 };
  }
}

@App({ id: 'travel', name: 'travel', tools: [WeatherTool, InlineMapTool] })
class TravelApp {}

@Tool({ name: 'chart', inputSchema: {}, ui: { template: '<div id="chart-widget">chart</div>' } })
class ChartTool extends ToolContext {
  async execute() {
    return { points: [1, 2, 3] };
  }
}

@App({ id: 'reports', name: 'reports', tools: [ChartTool], ui: { servingMode: 'inline' } })
class InlineReportsApp {}

function meta(message: JsonRpcMessage): Record<string, unknown> {
  expect(message.error).toBeUndefined();
  return (message.result?.['_meta'] ?? {}) as Record<string, unknown>;
}

async function call(server: TestFetchServer, name: string, args: Record<string, unknown> = {}) {
  const { message } = await rpc20260728(server.handler, 'tools/call', { name, arguments: args }, MCP_APPS_HOST);
  return message;
}

async function widgetPage(server: TestFetchServer, name: string): Promise<string | undefined> {
  const { message } = await rpc20260728(
    server.handler,
    'resources/read',
    { uri: `ui://widget/${name}.html` },
    MCP_APPS_HOST,
  );
  return (message.result?.['contents'] as Array<{ text?: string }> | undefined)?.[0]?.text;
}

async function serve(config: Omit<FrontMcpConfigInput, 'info'>): Promise<TestFetchServer> {
  return createTestFetchServer({ info: { name: 'serving-mode-default', version: '1.0.0' }, ...config });
}

describe('server-level ui.servingMode (#720)', () => {
  it("serves 'auto' as the widget in its ui:// resource, and sends no page with a call", async () => {
    const server = await serve({ apps: [TravelApp] });

    expect(meta(await call(server, 'weather', { city: 'Lisbon' }))['ui/html']).toBeUndefined();
    expect(await widgetPage(server, 'weather')).toContain('weather-widget');
  });

  describe("with @FrontMcp({ ui: { servingMode: 'static' } })", () => {
    let server: TestFetchServer;

    beforeAll(async () => {
      server = await serve({ apps: [TravelApp, InlineReportsApp], ui: { servingMode: 'static' } });
    });

    it("drops _meta['ui/html'] from the tools/call result of a tool that sets no servingMode", async () => {
      const message = await call(server, 'weather', { city: 'Lisbon' });

      expect(meta(message)['ui/html']).toBeUndefined();
      expect(message.result?.['structuredContent']).toEqual({ city: 'Lisbon', temperature: 21 });
    });

    it("still renders the page for a tool whose own ui.servingMode is 'inline'", async () => {
      expect(meta(await call(server, 'map'))['ui/html']).toEqual(expect.stringContaining('map-widget'));
    });

    it("lets an @App({ ui: { servingMode: 'inline' } }) default override the server's for its tools", async () => {
      expect(meta(await call(server, 'chart'))['ui/html']).toEqual(expect.stringContaining('chart-widget'));
    });

    it('serves the static widget from its ui:// resource, as a tool-level static mode does', async () => {
      expect(await widgetPage(server, 'weather')).toContain('weather-widget');
    });
  });

  it("lets an @App({ ui: { servingMode: 'static' } }) default apply without a server default", async () => {
    @App({ id: 'static-travel', name: 'static-travel', tools: [WeatherTool], ui: { servingMode: 'static' } })
    class StaticTravelApp {}
    const server = await serve({ apps: [StaticTravelApp] });

    expect(meta(await call(server, 'weather', { city: 'Porto' }))['ui/html']).toBeUndefined();
  });

  it('accepts the values a tool takes, and refuses others at startup', () => {
    const config = (servingMode: unknown) => ({
      info: { name: 'x', version: '1.0.0' },
      apps: [TravelApp],
      ui: { servingMode },
    });
    for (const mode of WIDGET_SERVING_MODES) {
      expect(frontMcpMetadataSchema.safeParse(config(mode)).success).toBe(true);
    }
    expect(frontMcpMetadataSchema.safeParse(config('cached')).success).toBe(false);
  });

  it("still accepts the removed 'hybrid' (BC2-043), kept as written so startup can warn about it", () => {
    expect(WIDGET_SERVING_MODES).not.toContain('hybrid');
    const parsed = frontMcpMetadataSchema.parse({
      info: { name: 'x', version: '1.0.0' },
      apps: [TravelApp],
      ui: { servingMode: 'hybrid' },
    });
    expect(parsed.ui?.servingMode).toBe('hybrid');
  });
});

describe("a removed 'hybrid' (BC2-043) is served as 'static'", () => {
  @Tool({
    name: 'queue',
    inputSchema: {},
    ui: { template: '<div id="queue-widget">queue</div>', servingMode: HYBRID },
  })
  class HybridQueueTool extends ToolContext {
    async execute() {
      return { waiting: 4 };
    }
  }

  @App({ id: 'queues', name: 'queues', tools: [HybridQueueTool] })
  class QueuesApp {}

  @App({ id: 'inherits', name: 'inherits', tools: [ChartTool], ui: { servingMode: HYBRID } })
  class InheritsHybridApp {}

  let server: TestFetchServer;

  beforeAll(async () => {
    server = await serve({ apps: [QueuesApp, InheritsHybridApp] });
  });

  it.each(['queue', 'chart'])(
    "answers %s with its data and no page or ui/component, as 'static' does",
    async (name) => {
      const message = await call(server, name);
      const resultMeta = meta(message);

      expect(resultMeta['ui/html']).toBeUndefined();
      expect(resultMeta['ui/component']).toBeUndefined();
      expect(resultMeta['ui/type']).toBeUndefined();
      expect(resultMeta['ui/mimeType']).toBeUndefined();
      expect(message.result?.['structuredContent']).toBeDefined();
    },
  );

  it('serves the widget page compiled at startup from its ui:// resource', async () => {
    const { message } = await rpc20260728(
      server.handler,
      'resources/read',
      { uri: 'ui://widget/queue.html' },
      MCP_APPS_HOST,
    );
    const contents = message.result?.['contents'] as Array<{ text?: string }> | undefined;

    expect(message.error).toBeUndefined();
    expect(contents?.[0]?.text).toContain('queue-widget');
  });
});

const warnings: string[] = [];

@LogTransport({ name: 'ServingModeCapture', description: 'Captures warnings' })
class CaptureLogTransport extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

describe('startup notices for a default that does not do what it says', () => {
  it('warns once for the server default and once for an app default, not once per tool', async () => {
    @App({ id: 'hybrid-reports', name: 'hybrid-reports', tools: [ChartTool], ui: { servingMode: HYBRID } })
    class HybridReportsApp {}
    warnings.length = 0;
    await serve({
      apps: [TravelApp, HybridReportsApp],
      ui: { servingMode: HYBRID },
      logging: { level: LogLevel.Warn, enableConsole: false, transports: [CaptureLogTransport] },
    });

    const notices = warnings.filter((line) => line.includes('ui.servingMode'));
    expect(notices).toEqual([
      expect.stringMatching(/^`@FrontMcp\(\{ ui \}\)`: `ui.servingMode: 'hybrid'`/),
      expect.stringMatching(/^App "hybrid-reports" `@App\(\{ ui \}\)`: `ui.servingMode: 'hybrid'`/),
    ]);
  });
});

describe('toolServingMode', () => {
  type FakeTool = Parameters<typeof toolServingMode>[0];

  function tool(
    servingMode: string | undefined,
    owner: Pick<FakeTool['owner'], 'kind' | 'id'>,
    bundlingMode?: string,
  ): FakeTool {
    const ui = { ...(servingMode ? { servingMode } : {}), ...(bundlingMode ? { bundlingMode } : {}) };
    return { metadata: { name: 't', ui }, owner } as FakeTool;
  }

  function scope(serverMode?: string, apps: Array<{ id: string; ui?: object }> = []): ServingModeScope<FakeTool> {
    return {
      metadata: { ui: serverMode ? { servingMode: serverMode } : undefined },
      apps: { getApps: () => apps.map(({ id, ui }) => ({ id, metadata: { ui } })) },
      tools: { lineageOf: () => undefined },
    } as unknown as ServingModeScope<FakeTool>;
  }

  it("reads a server-level tool's (no app) mode from the server default", () => {
    expect(toolServingMode(tool(undefined, { kind: 'scope', id: 'gw' }), scope('static'))).toBe('static');
  });

  it('falls back to the server when the owning app is not found or sets nothing', () => {
    const owner = { kind: 'app', id: 'gone' } as const;
    expect(toolServingMode(tool(undefined, owner), scope('direct-url'))).toBe('direct-url');
    expect(toolServingMode(tool(undefined, owner), scope(undefined, [{ id: 'gone' }]))).toBe('static');
  });

  it("prefers the tool's own mode", () => {
    expect(toolServingMode(tool('inline', { kind: 'app', id: 'a' }), scope('static'))).toBe('inline');
  });

  it("reads a removed 'hybrid' (BC2-043) as 'static', on the tool, its app or the server", () => {
    const owner = { kind: 'app', id: 'a' } as const;
    expect(toolServingMode(tool('hybrid', owner), scope('inline'))).toBe('static');
    expect(toolServingMode(tool(undefined, owner), scope('inline', [{ id: 'a', ui: { servingMode: 'hybrid' } }]))).toBe(
      'static',
    );
    expect(toolServingMode(tool(undefined, owner), scope('hybrid'))).toBe('static');
    expect(toolServingMode(tool(undefined, owner, 'static'), scope('hybrid'))).toBe('static');
  });

  it.each([
    ['a React file', { template: { file: './seats.widget.tsx' } }, 'static'],
    ['an HTML string', { template: '<p>seats</p>' }, 'static'],
    ['a Markdown string', { template: '# Seats', uiType: 'markdown' }, 'static'],
    ['a function', { template: () => '<p>seats</p>' }, 'inline'],
    ['a hydrated React file', { template: { file: './seats.widget.tsx' }, hydrate: true }, 'inline'],
    ['a component rendered on the server', { template: class Seats {}, uiType: 'react' }, 'inline'],
    ['an MDX string', { template: '# {output.free}', uiType: 'mdx' }, 'inline'],
    ['an MDX string with components', { template: '<Seats />', mdxComponents: {} }, 'inline'],
  ])("serves %s in the mode of its template under 'auto'", (_name, ui, mode) => {
    const owner = { kind: 'app', id: 'a' } as const;
    for (const servingMode of [undefined, 'auto']) {
      const entry = { owner, metadata: { ui: { ...ui, servingMode } } } as unknown as FakeTool;
      expect(toolServingMode(entry, scope())).toBe(mode);
    }
  });

  describe('with ui.bundlingMode', () => {
    const owner = { kind: 'app', id: 'a' } as const;

    it("serves 'dynamic' inline, where the mode is 'auto' or inherited", () => {
      expect(toolServingMode(tool(undefined, owner, 'dynamic'), scope())).toBe('inline');
      expect(toolServingMode(tool('auto', owner, 'dynamic'), scope())).toBe('inline');
      expect(toolServingMode(tool(undefined, owner, 'dynamic'), scope('static'))).toBe('inline');
    });

    it("serves 'static' static, or keeps an inherited mode that builds the page once", () => {
      expect(toolServingMode(tool(undefined, owner, 'static'), scope())).toBe('static');
      expect(toolServingMode(tool('auto', owner, 'static'), scope())).toBe('static');
      expect(toolServingMode(tool(undefined, owner, 'static'), scope('inline'))).toBe('static');
      for (const inherited of ['direct-url', 'custom-url']) {
        expect(toolServingMode(tool(undefined, owner, 'static'), scope(inherited))).toBe(inherited);
      }
    });

    it("leaves the tool's own explicit mode as it is", () => {
      expect(toolServingMode(tool('static', owner, 'static'), scope())).toBe('static');
      expect(toolServingMode(tool('inline', owner, 'dynamic'), scope())).toBe('inline');
    });
  });
});

describe('resolveWidgetServingMode', () => {
  it('takes the tool, then the app, then the server, then auto', () => {
    expect(resolveWidgetServingMode('inline', 'static', 'direct-url')).toBe('inline');
    expect(resolveWidgetServingMode(undefined, 'static', 'direct-url')).toBe('static');
    expect(resolveWidgetServingMode(undefined, undefined, 'direct-url')).toBe('direct-url');
    expect(resolveWidgetServingMode(undefined)).toBe('auto');
  });

  it("serves a removed 'hybrid' (BC2-043) as 'static' at every level", () => {
    expect(resolveWidgetServingMode(HYBRID, 'inline', 'inline')).toBe('static');
    expect(resolveWidgetServingMode(undefined, HYBRID, 'inline')).toBe('static');
    expect(resolveWidgetServingMode(undefined, undefined, HYBRID)).toBe('static');
    expect(normalizeWidgetServingMode('hybrid')).toBe('static');
    expect(normalizeWidgetServingMode('inline')).toBe('inline');
    expect(normalizeWidgetServingMode(undefined)).toBeUndefined();
  });
});

describe('describeServingModeDefault', () => {
  it("says a 'hybrid' default was removed and is served as 'static', naming BC2-043", () => {
    const [message] = describeServingModeDefault('App "a" `@App({ ui })`', 'hybrid');
    expect(message).toMatch(/^App "a" `@App\(\{ ui \}\)`: `ui.servingMode: 'hybrid'` was removed in FrontMCP 2.0/);
    expect(message).toContain("served as 'static'");
    expect(message).toContain(`BC2-043: ${HYBRID_REMOVED_URL}`);
  });

  it('has nothing to say about the modes that do what they say, or no default', () => {
    expect(describeServingModeDefault('x', 'static')).toEqual([]);
    expect(describeServingModeDefault('x', 'direct-url')).toEqual([]);
    expect(describeServingModeDefault('x', 'custom-url')).toEqual([]);
    expect(describeServingModeDefault('x', undefined)).toEqual([]);
  });
});
