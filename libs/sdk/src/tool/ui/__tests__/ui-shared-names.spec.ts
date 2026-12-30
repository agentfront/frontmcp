/**
 * Two apps may each have a tool of one name (`sales.report`, `support.report`). Each has its own page and its own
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

type ReportUi = { template: string | (() => string) };

function reportOf(id: string, ui: ReportUi, options: Record<string, unknown> = {}) {
  @Tool({
    name: 'report',
    inputSchema: {},
    ...options,
    ui: { csp: { connectDomains: [`https://${id}.example.com`] }, ...ui },
  })
  class ReportTool extends ToolContext {
    async execute() {
      return { from: id };
    }
  }
  return ReportTool;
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

async function read(server: TestFetchServer, name: string) {
  const uri = `ui://widget/${name}.html`;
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
    if (address) pages[name] = /<p>(.*)<\/p>/.exec((await read(server, address))?.text ?? '')?.[1];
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
      { 'sales.both': 'A', 'support.both': 'B' },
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
      appOf('support', page('B'), { name: 'sales.report', id: 'summary' }),
    );

    expect((await read(server, 'sales.report'))?.text).toContain('<p>A</p>');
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
      expect((await read(server, 'sales.report'))?.text).toContain('<p>A</p>');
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
      expect((await read(server, 'sales.report'))?.text).toContain('<p>B</p>');
    });

    it.each([
      ['listed', forClients, forJobs],
      ['hidden', { ...forClients, visibility: 'hidden' }, { availableWhen: { surface: ['job'] } }],
    ])('are those of the %s tool for clients, declared after the one for jobs', async (_label, clients, jobs) => {
      const server = await serve(
        appWith('sales', reportOf('sales', page('B'), jobs), reportOf('sales', page('A'), clients)),
      );

      expect((await read(server, 'sales.report'))?.text).toContain('<p>A</p>');
    });

    it('are those of the listed tool, when its name is the full name of the other one', async () => {
      const server = await serve(
        appOf('ops', page('A'), { name: 'sales.report', ...forClients }),
        appOf('sales', page('B'), forJobs),
      );

      expect(await listedPages(server)).toEqual({ 'sales.report': 'A' });
    });

    it('are those of the listed tool, when the other one has its full name', async () => {
      const server = await serve(
        appOf('sales', page('A'), forClients),
        appOf('support', page('C'), { availableWhen: { surface: ['job'] } }),
        appOf('ops', page('B'), { name: 'sales.report', ...forJobs }),
      );

      expect(await listedPages(server)).toEqual({ report: 'A' });
      expect((await read(server, 'sales.report'))?.text).toContain('<p>A</p>');
      expect(await read(server, 'ops.sales.report')).toBeUndefined();
    });
  });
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
      const page = await read(server, `${app}.report`);
      expect(page?.text).toContain(`widget of ${app}`);
      expect(page?.text).not.toContain(`widget of ${other}`);
      expect(page?._meta?.ui).toMatchObject({ csp: { connectDomains: [`https://${app}.example.com`] } });
    }
    expect(await read(server, 'report')).toBeUndefined();
  });

  it('have a page of each call', async () => {
    const template = (app: string) => () => `<p>call of ${app}</p>`;
    const server = await serve(
      appOf('sales', { template: template('sales') }),
      appOf('support', { template: template('support') }),
    );

    for (const app of ['sales', 'support']) {
      const params = { name: `${app}.report`, arguments: {} };
      const { message } = await rpc20260728(server.handler, 'tools/call', params, HOST);
      expect((message.result?.['_meta'] as Record<string, unknown>)['ui/html']).toContain(`call of ${app}`);
      expect((await read(server, `${app}.report`))?._meta?.ui).toMatchObject({
        csp: { connectDomains: [`https://${app}.example.com`] },
      });
    }
  });

  it('have a page of their own when one of them is internal', async () => {
    const server = await serve(
      appOf('sales', { template: '<p>widget of sales</p>' }),
      appOf('support', { template: '<p>widget of support</p>' }, { visibility: 'internal' }),
    );

    expect((await read(server, 'sales.report'))?.text).toContain('widget of sales');
    expect(await read(server, 'support.report')).toBeUndefined();
  });

  it('are completed by the names that read them', async () => {
    const server = await serve(
      appOf('sales', { template: '<p>widget of sales</p>' }),
      appOf('support', { template: '<p>widget of support</p>' }),
    );
    const { message } = await rpc20260728(
      server.handler,
      'completion/complete',
      { ref: { type: 'ref/resource', uri: 'ui://widget/{toolName}.html' }, argument: { name: 'toolName', value: 's' } },
      HOST,
    );

    expect(message.result?.['completion']).toMatchObject({ values: ['sales.report', 'support.report'] });
  });

  it('keep the short name when no other tool has it', async () => {
    const server = await serve(appOf('sales', { template: '<p>widget of sales</p>' }));

    expect((await read(server, 'report'))?.text).toContain('widget of sales');
    expect((await read(server, 'sales.report'))?.text).toContain('widget of sales');
  });
});
