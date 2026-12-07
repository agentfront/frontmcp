/**
 * E2E: Remember semantic recall (#1636). With `semantic`, `search_memories` finds the caller's values by meaning,
 * closest first, and never another session's.
 */
import { expect, test } from '@frontmcp/testing';

interface SearchOutput {
  results: Array<{ key: string; value: unknown; score: number }>;
  untrusted: boolean;
}

test.describe('Remember semantic recall E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remember/src/main.semantic.ts',
    project: 'demo-e2e-remember',
    publicMode: true,
  });

  test('finds a remembered value by meaning, closest first', async ({ mcp }) => {
    await mcp.tools.call('llm_remember_this', { key: 'drink', value: 'Prefers espresso, never tea' });
    await mcp.tools.call('llm_remember_this', { key: 'trip', value: 'Flight to Paris in May' });

    const found = await mcp.tools.call('llm_search_memories', { query: 'which coffee, espresso?' });

    expect(found).toBeSuccessful();
    const output = found.json<SearchOutput>();
    expect(output.results.map((result) => result.key)).toEqual(['drink']);
    expect(output.untrusted).toBe(true);
  });

  test("never returns another session's memories", async ({ mcp, server }) => {
    await mcp.tools.call('llm_remember_this', { key: 'pet', value: 'Has a dog' });
    const other = await server.createClient();
    try {
      const found = await other.tools.call('llm_search_memories', { query: 'dog' });

      expect(found.json<SearchOutput>().results).toEqual([]);
    } finally {
      await other.disconnect();
    }
  });
});
