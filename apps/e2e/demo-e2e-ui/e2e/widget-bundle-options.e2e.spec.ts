/**
 * E2E: the page of a `{ file }` React widget is minified, unless `ui.fileBundleOptions` asks for one to debug.
 */
import { expect, test } from '@frontmcp/testing';

/** The widget's own code in the page. */
function widgetCode(html: string): string {
  return [...html.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].map(([, code]) => code).join('\n');
}

test.describe('Widget bundle options E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-ui/src/main.ts',
    project: 'demo-e2e-ui',
    publicMode: true,
  });

  test('a page is minified by default', async ({ mcp }) => {
    const resource = await mcp.resources.read('ui://widget/react-weather.html');
    const code = widgetCode(resource.text() ?? '');

    expect(code).toContain('McpBridge');
    expect(code).not.toContain('Auto-generated mount');
    expect(code).not.toMatch(/^\/\/ .+\.(tsx|mjs)$/m);
    expect(code).not.toContain('sourceMappingURL');
  });

  test('a page to debug keeps its names and carries a source map', async ({ mcp }) => {
    const resource = await mcp.resources.read('ui://widget/debug-weather.html');
    const code = widgetCode(resource.text() ?? '');

    expect(code).toMatch(/^\/\/ .+\.(tsx|mjs)$/m);
    expect(code).toContain('sourceMappingURL=data:application/json;base64,');
  });
});
