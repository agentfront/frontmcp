/**
 * E2E: a tool of an agent's that calls a tool of the scope the agent is registered in runs the tool the agent's model
 * is offered under that name (here the `get_order` offered to agents, not the MCP-only one of another app), also by
 * its full name, and is refused a tool of that name the model is not offered.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Agent parent-tool dispatch E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-agents/src/main.ts',
    project: 'demo-e2e-agents',
    publicMode: true,
  });

  const answerOf = (text: string | undefined) => JSON.parse(text ?? '{}');

  test('runs the get_order the model is offered, by its bare name', async ({ mcp }) => {
    const result = await mcp.tools.call('invoke_order-relay', {});

    expect(result).toBeSuccessful();
    expect(answerOf(result.text())).toEqual({ reached: 'get_order', result: { from: 'orders-agent' } });
  });

  test('runs it by its full name', async ({ mcp }) => {
    const result = await mcp.tools.call('invoke_order-relay-qualified', {});

    expect(answerOf(result.text())).toEqual({ reached: 'orders-agent.get_order', result: { from: 'orders-agent' } });
  });

  test('refuses the get_order agents are not offered', async ({ mcp }) => {
    const result = await mcp.tools.call('invoke_order-relay-excluded', {});

    expect(answerOf(result.text())).toEqual({ refused: 'orders-desk.get_order', code: 'TOOL_NOT_FOUND' });
  });

  test('lists each app its own get_order: the MCP client sees only the one offered to it', async ({ mcp }) => {
    const names = (await mcp.tools.list()).map((tool) => tool.name);

    expect(names.filter((name) => name.endsWith('get_order'))).toEqual(['get_order']);
  });
});
