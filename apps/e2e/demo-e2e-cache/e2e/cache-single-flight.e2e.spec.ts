/**
 * Concurrent identical cache misses run the tool once by default (BC2-046).
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Cache single-flight E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-cache/src/main.ts',
    project: 'demo-e2e-cache',
    publicMode: true,
  });

  test('runs concurrent identical misses once and answers each call with that result', async ({ mcp }) => {
    await mcp.tools.call('reset-stats', {});

    const results = await Promise.all([1, 2, 3].map(() => mcp.tools.call('slow-report', { reportId: 'quarterly' })));
    const stats = await mcp.tools.call('get-cache-stats', {});

    for (const result of results) {
      expect(result).toBeSuccessful();
      expect(result.json<{ executionCount: number }>().executionCount).toBe(1);
    }
    expect(stats.json<{ executionCounts: Record<string, number> }>().executionCounts['slow-report']).toBe(1);
  });

  test('runs concurrent misses with other arguments on their own', async ({ mcp }) => {
    await mcp.tools.call('reset-stats', {});

    await Promise.all(['north', 'south'].map((reportId) => mcp.tools.call('slow-report', { reportId })));
    const stats = await mcp.tools.call('get-cache-stats', {});

    expect(stats.json<{ executionCounts: Record<string, number> }>().executionCounts['slow-report']).toBe(2);
  });
});
