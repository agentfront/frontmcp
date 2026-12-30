/**
 * Two apps may each have a tool of one name (`sales.report`, `support.report`). Each has a widget of its own: its page,
 * what the page may load, and who may read it.
 */
import 'reflect-metadata';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Tool, ToolContext } from '../../../common';

const HOST = { capabilities: { extensions: { 'io.modelcontextprotocol/ui': {} } } };

function appOf(id: string, ui: { template: string | (() => string) }, options: Record<string, unknown> = {}) {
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
  @App({ id, name: id, tools: [ReportTool] })
  class ReportApp {}
  return ReportApp;
}

async function serve(...apps: ReturnType<typeof appOf>[]): Promise<TestFetchServer> {
  return createTestFetchServer({ info: { name: 'shared-names', version: '1.0.0' }, apps });
}

async function read(server: TestFetchServer, name: string) {
  const uri = `ui://widget/${name}.html`;
  const { message } = await rpc20260728(server.handler, 'resources/read', { uri }, HOST);
  return (message.result?.['contents'] as Array<{ text: string; _meta?: { ui?: unknown } }> | undefined)?.[0];
}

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

  it('are served to those who may see the tool, and not to those who may see the other', async () => {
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
