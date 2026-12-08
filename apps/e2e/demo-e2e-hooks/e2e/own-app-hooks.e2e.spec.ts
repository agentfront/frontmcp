/**
 * E2E: an app's plugin hooks see only that app's entries (2.0, BC2-042). Billing's plugin hides billing's
 * `internal_ledger` from `tools/list` but not ops' `internal_health`, and its call hook never runs for a tool name no
 * app has.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Own-app hooks E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-hooks/src/main.own-app-hooks.ts',
    project: 'demo-e2e-hooks',
    publicMode: true,
  });

  test("hides only its own app's tools, and keeps the list's order", async ({ mcp }) => {
    const tools = await mcp.tools.list();

    expect(tools.map((tool) => tool.name)).toEqual(['charge', 'hook-calls', 'internal_health', 'restart']);
  });

  test('runs no app call hook for a tool name no app has', async ({ mcp }) => {
    await mcp.tools.call('no_such_tool', {}).catch(() => undefined);
    await mcp.tools.call('charge', {});
    const result = await mcp.tools.call('hook-calls', {});

    expect(result).toBeSuccessful();
    expect(result.json<{ calledFor: string[] }>().calledFor).toEqual(['charge', 'hook-calls']);
  });
});
