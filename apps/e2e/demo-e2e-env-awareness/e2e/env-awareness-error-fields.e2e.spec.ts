/**
 * E2E: an entry `availableWhen` excludes names the axes it misses in fields a client reads, not only in the text.
 * A tool's error result carries them in `_meta`; a resource's JSON-RPC error carries them in `data`, with
 * `data.code`.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Environment Awareness error fields E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-env-awareness/src/main.ts',
    project: 'demo-e2e-env-awareness',
    publicMode: true,
  });

  test('gives a tool unavailable in this env the axes it misses in _meta', async ({ mcp }) => {
    const result = await mcp.tools.call('production_only_tool', { msg: 'hi' });

    expect(result).toBeError();
    expect(result.raw._meta).toMatchObject({
      code: 'ENTRY_UNAVAILABLE',
      missingAxes: ['env'],
      constraint: { env: ['production'] },
      context: expect.objectContaining({ env: 'test' }),
    });
  });

  test('names a resource unavailable on this runtime with data.code', async ({ mcp }) => {
    const result = await mcp.resources.read('env://browser-storage');

    expect(result.isError).toBe(true);
    expect(result.error?.code).toBe(-32003);
    expect(result.error?.data).toMatchObject({ code: 'ENTRY_UNAVAILABLE', missingAxes: ['runtime'] });
  });
});
