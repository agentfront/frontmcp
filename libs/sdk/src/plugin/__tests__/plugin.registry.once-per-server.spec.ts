/**
 * A plugin declaring `oncePerServer` refuses a second install in the same server.
 *
 * Two lists of one server (the server's and an app's, or two apps') installed two instances that
 * registered the same providers, tools and skills over each other. One list that names any plugin
 * twice fails with DuplicatePluginEntryError instead; a oncePerServer plugin keeps its own error.
 */
import 'reflect-metadata';

import {
  App,
  DynamicPlugin,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Plugin,
  Provider,
  Tool,
  ToolContext,
  type LogRecord,
} from '../../common';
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

/** The errors the servers logged. */
const logged: string[] = [];

@LogTransport({ name: 'capture' })
class CaptureTransport extends LogTransportInterface {
  log({ message }: LogRecord) {
    logged.push(message);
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

function manifestOf(apps: unknown[]) {
  return buildManifest({
    info: { name: 'once-per-server', version: '1.0.0' },
    logging: { level: LogLevel.Off },
    apps,
  } as never);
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
      `${DUPLICATE_MESSAGE} It is installed by app "billing" and by the server.`,
    );
  });

  it('refuses to start a server two of whose apps install it', async () => {
    @App({ name: 'billing', plugins: [CatalogPlugin.init({ source: 'a' })] })
    class BillingApp {}
    @App({ name: 'crm', plugins: [CatalogPlugin.init({ source: 'b' })] })
    class CrmApp {}

    await expect(startServer({ apps: [BillingApp, CrmApp] })).rejects.toThrow(
      `${DUPLICATE_MESSAGE} It is installed by app "billing" and by app "crm".`,
    );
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

  describe('of a lazy app that fails to load', () => {
    /** A server whose lazy billing app and lazy crm app install the plugin, each through `withCatalog`. */
    async function lazyServer(failures: number, withCatalog: () => unknown, addedLater: unknown[] = []) {
      let left = 0;
      let imports = 0;

      @Provider({ name: 'billing-connection' })
      class BillingConnection {
        async init() {
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (left-- > 0) throw new Error('connection refused');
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

      @Tool({ name: 'contact', inputSchema: {} })
      class ContactTool extends ToolContext {
        async execute() {
          return 'found';
        }
      }

      const billingApp = (added: unknown[] = []) => {
        const plugins = [withCatalog(), ...added, BillingClientPlugin] as never;
        @App({ id: 'billing', name: 'Billing', plugins, tools: [ChargeTool] })
        class BillingApp {}
        return BillingApp;
      };
      @App({ id: 'crm', name: 'Crm', plugins: [withCatalog()] as never, tools: [ContactTool] })
      class CrmApp {}

      let isStarted = false;
      const lazy = (id: string, name: string, app: () => unknown) => ({
        id,
        name,
        lazy: async () => {
          imports++;
          return app();
        },
      });
      const billing = lazy('billing', 'Billing', () => billingApp(isStarted ? addedLater : []));
      const crm = lazy('crm', 'Crm', () => CrmApp);
      const [ofBilling, ofCrm] = [await manifestOf([billing]), await manifestOf([crm])];
      const manifest = {
        ...ofBilling,
        apps: [...ofBilling.apps, ...ofCrm.apps],
        tools: [...ofBilling.tools, ...ofCrm.tools],
      };
      const logging = { level: LogLevel.Error, enableConsole: false, transports: [CaptureTransport] };
      const server = await startServer({ apps: [billing, crm], manifest, logging });
      isStarted = true;
      left = failures;
      imports = 0;
      logged.length = 0;
      const call = async (tool: string) => JSON.stringify(await server.callTool(tool, {}));
      return { call, imports: () => imports, dispose: () => server.dispose() };
    }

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
    ])('is installed by the retry, when it is listed %s', async (_how, withCatalog) => {
      const server = await lazyServer(2, withCatalog);

      const calls = [await server.call('charge'), await server.call('charge'), await server.call('charge')];
      await server.dispose();

      expect(calls[0]).toContain('LAZY_APP_LOAD_FAILED');
      expect(calls[1]).toContain('LAZY_APP_LOAD_FAILED');
      expect(calls[2]).toContain('charged');
    });

    it('can be installed by another app, and is then refused to the retry', async () => {
      const server = await lazyServer(1, () => CatalogPlugin.init({ source: 'a' }));

      const failed = await server.call('charge');
      const contact = await server.call('contact');
      const retried = [await server.call('charge'), await server.call('charge'), await server.call('charge')];
      const contactAgain = await server.call('contact');
      await server.dispose();

      expect(failed).toContain('LAZY_APP_LOAD_FAILED');
      expect(failed).not.toContain('restart the server');
      expect(contact).toContain('found');
      for (const refused of retried) {
        expect(refused).toContain('LAZY_APP_LOAD_FAILED');
        expect(refused).toContain('restart the server');
      }
      expect(contactAgain).toContain('found');
      // The app that has the plugin stays, so the other is not imported on each call
      expect(server.imports()).toBe(3);
      expect(logged.at(-1)).toBe(
        'App "billing" could not be loaded (restart the server once it is fixed): ' +
          `${DUPLICATE_MESSAGE} It is installed by app "crm" and by app "billing".`,
      );
    });

    it('lets another app that asked for it meanwhile install it on the next call', async () => {
      const server = await lazyServer(1, () => CatalogPlugin.init({ source: 'a' }));

      const together = await Promise.all([server.call('charge'), server.call('contact')]);
      const contact = await server.call('contact');
      await server.dispose();

      const [ofBilling, ofCrm] = together;
      expect(ofBilling).toContain('"retryable":true');
      expect(ofCrm).toContain('"retryable":false');
      expect(ofCrm).toContain(
        'Another lazy app of this server is still loading, and this one is imported again only if that fails. ' +
          'The server log names it.',
      );
      expect(ofCrm).not.toMatch(/billing/i);
      expect(contact).toContain('found');
      expect(logged).toContainEqual(
        expect.stringContaining('(a call imports it again if app "billing", which has the plugin, fails to load)'),
      );
    });

    it('is refused for good when the app itself installs it twice', async () => {
      @Plugin({ name: 'host', plugins: [CatalogPlugin.init({ source: 'b' })] })
      class HostPlugin {}

      const server = await lazyServer(0, () => CatalogPlugin.init({ source: 'a' }), [HostPlugin]);
      const refused = [await server.call('charge'), await server.call('charge')];
      const contact = await server.call('contact');
      await server.dispose();

      for (const answer of refused) expect(answer).toContain('restart the server');
      expect(logged).toEqual([expect.stringContaining('It is installed twice by app "billing".')]);
      expect(contact).toContain('found');
      expect(server.imports()).toBe(2);
    });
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
});
