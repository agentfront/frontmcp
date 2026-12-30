/**
 * E2E: the page of a widget as `resources/read` serves it: how its code is bundled, and what its bridge does.
 */
import { expect, test } from '@frontmcp/testing';

/** The widget's own code in the page. */
function widgetCode(html: string): string {
  return [...html.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].map(([, code]) => code).join('\n');
}

test.describe('Widget page E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-ui/src/main.ts',
    project: 'demo-e2e-ui',
    publicMode: true,
  });

  test('ui.fileBundleOptions.minify gives a small page, and the default keeps the names', async ({ mcp }) => {
    const plain = widgetCode((await mcp.resources.read('ui://widget/react-weather.html')).text() ?? '');
    const small = widgetCode((await mcp.resources.read('ui://widget/small-weather.html')).text() ?? '');

    expect(plain).toMatch(/^\/\/ .+\.(tsx|mjs)$/m);
    expect(small).toContain('McpBridge');
    expect(small).not.toMatch(/^\/\/ .+\.(tsx|mjs)$/m);
    expect(small.length).toBeLessThan(plain.length);
  });

  test("the page names its server, and its bridge sends a person's message in content blocks", async ({ mcp }) => {
    const page = (await mcp.resources.read('ui://widget/html-card.html')).text() ?? '';

    expect(page).toMatch(/window\.__mcpServerName = "[^"]+";/);
    expect(page).toContain("role: 'user', content: [{ type: 'text', text: content }]");
  });
});
