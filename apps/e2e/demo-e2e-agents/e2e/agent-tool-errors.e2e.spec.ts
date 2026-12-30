/**
 * E2E: an agent's model reads why a tool refused its arguments, with the issues a direct call is told,
 * not only `Invalid tool input`. The cataloguer agent's mock model sends the ISBN it is given and answers
 * with the tool message it read.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Agent tool errors E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-agents/src/main.ts',
    project: 'demo-e2e-agents',
    publicMode: true,
  });

  test('tells the model which arguments the tool refused', async ({ mcp }) => {
    const result = await mcp.tools.call('invoke_cataloguer-agent', { isbn: '978' });

    expect(result).toBeSuccessful();
    const { error } = JSON.parse(result.json<{ read: string }>().read) as { error: string };
    expect(error).toContain('Invalid tool input');
    expect(error).toContain('isbn');
    expect(error).toContain('13');
  });

  test('hands the model the tool result for arguments the tool takes', async ({ mcp }) => {
    const result = await mcp.tools.call('invoke_cataloguer-agent', { isbn: '9780131103627' });

    expect(result).toBeSuccessful();
    expect(JSON.parse(result.json<{ read: string }>().read)).toMatchObject({ shelved: '9780131103627' });
  });

  test('parses the arguments of a tool an agent runs without the tool flow', async ({ mcp }) => {
    const shelved = await mcp.tools.call('invoke_direct-cataloguer', { isbn: ' 9780131103627 ' });
    const refused = await mcp.tools.call('invoke_direct-cataloguer', { isbn: '978' });

    expect(JSON.parse(shelved.json<{ read: string }>().read)).toMatchObject({ shelved: '9780131103627' });
    expect(refused.json<{ read: string }>().read).toContain('Invalid tool input');
  });

  test('offers a model a tool under a name its provider takes, and runs the tool', async ({ mcp }) => {
    const result = await mcp.tools.call('invoke_stock-agent', {});

    expect(result.json()).toEqual({ offered: 'stock_count', read: '{"copies":3}' });
  });

  test('runs the agent of the app a tool belongs to, when two apps have one id', async ({ mcp }) => {
    const danish = await mcp.tools.call('danish:invoke_greeter', {});
    const greek = await mcp.tools.call('greek:invoke_greeter', {});

    expect([danish.json(), greek.json()]).toEqual([{ greeting: 'hej' }, { greeting: 'geia' }]);
  });
});
