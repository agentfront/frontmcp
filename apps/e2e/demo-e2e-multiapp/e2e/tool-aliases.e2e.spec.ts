/**
 * E2E: `@Tool({ aliases })`.
 *
 * The review app's `review_list` was renamed from `review.list` and keeps that name as an alias. Its other
 * tools are reached by their full names `review.<name>`, so an alias equal to one of those would fail startup.
 * `alias-collision.main.ts` adds a second tool claiming the alias, which fails startup.
 */
import { expect, test, TestServer } from '@frontmcp/testing';

test.describe('Tool aliases E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-multiapp/src/main.ts',
    project: 'demo-e2e-multiapp',
    publicMode: true,
  });

  test('calls review_list by its old dotted name', async ({ mcp }) => {
    const result = await mcp.tools.call('review.list', {});

    expect(result).toBeSuccessful();
    expect(result).toHaveTextContent('PR-17 waits for a second approval');
  });

  test('does not list the alias', async ({ mcp }) => {
    const tools = await mcp.tools.list();

    expect(tools).toContainTool('review_list');
    expect(tools.map((tool) => tool.name)).not.toContain('review.list');
  });

  test('calls another tool of the app by its full name review.queues, not the 1.x review:queues', async ({ mcp }) => {
    const byAlias = await mcp.tools.call('review.list', {});
    const byFullName = await mcp.tools.call('review.queues', {});
    const byOldName = await mcp.tools.call('review:queues', {});

    expect(byAlias).toHaveTextContent('reviews');
    expect(byAlias).not.toHaveTextContent('queues');
    expect(byFullName).toBeSuccessful();
    expect(byFullName).toHaveTextContent('queues');
    expect(byOldName.isError).toBe(true);
  });
});

describe('Tool alias collision E2E', () => {
  it('fails startup when two tools claim one alias', async () => {
    const outcome = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-multiapp/src/alias-collision.main.ts',
      project: 'demo-e2e-multiapp',
      startupTimeout: 60000,
    }).then(
      async (server) => {
        await server.stop();
        return 'started';
      },
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

    expect(outcome).toMatch(
      /alias "review\.list" is declared by both "review\.review_list" and "archive\.archived_reviews"/,
    );
  });
});
