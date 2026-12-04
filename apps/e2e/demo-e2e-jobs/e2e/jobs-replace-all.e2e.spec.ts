/**
 * E2E: a tool that calls `this.scope.tools.replaceAll()` replaces the tools the scope owns, and FrontMCP's job and
 * workflow tools, which it registers there under owners of their own, stay listed and callable.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('replaceAll() on the scope tools E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-jobs/src/main.replace-all.ts',
    project: 'demo-e2e-jobs',
    publicMode: true,
  });

  test('adds the new tool and keeps execute_job', async ({ mcp }) => {
    const before = (await mcp.tools.list()).map((tool) => tool.name);
    expect(before).toEqual(expect.arrayContaining(['execute_job', 'enable_exports']));

    expect(await mcp.tools.call('enable_exports', {})).toBeSuccessful();

    const after = (await mcp.tools.list()).map((tool) => tool.name);
    expect(after).toEqual(expect.arrayContaining(['export_tickets', 'execute_job', 'enable_exports']));
    expect(await mcp.tools.call('export_tickets', {})).toBeSuccessful();

    const run = await mcp.tools.call('execute_job', { name: 'nightly-cleanup', input: {} });
    expect(run).toBeSuccessful();
    expect(JSON.stringify(run.raw)).toContain('"closed":3');
  });
});
