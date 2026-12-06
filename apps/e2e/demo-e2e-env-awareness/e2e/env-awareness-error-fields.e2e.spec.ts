/**
 * E2E: an entry `availableWhen` excludes names the axes it misses in fields a client reads, not only in the text:
 * a resource's JSON-RPC error carries them in `data`, with `data.code`. A tool is answered as an unknown tool
 * instead (#1704), so a client cannot tell it exists.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Environment Awareness error fields E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-env-awareness/src/main.ts',
    project: 'demo-e2e-env-awareness',
    publicMode: true,
  });

  test('answers a tool unavailable in this env as an unknown tool, so its axes do not leak (#1704)', async ({
    mcp,
  }) => {
    const result = await mcp.tools.call('production_only_tool', { msg: 'hi' });

    expect(result).toBeError(-32602);
    expect(result).toBeError('TOOL_NOT_FOUND');
    expect(result.error?.data).not.toHaveProperty('missingAxes');
  });

  test('names a resource unavailable on this runtime with data.code', async ({ mcp }) => {
    const result = await mcp.resources.read('env://browser-storage');

    expect(result.isError).toBe(true);
    expect(result.error?.code).toBe(-32003);
    expect(result.error?.data).toMatchObject({ code: 'ENTRY_UNAVAILABLE', missingAxes: ['runtime'] });
  });
});
