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
});
