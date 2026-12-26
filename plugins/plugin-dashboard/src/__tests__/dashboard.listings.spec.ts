/**
 * `dashboard.list-tools` and `dashboard.list-resources` give a caller what the server's own `tools/list`,
 * `resources/list` and `resources/templates/list` give them.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import {
  App,
  buildManifest,
  fileInput,
  FrontMcpInstance,
  ListToolsHook,
  LogLevel,
  Plugin,
  PublicMcpError,
  Resource,
  ResourceContext,
  ResourceTemplate,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
} from '@frontmcp/sdk';

import { DashboardApp } from '../app/dashboard.app';
import { resetDashboardOptions } from '../dashboard.config-store';
import DashboardPlugin from '../dashboard.plugin';

type ToolOptions = Partial<Omit<Parameters<typeof Tool>[0], 'name' | 'description'>>;

function toolNamed(name: string, options: ToolOptions = {}) {
  @Tool({ name, description: `The tool ${name}`, inputSchema: {}, ...options })
  class NamedTool extends ToolContext {
    async execute(_input: unknown) {
      return 'ok';
    }
  }
  return NamedTool;
}

@Resource({ name: 'plans', uri: 'shop://plans', description: 'The price plans', mimeType: 'application/json' })
class PlansResource extends ResourceContext {
  async execute(uri: string) {
    return { contents: [{ uri, text: '[]' }] };
  }
}

@Resource({ name: 'margins', uri: 'shop://margins', authorities: { roles: { any: ['admin'] } } })
class MarginsResource extends ResourceContext {
  async execute(uri: string) {
    return { contents: [{ uri, text: '[]' }] };
  }
}

@ResourceTemplate({ name: 'order', uriTemplate: 'shop://orders/{id}', description: 'One order' })
class OrderTemplate extends ResourceContext {
  async execute(uri: string) {
    return { contents: [{ uri, text: '{}' }] };
  }
}

@Plugin({ name: 'coupons', tools: [toolNamed('apply_coupon')] })
class CouponsPlugin {}

@App({
  id: 'shop',
  name: 'Shop',
  tools: [
    toolNamed('search', { tags: ['catalog'] }),
    toolNamed('reindex', { visibility: 'hidden' }),
    toolNamed('audit', { visibility: 'internal' }),
    toolNamed('legacy_search', { enabled: false }),
    toolNamed('page_only', { availableWhen: { surface: ['webmcp'] } }),
    toolNamed('set_price', { authorities: { roles: { any: ['admin'] } } }),
  ],
  resources: [PlansResource, MarginsResource, OrderTemplate],
  plugins: [CouponsPlugin],
})
class ShopApp {}

@App({ id: 'reports', name: 'Reports', tools: [toolNamed('export')], standalone: true })
class ReportsApp {}

@App({ id: 'partner', name: 'Partner', tools: [toolNamed('settle')], standalone: true, auth: { mode: 'public' } })
class PartnerApp {}

@App({ id: 'help', name: 'Help', tools: [toolNamed('ask')], standalone: 'includeInParent' })
class HelpApp {}

const base = {
  info: { name: 'listings', version: '1.0.0' },
  auth: { mode: 'public' },
  authorities: { claimsMapping: { roles: 'roles' } },
  logging: { level: LogLevel.Off, enableConsole: false },
} as const;

type FetchHandler = (request: Request) => Promise<Response>;

const PROTOCOL = '2026-07-28';

/** Who sends a request, and what their client declared. Neither is a client without credentials. */
interface Sender {
  token?: string;
  capabilities?: Record<string, unknown>;
}

/** One stateless MCP request to an endpoint of the server. */
async function request(
  handler: FetchHandler,
  path: string,
  method: string,
  params: Record<string, unknown> = {},
  { token, capabilities = {} }: Sender = {},
) {
  const response = await handler(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL,
        'mcp-method': method,
        ...(typeof params['name'] === 'string' && { 'mcp-name': params['name'] }),
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': PROTOCOL,
            'io.modelcontextprotocol/clientInfo': { name: 'listings-spec', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': capabilities,
          },
        },
      }),
    }),
  );
  const text = await response.text();
  const json = text.startsWith('{') ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? '{}');
  return JSON.parse(json).result;
}

async function serverWith(config: Partial<FrontMcpConfigInput>): Promise<FetchHandler> {
  return (await FrontMcpInstance.createFetchHandler({ ...base, ...config } as FrontMcpConfigInput)) as FetchHandler;
}

/** What a dashboard tool answers over the dashboard's endpoint. */
async function dashboard(handler: FetchHandler, name: string, args: Record<string, unknown> = {}, sender?: Sender) {
  return request(handler, '/dashboard', 'tools/call', { name, arguments: args }, sender);
}

// The options of a `DashboardPlugin.init()` hold for the process
afterEach(() => resetDashboardOptions());

const namesOf = (items: Array<{ name: string }>) => items.map(({ name }) => name).sort();

describe("the dashboard's list tools, for a caller without identity on a public server", () => {
  it("lists exactly the tools of the server's own tools/list", async () => {
    const handler = await serverWith({ apps: [ShopApp, DashboardApp] });

    const own = await request(handler, '/', 'tools/list');
    const { structuredContent } = await dashboard(handler, 'dashboard.list-tools', { includeSchemas: true });

    expect(namesOf(own.tools)).toEqual(['apply_coupon', 'search']);
    expect(namesOf(structuredContent.tools)).toEqual(namesOf(own.tools));
    expect(structuredContent.count).toBe(own.tools.length);
    const search = own.tools.find(({ name }: { name: string }) => name === 'search');
    expect(structuredContent.tools).toContainEqual({
      name: 'search',
      fullName: 'shop.search',
      description: search.description,
      tags: ['catalog'],
      inputSchema: search.inputSchema,
    });
  });

  it("lists exactly the resources and templates of the server's own listings", async () => {
    const handler = await serverWith({ apps: [ShopApp, DashboardApp] });

    const { resources } = await request(handler, '/', 'resources/list');
    const { resourceTemplates } = await request(handler, '/', 'resources/templates/list');
    const all = await dashboard(handler, 'dashboard.list-resources');
    const static_ = await dashboard(handler, 'dashboard.list-resources', { includeTemplates: false });

    expect([...namesOf(resources), ...namesOf(resourceTemplates)]).toEqual(['plans', 'order']);
    expect(all.structuredContent).toEqual({
      resources: [
        {
          name: 'plans',
          uri: 'shop://plans',
          description: 'The price plans',
          mimeType: 'application/json',
          isTemplate: false,
        },
        { name: 'order', uri: 'shop://orders/{id}', description: 'One order', isTemplate: true },
      ],
      count: 2,
    });
    expect(namesOf(static_.structuredContent.resources)).toEqual(['plans']);
  });

  it('lists every page of a server that pages its tools', async () => {
    const tools = Array.from({ length: 7 }, (_, index) => toolNamed(`tool_${index}`));
    @App({ id: 'many', name: 'Many', tools })
    class ManyApp {}
    const handler = await serverWith({
      apps: [ManyApp, DashboardApp],
      pagination: { tools: { mode: true, pageSize: 3 } },
    });

    const firstPage = await request(handler, '/', 'tools/list');
    const { structuredContent } = await dashboard(handler, 'dashboard.list-tools');

    expect(firstPage.tools).toHaveLength(3);
    expect(structuredContent.count).toBe(7);
  });

  it('adds the apps with an endpoint of their own that use the auth of the server, each tool once', async () => {
    const handler = await serverWith({ apps: [ShopApp, ReportsApp, PartnerApp, HelpApp, DashboardApp] });

    const { structuredContent } = await dashboard(handler, 'dashboard.list-tools');

    // `help` is served at the server's endpoint and at its own; `partner` declares its own `auth`
    expect(structuredContent.tools.map(({ fullName }: { fullName: string }) => fullName).sort()).toEqual([
      'coupons.apply_coupon',
      'help.ask',
      'reports.export',
      'shop.search',
    ]);
  });

  it('filters by name, and leaves out the tools of plugins on request', async () => {
    const handler = await serverWith({ apps: [ShopApp, DashboardApp] });

    const matching = await dashboard(handler, 'dashboard.list-tools', { filter: 'SHOP.' });
    const withoutPlugins = await dashboard(handler, 'dashboard.list-tools', { includePlugins: false });
    const resources = await dashboard(handler, 'dashboard.list-resources', { filter: 'orders' });

    expect(namesOf(matching.structuredContent.tools)).toEqual(['search']);
    expect(namesOf(withoutPlugins.structuredContent.tools)).toEqual(['search']);
    expect(namesOf(resources.structuredContent.resources)).toEqual(['order']);
  });

  it("leaves out what a hook takes from the caller's tools/list", async () => {
    @Plugin({ name: 'closed-shop' })
    class ClosedShopPlugin {
      @ListToolsHook.Will('parseTools')
      hide(flowCtx: { removeTool(name: string): void }) {
        flowCtx.removeTool('search');
      }
    }
    const handler = await serverWith({ apps: [ShopApp, DashboardApp], plugins: [ClosedShopPlugin] });

    const own = await request(handler, '/', 'tools/list');
    const { structuredContent } = await dashboard(handler, 'dashboard.list-tools');

    expect(namesOf(own.tools)).toEqual(['apply_coupon']);
    expect(namesOf(structuredContent.tools)).toEqual(['apply_coupon']);
  });

  it.each([
    ['any other error', () => new Error('index of the shop is locked'), /^Internal FrontMCP error\. .*error ID: \S+$/],
    ['a public error', () => new PublicMcpError('The shop is closed'), /^The shop is closed$/],
  ])('answers as the listing does when a hook of it throws %s', async (_case, makeError, text) => {
    const nodeEnv = process.env['NODE_ENV'];
    @Plugin({ name: 'broken-listing' })
    class BrokenListingPlugin {
      @ListToolsHook.Will('findTools')
      fail() {
        throw makeError();
      }
    }
    @App({ id: 'shop', name: 'Shop', tools: [toolNamed('search')], plugins: [BrokenListingPlugin] })
    class BrokenShopApp {}
    const handler = await serverWith({
      apps: [BrokenShopApp, DashboardApp],
      plugins: [DashboardPlugin.init({ enabled: true })],
    });
    try {
      // Outside development an answer has no detail of an error that isn't public
      process.env['NODE_ENV'] = 'production';
      const result = await dashboard(handler, 'dashboard.list-tools');
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(text);
    } finally {
      process.env['NODE_ENV'] = nodeEnv;
    }
  });
});

describe("the dashboard's list tools, for named callers", () => {
  const issuer = 'https://idp.example.com';
  let handler: FetchHandler;
  let tokenOf: (roles: string[]) => Promise<string>;

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const key = { ...(await exportJWK(publicKey)), kid: 'key-1', alg: 'RS256', use: 'sig' };
    tokenOf = (roles) =>
      new SignJWT({ roles })
        .setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
        .setIssuer(issuer)
        .setSubject(`user-${roles[0]}`)
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(privateKey);
    handler = await serverWith({
      apps: [ShopApp, ReportsApp, PartnerApp, DashboardApp],
      auth: {
        mode: 'transparent',
        provider: issuer,
        providerConfig: { jwks: { keys: [key] } },
        requireAudience: false,
      } as never,
    });
  });

  it.each([
    ['an admin', 'admin', ['set_price'], ['margins']],
    ['a clerk', 'clerk', [], []],
  ])('lists to %s what tools/list and resources/list give them', async (_case, role, moreTools, moreResources) => {
    const token = await tokenOf([role]);
    const own = await request(handler, '/', 'tools/list', {}, { token });
    const ownReports = await request(handler, '/reports', 'tools/list', {}, { token });
    const ownResources = await request(handler, '/', 'resources/list', {}, { token });

    const tools = await dashboard(handler, 'dashboard.list-tools', {}, { token });
    const resources = await dashboard(handler, 'dashboard.list-resources', { includeTemplates: false }, { token });

    expect(namesOf(own.tools)).toEqual(['apply_coupon', 'search', ...moreTools]);
    expect(namesOf(tools.structuredContent.tools)).toEqual(namesOf([...own.tools, ...ownReports.tools]));
    expect(namesOf(ownResources.resources)).toEqual([...moreResources, 'plans']);
    expect(namesOf(resources.structuredContent.resources)).toEqual(namesOf(ownResources.resources));
  });
});

describe("the dashboard's list tools, with tools of one name", () => {
  @Plugin({ name: 'loyalty', tools: [toolNamed('add_points', { tags: ['loyalty'] })] })
  class LoyaltyPlugin {}

  const detailsOf = (tools: Array<{ name: string; fullName: string; tags?: string[] }>) =>
    tools.map(({ name, fullName, tags }) => [name, fullName, tags]).sort();

  it('names the one it lists when the other is not offered to MCP clients', async () => {
    @App({ id: 'store', name: 'Store', tools: [toolNamed('find', { tags: ['store'] })], plugins: [LoyaltyPlugin] })
    class StoreApp {}
    const forAgents = { availableWhen: { surface: ['agent' as const] } };
    @App({ id: 'desk', name: 'Desk', tools: [toolNamed('find', forAgents), toolNamed('add_points', forAgents)] })
    class DeskApp {}
    const handler = await serverWith({ apps: [StoreApp, DeskApp, DashboardApp] });

    const all = await dashboard(handler, 'dashboard.list-tools');
    const withoutPlugins = await dashboard(handler, 'dashboard.list-tools', { includePlugins: false });

    expect(detailsOf(all.structuredContent.tools)).toEqual([
      ['add_points', 'loyalty.add_points', ['loyalty']],
      ['find', 'store.find', ['store']],
    ]);
    expect(detailsOf(withoutPlugins.structuredContent.tools)).toEqual([['find', 'store.find', ['store']]]);
  });

  it('names each by its owner when both are offered, and a plugin of two apps once', async () => {
    @App({ id: 'store', name: 'Store', tools: [toolNamed('find', { tags: ['store'] })], plugins: [LoyaltyPlugin] })
    class StoreApp {}
    @App({ id: 'desk', name: 'Desk', tools: [toolNamed('find', { tags: ['desk'] })], plugins: [LoyaltyPlugin] })
    class DeskApp {}
    const handler = await serverWith({ apps: [StoreApp, DeskApp, DashboardApp] });

    const own = await request(handler, '/', 'tools/list');
    const { structuredContent } = await dashboard(handler, 'dashboard.list-tools');

    expect(namesOf(own.tools)).toEqual(['add_points', 'desk.find', 'store.find']);
    expect(detailsOf(structuredContent.tools)).toEqual([
      ['add_points', 'loyalty.add_points', ['loyalty']],
      ['desk.find', 'desk.find', ['desk']],
      ['store.find', 'store.find', ['store']],
    ]);
  });
});

describe("the listing the dashboard's list tools run", () => {
  it('shows tools that take files to a client that declared the files extension', async () => {
    @App({
      id: 'scans',
      name: 'Scans',
      tools: [toolNamed('status'), toolNamed('read_scan', { inputSchema: { scan: fileInput() } })],
    })
    class ScansApp {}
    const handler = await serverWith({ apps: [ScansApp, DashboardApp], files: { toolsList: 'hide' } });

    for (const [capabilities, names] of [
      [{}, ['status']],
      [{ extensions: { 'io.modelcontextprotocol/files': {} } }, ['read_scan', 'status']],
    ] as const) {
      const own = await request(handler, '/', 'tools/list', {}, { capabilities });
      const { structuredContent } = await dashboard(handler, 'dashboard.list-tools', {}, { capabilities });

      expect(namesOf(own.tools)).toEqual(names);
      expect(namesOf(structuredContent.tools)).toEqual(names);
    }
  });

  it("tells a hook that the server asked, so it does not count as the client's own list", async () => {
    const askedByServer: unknown[] = [];
    @Plugin({ name: 'list-watch' })
    class ListWatchPlugin {
      @ListToolsHook.Will('findTools')
      note({ rawInput }: { rawInput: { ctx?: { internalCall?: boolean } } }) {
        askedByServer.push(rawInput.ctx?.internalCall ?? false);
      }
    }
    const handler = await serverWith({ apps: [ShopApp, DashboardApp], plugins: [ListWatchPlugin] });

    await request(handler, '/', 'tools/list');
    await dashboard(handler, 'dashboard.list-tools');

    expect(askedByServer).toEqual([false, true]);
  });
});

describe("the dashboard's list tools, with a lazy app that isn't loaded", () => {
  it('lists the tools its manifest names, as tools/list does, and does not load it', async () => {
    const load = jest.fn(async () => ({ ReportsApp: LazyReportsApp }));
    @App({ id: 'reports', name: 'Reports', tools: [toolNamed('export'), toolNamed('purge', { visibility: 'hidden' })] })
    class LazyReportsApp {}
    const config = { ...base, apps: [ShopApp, { id: 'reports', name: 'Reports', lazy: load }, DashboardApp] };
    const manifest = await buildManifest(config as never);
    load.mockClear();
    const handler = await serverWith({ ...config, manifest } as never);

    const own = await request(handler, '/', 'tools/list');
    const { structuredContent } = await dashboard(handler, 'dashboard.list-tools', { filter: 'reports.' });

    expect(namesOf(own.tools)).toEqual(['apply_coupon', 'export', 'search']);
    expect(structuredContent.tools).toEqual([
      { name: 'export', fullName: 'reports.export', description: 'The tool export' },
    ]);
    expect(load).not.toHaveBeenCalled();
  });
});
