/** The files `frontmcp build` bundles for a runtime without a file system: what the server's tools name. */
import 'reflect-metadata';

import { App, FrontMcp, Tool, ToolContext } from '../../common';
import { bundledWidgetKey } from '../bundled-files';
import { listServerFiles } from '../server-files';

const ROOT = '/frontmcp-project';

type Ui = NonNullable<Parameters<typeof Tool>[0]['ui']>;

function toolWith(name: string, ui?: Ui) {
  @Tool({ name, description: name, inputSchema: {}, ui })
  class WidgetTool extends ToolContext {
    async execute() {
      return {};
    }
  }
  return WidgetTool;
}

function serverOf(apps: Parameters<typeof FrontMcp>[0]['apps']) {
  @FrontMcp({ info: { name: 'files', version: '1.0.0' }, apps, serve: false })
  class Server {}
  return Server;
}

describe('listServerFiles', () => {
  it('names each file widget by its tool, with the ways its page is built', async () => {
    const template = { file: './chart.widget.tsx' };
    @App({
      id: 'sales',
      name: 'sales',
      tools: [
        toolWith('chart', { template }),
        toolWith('chart_cdn', { template, resourceMode: 'cdn' }),
        toolWith('chart_page', { template: { ...template, exportName: 'Page' }, servingMode: 'static', hydrate: true }),
        toolWith('elsewhere', { template, servingMode: 'custom-url', customWidgetUrl: 'https://cdn.example.com/w' }),
        toolWith('markup', { template: '<p>no file</p>' }),
        toolWith('plain'),
      ],
    })
    class SalesApp {}
    @App({ id: 'support', name: 'support', tools: [toolWith('chart', { template: { file: './other.widget.jsx' } })] })
    class SupportApp {}

    const { widgets } = await listServerFiles(serverOf([SalesApp, SupportApp]), ROOT);

    const cdn = { inlineReact: false, hydrate: false };
    const inline = { inlineReact: true, hydrate: false };
    const widgetOf = (tool: string, source: { file: string; exportName?: string }, builds: Array<typeof cdn>) => ({
      tool,
      source,
      builds: builds.map((build) => ({ ...build, key: bundledWidgetKey(ROOT, source, build) })),
    });
    expect(widgets).toEqual([
      widgetOf('sales.chart', template, [cdn, inline]),
      widgetOf('sales.chart_cdn', template, [cdn]),
      widgetOf('sales.chart_page', { ...template, exportName: 'Page' }, [{ inlineReact: false, hydrate: true }]),
      widgetOf('support.chart', { file: './other.widget.jsx' }, [cdn, inline]),
    ]);
  });
});
