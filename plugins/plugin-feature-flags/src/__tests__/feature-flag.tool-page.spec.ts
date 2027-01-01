/** The page of a tool (`ui://widget/<tool>.html`) follows the flag of the tool, as the tool itself does. */
import 'reflect-metadata';

import { App, connect, LogLevel, Tool, ToolContext, type DirectClient } from '@frontmcp/sdk';

import FeatureFlagPlugin from '../feature-flag.plugin';

function chart(name: string, featureFlag?: string) {
  const ui = { template: `<div>${name} widget</div>`, servingMode: 'static' as const };
  @Tool({ name, inputSchema: {}, ui, ...(featureFlag && { featureFlag }) })
  class ChartTool extends ToolContext {
    async execute() {
      return { ran: name };
    }
  }
  return ChartTool;
}

@App({
  id: 'charts',
  name: 'Charts',
  plugins: [FeatureFlagPlugin.init({ adapter: 'static', flags: { 'flag-on': true, 'flag-off': false } })],
  tools: [chart('flag_on_chart', 'flag-on'), chart('flag_off_chart', 'flag-off'), chart('plain_chart')],
})
class ChartsApp {}

describe('FeatureFlagPlugin on the page of a tool', () => {
  let client: DirectClient;

  beforeAll(async () => {
    client = await connect({
      info: { name: 'feature-flag-tool-page', version: '1.0.0' },
      apps: [ChartsApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(() => client.close());

  it.each(['flag_on_chart', 'plain_chart'])('serves the page of %s and takes a subscription to it', async (name) => {
    const uri = `ui://widget/${name}.html`;

    expect(JSON.stringify(await client.readResource(uri))).toContain(`${name} widget`);
    await expect(client.subscribeResource(uri)).resolves.toBeUndefined();
  });

  it('answers for the page of a tool whose flag is off as for an unknown tool', async () => {
    for (const uri of ['ui://widget/flag_off_chart.html', 'ui://widget/unknown_chart.html']) {
      const notFound = { message: expect.stringContaining('Resource not found'), data: { uri } };
      await expect(client.readResource(uri)).rejects.toMatchObject(notFound);
      await expect(client.subscribeResource(uri)).rejects.toMatchObject(notFound);
    }
  });
});
