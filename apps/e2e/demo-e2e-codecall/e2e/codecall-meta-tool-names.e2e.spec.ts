/**
 * E2E: in codecall_only mode only CodeCall's own meta-tools stay listed and directly callable. An app tool whose name
 * starts with `codecall.` (`codecall.export-users`) is hidden from tools/list and refused as an unknown tool when a
 * client calls it directly, as any other tool CodeCall hides.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('CodeCall meta-tool names E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-codecall/src/main.ts',
    project: 'demo-e2e-codecall',
    publicMode: true,
  });

  test('lists the meta-tools but not an app tool named with the codecall. prefix', async ({ mcp }) => {
    const tools = await mcp.tools.list();

    expect(tools).toContainTool('codecall.execute');
    expect(tools.map((tool) => tool.name)).not.toContain('codecall.export-users');
  });

  test('refuses a direct call of an app tool named with the codecall. prefix as an unknown tool', async ({ mcp }) => {
    const refused = await mcp.tools.call('codecall.export-users', {});

    expect(refused).toBeError();
    expect(refused).toHaveTextContent('Tool "codecall.export-users" not found');
  });
});
