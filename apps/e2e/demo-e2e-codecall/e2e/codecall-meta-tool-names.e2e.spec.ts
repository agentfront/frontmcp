/**
 * E2E: in codecall_only mode only CodeCall's own meta-tools stay listed and directly callable. An app tool whose name
 * starts with `codecall.` (`codecall.export-users`) is hidden from tools/list and refused as an unknown tool when a
 * client calls it directly, as any other tool CodeCall hides. One that sets `codecall: { visibleInListTools: true }`
 * (`codecall.import-users`) is listed and directly callable, its one route: CodeCall never calls a `codecall.` name.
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

  test('lists and runs directly an app tool named with the codecall. prefix that sets visibleInListTools', async ({
    mcp,
  }) => {
    const tools = await mcp.tools.list();
    const result = await mcp.tools.call('codecall.import-users', {});

    expect(tools).toContainTool('codecall.import-users');
    expect(result).toBeSuccessful();
    expect(result.json()).toEqual({ imported: true });
  });

  test('refuses it from a CodeCall script, which never calls a codecall. name', async ({ mcp }) => {
    const result = await mcp.tools.call('codecall.execute', {
      script: "return await callTool('codecall.import-users', {});",
    });

    expect(JSON.stringify(result.raw)).not.toContain('"imported":true');
  });
});
