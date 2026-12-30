/** What the cache does with arguments that are no plain JSON, and with a store that does not answer. */
import { expect, test } from '@frontmcp/testing';

test.describe('Cache of a tool that takes a date', () => {
  test.use({ server: 'apps/e2e/demo-e2e-cache/src/main.ts', project: 'demo-e2e-cache', publicMode: true });

  test('keeps an entry for each day', async ({ mcp }) => {
    const first = (await mcp.tools.call('daily-report', { day: '2026-12-01' })).json<{ execution: number }>();
    const other = (await mcp.tools.call('daily-report', { day: '2026-12-02' })).json<{ execution: number }>();
    const again = (await mcp.tools.call('daily-report', { day: '2026-12-01' })).json<{ execution: number }>();

    expect(first).toMatchObject({ day: '2026-12-01' });
    expect(other).toMatchObject({ day: '2026-12-02', execution: first.execution + 1 });
    expect(again).toEqual(first);
  });
});

test.describe('Cache whose Redis cannot be reached', () => {
  test.use({ server: 'apps/e2e/demo-e2e-cache/src/store-down.ts', project: 'demo-e2e-cache', publicMode: true });

  test('runs the tool for each call', async ({ mcp }) => {
    for (const execution of [1, 2]) {
      const result = await mcp.tools.call('daily-report', { day: '2026-12-01' });

      expect(result).toBeSuccessful();
      expect(result.json()).toEqual({ day: '2026-12-01', execution });
    }
  });
});
