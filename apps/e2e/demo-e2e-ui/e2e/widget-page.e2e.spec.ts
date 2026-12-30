/**
 * E2E: what the page of a widget tells its bridge, as `resources/read` serves it.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Widget page E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-ui/src/main.ts',
    project: 'demo-e2e-ui',
    publicMode: true,
  });

  test('the page names its server, with which its bridge keeps the saved state apart', async ({ mcp }) => {
    const page = (await mcp.resources.read('ui://widget/html-card.html')).text() ?? '';

    expect(page).toMatch(/window\.__mcpServerName = "[^"]+";/);
  });

  test('the page of a chart names its server and its tool too', async ({ server }) => {
    const client = await server.createClient({
      transport: 'streamable-http',
      clientInfo: { name: 'ChatGPT', version: '1.0.0' },
    });
    try {
      const page = String((await client.tools.call('sales-chart', {})).raw._meta?.['ui/html']);

      expect(page).toContain('new Chart(');
      expect(page).toMatch(/window\.__mcpServerName = "[^"]+";/);
      expect(page).toContain('window.__mcpToolName = "sales-chart";');
    } finally {
      await client.disconnect();
    }
  });
});
