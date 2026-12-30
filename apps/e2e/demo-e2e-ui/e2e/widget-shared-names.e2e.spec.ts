/** E2E: the address tools/list gives a widget reads the page of that tool, for a tool with an id and for two of one name. */
import { expect, test } from '@frontmcp/testing';

test.describe('the widget pages of tools that share a name', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-ui/src/main-shared-names.ts',
    project: 'demo-e2e-ui',
    publicMode: true,
  });

  test('each listed address reads the page of its tool', async ({ mcp }) => {
    const pages: Record<string, string | undefined> = {};
    for (const { name, _meta } of await mcp.tools.list()) {
      const { ui } = _meta as { ui: { resourceUri: string } };
      pages[name] = /page of [^<]*/.exec((await mcp.resources.read(ui.resourceUri)).text() ?? '')?.[0];
    }

    expect(pages).toEqual({
      'sales:report': 'page of sales',
      'support:report': 'page of support',
      sales_monthly: 'page of sales with an id',
    });
  });

  test('the page of an internal tool is not found', async ({ mcp }) => {
    for (const name of ['raw_rows', 'sales%3Araw_rows']) {
      expect(await mcp.resources.read(`ui://widget/${name}.html`)).not.toBeSuccessful();
    }
  });
});
