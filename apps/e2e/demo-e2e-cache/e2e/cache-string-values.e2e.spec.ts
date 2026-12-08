/**
 * A cached tool whose answer is a string that reads as JSON ('123', 'true') is served from the cache as that string:
 * the memory store keeps its type, so the cached answer is neither turned into a number nor dropped and re-run.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Cached string answers', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-cache/src/main.ts',
    project: 'demo-e2e-cache',
    publicMode: true,
  });

  for (const [code, answer] of [
    ['number', '123'],
    ['flag', 'true'],
  ]) {
    test(`serves the string ${answer} from the cache as that string`, async ({ mcp }) => {
      await mcp.tools.call('reset-stats', {});

      const first = await mcp.tools.call('code-lookup', { code });
      const second = await mcp.tools.call('code-lookup', { code });

      expect(first).toBeSuccessful();
      expect(second).toBeSuccessful();
      expect(second.text()).toBe(answer);
      expect(second.text()).toBe(first.text());
      const stats = await mcp.tools.call('get-cache-stats', {});
      expect(stats.json<{ executionCounts: Record<string, number> }>().executionCounts['code-lookup']).toBe(1);
    });
  }
});
