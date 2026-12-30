/**
 * Two apps may each have a tool of one name (`sales:report`, `support:report`). Each has its own page and its own
 * `ui.csp`.
 */
import 'reflect-metadata';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Tool, ToolContext, type ToolType } from '../../../common';

const HOST = { capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } } };

type ReportUi = {
  template: string | (() => string);
  servingMode?: 'static' | 'inline' | 'direct-url' | 'custom-url';
  directPath?: string;
};

function reportOf(id: string, ui: ReportUi, options: Record<string, unknown> = {}) {
  @Tool({
    name: 'report',
    inputSchema: {},
    ...options,
    ui: { csp: { connectDomains: [`https://${id}.example.com`] }, servingMode: 'static', ...ui },
  })
  class ReportTool extends ToolContext {
    async execute() {
      return { from: id };
    }
  }
  return ReportTool;
}

/** Gives a running app other tools, as an adapter does when it reads its API again. */
function replaceTools(server: TestFetchServer, app: string, ...tools: ToolType[]) {
  const apps = server.instance.getScopes()[0].apps.getApps();
  const registry = apps.find(({ id }) => id === app)?.tools as unknown as {
    owner: unknown;
    replaceAll(tools: ToolType[], owner: unknown): void;
  };
  registry.replaceAll(tools, registry.owner);
}

function appWith(id: string, ...tools: ToolType[]) {
  @App({ id, name: id, tools })
  class ReportApp {}
  return ReportApp;
}

function appOf(id: string, ui: ReportUi, options: Record<string, unknown> = {}) {
  return appWith(id, reportOf(id, ui, options));
}

async function serve(...apps: ReturnType<typeof appOf>[]): Promise<TestFetchServer> {
  return createTestFetchServer({ info: { name: 'shared-names', version: '1.0.0' }, apps });
}

async function serveWith(auth: object, ...apps: ReturnType<typeof appOf>[]): Promise<TestFetchServer> {
  const options = Object.keys(auth).length > 0 ? { auth } : {};
  return createTestFetchServer({ info: { name: 'shared-names', version: '1.0.0' }, apps, ...options } as never);
}

async function read(server: TestFetchServer, name: string) {
  const uri = `ui://widget/${encodeURIComponent(name)}.html`;
  const { message } = await rpc20260728(server.handler, 'resources/read', { uri }, HOST);
  return (message.result?.['contents'] as Array<{ text: string; _meta?: { ui?: unknown } }> | undefined)?.[0];
}

/** Every tool of the list, with the page its `ui://` address reads. */
async function listedPages(server: TestFetchServer): Promise<Record<string, string | undefined>> {
  const { message } = await rpc20260728(server.handler, 'tools/list', {}, HOST);
  const tools = message.result?.['tools'] as Array<{ name: string; _meta?: { ui?: { resourceUri: string } } }>;
  const pages: Record<string, string | undefined> = {};
  for (const { name, _meta } of tools) {
    const address = /^ui:\/\/widget\/(.*)\.html$/.exec(_meta?.ui?.resourceUri ?? '')?.[1];
    if (address) pages[name] = /<p>(.*)<\/p>/.exec((await read(server, decodeURIComponent(address)))?.text ?? '')?.[1];
  }
  return pages;
}

describe('the pages of the tools in tools/list', () => {
  const page = (text: string) => ({ template: `<p>${text}</p>` });

  it.each([
    [
      'two ids for one name',
      [appOf('sales', page('A'), { id: 'report_a' }), appOf('support', page('B'), { id: 'report_b' })],
      { report_a: 'A', report_b: 'B' },
    ],
    [
      'the name of one tool as the id of another',
      [appOf('sales', page('A'), { id: 'summary' }), appOf('support', page('B'), { name: 'other', id: 'report' })],
      { summary: 'A', report: 'B' },
    ],
    [
      'one id for two names',
      [appOf('sales', page('A'), { id: 'both' }), appOf('support', page('B'), { name: 'other', id: 'both' })],
      { 'sales:both': 'A', 'support:both': 'B' },
    ],
    [
      'a second tool of the name that is not in the list',
      [appOf('sales', page('A')), appOf('support', page('B'), { visibility: 'internal' })],
      { report: 'A' },
    ],
    [
      'a second tool of the name for another surface',
      [
        appOf('sales', page('A'), { availableWhen: { surface: ['mcp'] } }),
        appOf('support', page('B'), { availableWhen: { surface: ['job'] } }),
      ],
      { report: 'A' },
    ],
  ])('are read by the addresses there, with %s', async (_label, apps, pages) => {
    expect(await listedPages(await serve(...apps))).toEqual(pages);
  });

  it('are read by the full name of their tool, when another one has it as its name', async () => {
    const server = await serve(
      appOf('sales', page('A')),
      appOf('support', page('B'), { name: 'sales:report', id: 'summary' }),
    );

    expect((await read(server, 'sales:report'))?.text).toContain('<p>A</p>');
    expect((await read(server, 'summary'))?.text).toContain('<p>B</p>');
  });

  describe('beside a tool for jobs only', () => {
    const forClients = { availableWhen: { surface: ['mcp'] } };
    const forJobs = { availableWhen: { surface: ['job'] }, visibility: 'internal' };

    it('are those of the listed tool, when both are one name in one app', async () => {
      const server = await serve(
        appWith('sales', reportOf('sales', page('A'), forClients), reportOf('sales', page('B'), forJobs)),
      );

      expect(await listedPages(server)).toEqual({ report: 'A' });
      expect((await read(server, 'sales:report'))?.text).toContain('<p>A</p>');
    });

    it('are those of a hidden tool, when the listed one of its name has none', async () => {
      @Tool({ name: 'report', inputSchema: {}, availableWhen: { surface: ['cli'] } })
      class PlainReportTool extends ToolContext {
        async execute() {
          return { from: 'cli' };
        }
      }
      const hidden = reportOf('sales', page('B'), { ...forClients, visibility: 'hidden' });
      const server = await serve(appWith('sales', PlainReportTool, hidden));

      expect(await listedPages(server)).toEqual({});
      expect((await read(server, 'sales:report'))?.text).toContain('<p>B</p>');
    });

    it.each([
      ['listed', forClients, forJobs],
      ['hidden', { ...forClients, visibility: 'hidden' }, { availableWhen: { surface: ['job'] } }],
    ])('are those of the %s tool for clients, declared after the one for jobs', async (_label, clients, jobs) => {
      const server = await serve(
        appWith('sales', reportOf('sales', page('B'), jobs), reportOf('sales', page('A'), clients)),
      );

      expect((await read(server, 'sales:report'))?.text).toContain('<p>A</p>');
    });

    it('do not hide a wrong option of the other tool at startup', async () => {
      const withoutUrl = { template: '<p>B</p>', servingMode: 'custom-url' } as ReportUi;
      const tools = [reportOf('sales', page('A'), forClients), reportOf('sales', withoutUrl, forJobs)];

      await expect(serve(appWith('sales', ...tools))).rejects.toThrow('custom-url');
    });

    it('are those of the listed tool, when its name is the full name of the other one', async () => {
      const server = await serve(
        appOf('ops', page('A'), { name: 'sales:report', ...forClients }),
        appOf('sales', page('B'), forJobs),
      );

      expect(await listedPages(server)).toEqual({ 'sales:report': 'A' });
    });

    it('are those of the listed tool, when the other one has its full name', async () => {
      const server = await serve(
        appOf('sales', page('A'), forClients),
        appOf('support', page('C'), { availableWhen: { surface: ['job'] } }),
        appOf('ops', page('B'), { name: 'sales:report', ...forJobs }),
      );

      expect(await listedPages(server)).toEqual({ report: 'A' });
      expect((await read(server, 'sales:report'))?.text).toContain('<p>A</p>');
      expect(await read(server, 'ops:sales:report')).toBeUndefined();
    });
  });
});

describe('the page made at startup, once the tools of a running server change', () => {
  const page = (text: string) => ({ template: `<p>${text}</p>` });
  const reads = async (server: TestFetchServer, name: string) => (await read(server, name))?.text !== undefined;

  it.each([
    ['internal', { visibility: 'internal' }, {}],
    [
      'not for anonymous callers',
      { visibility: 'hidden' },
      { mode: 'public', publicAccess: { tools: ['ops:report'], resources: [] } },
    ],
  ])('keeps the rules of its tool, which is %s, beside a new tool of its name', async (_label, options, auth) => {
    const apps = [appOf('sales', page('A'), options), appOf('ops', page('B'), { name: 'other' })];
    for (const order of [apps, [...apps].reverse()]) {
      const server = await serveWith(auth, ...order);
      replaceTools(server, 'ops', reportOf('ops', page('C')));

      expect(await reads(server, 'sales:report')).toBe(false);
    }
  });

  it('keeps the rules of its tool beside a new tool whose full name is its name', async () => {
    const forJobs = { name: 'sales:report', availableWhen: { surface: ['job'] } };
    const server = await serve(appOf('ops', page('A'), forJobs), appOf('sales', page('B'), { name: 'other' }));
    replaceTools(server, 'sales', reportOf('sales', page('C'), { availableWhen: { surface: ['mcp'] } }));

    expect(await reads(server, 'ops:sales:report')).toBe(false);
  });

  it('is gone with its tool', async () => {
    const server = await serve(appOf('sales', page('A')), appOf('ops', page('B'), { name: 'other' }));
    expect(await reads(server, 'report')).toBe(true);
    replaceTools(server, 'sales', reportOf('sales', page('C'), { name: 'unrelated' }));

    expect(await reads(server, 'report')).toBe(false);
    expect(await reads(server, 'sales:report')).toBe(false);
  });
});

it('a page that a host registers itself, for no tool, is served', async () => {
  const server = await serve(appOf('sales', { template: '<p>A</p>' }));
  const uiConfig = { template: '<p>D</p>' };
  await server.instance.getScopes()[0].toolUI?.compileStaticWidgetAsync({ toolName: 'desk', ...uiConfig, uiConfig });

  expect((await read(server, 'desk'))?.text).toContain('<p>D</p>');
  expect(await read(server, 'other')).toBeUndefined();
});

describe('tools of one name in two apps', () => {
  it('have a page each, and what it may load', async () => {
    const server = await serve(
      appOf('sales', { template: '<p>widget of sales</p>' }),
      appOf('support', { template: '<p>widget of support</p>' }),
    );

    for (const [app, other] of [
      ['sales', 'support'],
      ['support', 'sales'],
    ]) {
      const page = await read(server, `${app}:report`);
      expect(page?.text).toContain(`widget of ${app}`);
      expect(page?.text).not.toContain(`widget of ${other}`);
      expect(page?._meta?.ui).toMatchObject({ csp: { connectDomains: [`https://${app}.example.com`] } });
    }
    // The bare name reads the page of the last one, as before
    expect((await read(server, 'report'))?.text).toContain('widget of support');
  });

  it('have a page of each call', async () => {
    const template = (app: string) => () => `<p>call of ${app}</p>`;
    const server = await serve(
      appOf('sales', { template: template('sales'), servingMode: 'inline' }),
      appOf('support', { template: template('support'), servingMode: 'inline' }),
    );

    for (const app of ['sales', 'support']) {
      const params = { name: `${app}:report`, arguments: {} };
      const { message } = await rpc20260728(server.handler, 'tools/call', params, HOST);
      expect((message.result?.['_meta'] as Record<string, unknown>)['ui/html']).toContain(`call of ${app}`);
      expect((await read(server, `${app}:report`))?._meta?.ui).toMatchObject({
        csp: { connectDomains: [`https://${app}.example.com`] },
      });
    }
  });

  it('have a page of their own when one of them is internal', async () => {
    const server = await serve(
      appOf('sales', { template: '<p>widget of sales</p>' }),
      appOf('support', { template: '<p>widget of support</p>' }, { visibility: 'internal' }),
    );

    expect((await read(server, 'sales:report'))?.text).toContain('widget of sales');
    expect(await read(server, 'support:report')).toBeUndefined();
  });

  it('have a route each, when the page is served on one', async () => {
    const onRoute = { servingMode: 'direct-url' as const, directPath: '/pages/report' };
    const server = await serve(
      appOf('sales', { template: '<p>widget of sales</p>', ...onRoute }),
      appOf('support', { template: '<p>widget of support</p>', ...onRoute }),
    );
    const textOf = async (path: string) =>
      (
        await server.handler(new Request(`https://desk.example.com${path}`, { headers: { accept: 'text/html' } }))
      ).text();

    expect(await textOf('/pages/report')).toContain('widget of support');
    const routes = server.instance.getScopes()[0].toolUI?.widgetRoutes() ?? [];
    const { path = '' } = routes.find(({ pageName }) => pageName === 'sales:report') ?? {};
    expect(await textOf(path)).toContain('widget of sales');
  });

  it('keep the short name when no other tool has it', async () => {
    const server = await serve(appOf('sales', { template: '<p>widget of sales</p>' }));

    expect((await read(server, 'report'))?.text).toContain('widget of sales');
    expect((await read(server, 'sales:report'))?.text).toContain('widget of sales');
  });
});
