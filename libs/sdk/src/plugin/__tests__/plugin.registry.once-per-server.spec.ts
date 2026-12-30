/**
 * A plugin declaring `oncePerServer` refuses a second install in the same server.
 *
 * Two lists of one server (the server's and an app's, or two apps') installed two instances that
 * registered the same providers, tools and skills over each other. One list that names any plugin
 * twice fails with DuplicatePluginEntryError instead; a oncePerServer plugin keeps its own error.
 */
import 'reflect-metadata';

import { App, DynamicPlugin, LogLevel, Plugin, Provider, Tool, ToolContext } from '../../common';
import { DuplicatePluginEntryError, DuplicatePluginError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { buildManifest } from '../../manifest/build-manifest';

const REASON = 'One catalog can hold several sources.';

interface CatalogOptions {
  source: string;
}

@Tool({ name: 'catalog_source', inputSchema: {} })
class CatalogSourceTool extends ToolContext {
  async execute() {
    return 'catalog';
  }
}

@Plugin({ name: 'catalog', tools: [CatalogSourceTool], oncePerServer: REASON })
class CatalogPlugin extends DynamicPlugin<CatalogOptions> {
  constructor(readonly options: CatalogOptions) {
    super();
  }
}

@Plugin({ name: 'counter' })
class CounterPlugin extends DynamicPlugin<CatalogOptions> {
  constructor(readonly options: CatalogOptions) {
    super();
  }
}

function startServer(config: Record<string, unknown>, endpoint?: { app: string }) {
  return FrontMcpInstance.createDirect(
    {
      info: { name: 'once-per-server', version: '1.0.0' },
      logging: { level: LogLevel.Off },
      apps: [],
      ...config,
    } as never,
    endpoint,
  );
}

const DUPLICATE_MESSAGE = `Plugin "catalog" can be installed once per server, and this server installs it twice. ${REASON}`;

describe('PluginRegistry — a plugin installed once per server (oncePerServer)', () => {
  it('refuses to start a server whose plugins list names it twice', async () => {
    const started = startServer({
      plugins: [CatalogPlugin.init({ source: 'a' }), CatalogPlugin.init({ source: 'b' })],
    });

    await expect(started).rejects.toThrow(DuplicatePluginError);
    await expect(started).rejects.toThrow(DUPLICATE_MESSAGE);
  });

  it('refuses two entries of it that share its class but give different inline names', async () => {
    const started = startServer({
      plugins: [
        { ...CatalogPlugin.init({ source: 'a' }), name: 'catalog-a' },
        { ...CatalogPlugin.init({ source: 'b' }), name: 'catalog-b' },
      ],
    });

    await expect(started).rejects.toThrow(DuplicatePluginEntryError);
    await expect(started).rejects.toThrow(
      'Plugin "catalog-b" is listed twice in @FrontMcp({ plugins }) (entries 1 and 2)',
    );
  });

  it('refuses a second entry that adds oncePerServer to a plugin whose first entry has none', async () => {
    const started = startServer({
      plugins: [CounterPlugin.init({ source: 'a' }), { ...CounterPlugin.init({ source: 'b' }), oncePerServer: REASON }],
    });

    await expect(started).rejects.toThrow(DuplicatePluginEntryError);
    await expect(started).rejects.toThrow(
      'Plugin "counter" is listed twice in @FrontMcp({ plugins }) (entries 1 and 2)',
    );
  });

  it('refuses to start a server that installs it and whose app installs it too', async () => {
    @App({ name: 'billing', plugins: [CatalogPlugin.init({ source: 'b' })] })
    class BillingApp {}

    await expect(startServer({ apps: [BillingApp], plugins: [CatalogPlugin.init({ source: 'a' })] })).rejects.toThrow(
      DUPLICATE_MESSAGE,
    );
  });

  it('refuses to start a server two of whose apps install it', async () => {
    @App({ name: 'billing', plugins: [CatalogPlugin.init({ source: 'a' })] })
    class BillingApp {}
    @App({ name: 'crm', plugins: [CatalogPlugin.init({ source: 'b' })] })
    class CrmApp {}

    await expect(startServer({ apps: [BillingApp, CrmApp] })).rejects.toThrow(DUPLICATE_MESSAGE);
  });

  it('starts a server that installs it once, and serves it', async () => {
    const server = await startServer({ plugins: [CatalogPlugin.init({ source: 'a' })] });

    expect((await server.listTools()).tools.map((tool) => tool.name)).toEqual(['catalog_source']);
    await server.dispose();
  });

  it('lets each app of a splitByApp server install its own, as each is a server of its own', async () => {
    @App({ name: 'billing', plugins: [CatalogPlugin.init({ source: 'a' })] })
    class BillingApp {}
    @App({ name: 'crm', plugins: [CatalogPlugin.init({ source: 'b' })] })
    class CrmApp {}

    const server = await startServer({ apps: [BillingApp, CrmApp], splitByApp: true }, { app: 'crm' });

    expect((await server.listTools()).tools.map((tool) => tool.name)).toEqual(['catalog_source']);
    await server.dispose();
  });

  it('lets two servers install the same init() record', async () => {
    const record = CatalogPlugin.init({ source: 'a' });
    const first = await startServer({ plugins: [record] });
    const second = await startServer({ plugins: [record] });

    for (const server of [first, second]) {
      expect((await server.listTools()).tools.map((tool) => tool.name)).toEqual(['catalog_source']);
    }
    await Promise.all([first.dispose(), second.dispose()]);
  });

  it('reports a plugin without oncePerServer listed twice as a duplicate entry, not as a second install', async () => {
    const started = startServer({
      plugins: [CounterPlugin.init({ source: 'a' }), CounterPlugin.init({ source: 'b' })],
    });

    await expect(started).rejects.toThrow(DuplicatePluginEntryError);
    await expect(started).rejects.not.toThrow(DuplicatePluginError);
  });

  it.each<[string, () => unknown]>([
    ['itself', () => CatalogPlugin.init({ source: 'a' })],
    [
      'by another plugin',
      () => {
        @Plugin({ name: 'host', plugins: [CatalogPlugin.init({ source: 'a' })] })
        class HostPlugin {}
        return HostPlugin;
      },
    ],
  ])('is installed again when a lazy app that lists it %s loads on a later call', async (_how, withCatalog) => {
    let failuresLeft = 0;

    @Provider({ name: 'billing-connection' })
    class BillingConnection {
      async init() {
        if (failuresLeft-- > 0) throw new Error('connection refused');
      }
    }

    @Plugin({ name: 'billing-client', providers: [BillingConnection] })
    class BillingClientPlugin {}

    @Tool({ name: 'charge', inputSchema: {} })
    class ChargeTool extends ToolContext {
      async execute() {
        return 'charged';
      }
    }

    const billing = {
      id: 'billing',
      name: 'Billing',
      lazy: async () => {
        const plugins = [withCatalog(), BillingClientPlugin] as never;
        @App({ id: 'billing', name: 'Billing', plugins, tools: [ChargeTool] })
        class BillingApp {}
        return BillingApp;
      },
    };
    const info = { name: 'once-per-server', version: '1.0.0' };
    const manifest = await buildManifest({ info, logging: { level: LogLevel.Off }, apps: [billing] } as never);
    const server = await startServer({ apps: [billing], manifest });
    failuresLeft = 2;
    const charge = async () =>
      JSON.stringify(await server.callTool('charge', {}).catch((error: Error) => error.message));

    const answers = [await charge(), await charge(), await charge()];
    await server.dispose();

    expect(answers[0]).toContain('could not be loaded');
    expect(answers[1]).toContain('could not be loaded');
    expect(answers[2]).toContain('charged');
  });
});
