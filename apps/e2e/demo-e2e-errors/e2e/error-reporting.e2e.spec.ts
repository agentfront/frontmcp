/**
 * E2E: what a client reads of a failure.
 *
 * - A tool's `this.fail(error)` reaches the `catch` around `this.callTool()` with the error's message.
 * - A public error reads the same from a tool, a resource and a prompt, and an internal error's text carries
 *   no stack of the error it wraps.
 * - A resource error with its own JSON-RPC code names the error in `data.code` too.
 */
import { expect, test } from '@frontmcp/testing';

const ELICITATION_OFF = 'Elicitation is disabled on this server.';

test.describe('Error reporting E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-errors/src/main.ts',
    project: 'demo-e2e-errors',
    publicMode: true,
  });

  test("hands the catch around this.callTool() the called tool's message and error", async ({ mcp }) => {
    const result = await mcp.tools.call('summarize-ticket', { id: 'T-9' });

    expect(result).toBeSuccessful();
    expect(result.json()).toEqual({ caught: true, message: "There's no ticket T-9.", code: 'NO_TICKET' });
  });

  test("answers a tool's public error with its public text, as a resource and a prompt do", async ({ mcp }) => {
    const tool = await mcp.tools.call('confirm-delete', { path: 'notes.txt' });
    const resource = await mcp.resources.read('errors://confirmation');
    const prompt = await mcp.prompts.get('confirm-action', {});

    expect(tool).toBeError();
    expect(tool.text()).toBe(ELICITATION_OFF);
    expect(tool.raw._meta).toMatchObject({ code: 'ELICITATION_DISABLED' });
    expect(resource.isError).toBe(true);
    expect(resource.error?.message).toContain(ELICITATION_OFF);
    expect(prompt.isError).toBe(true);
    expect(prompt.error?.message).toContain(ELICITATION_OFF);
  });

  test("answers a tool's internal error with its own message, without the wrapped error's stack", async ({ mcp }) => {
    const result = await mcp.tools.call('lookup-orders', {});

    expect(result).toBeError();
    // Outside production: the message itself, then the line saying production masks it (#1704)
    expect(result.text().split('\n')[0]).toBe('Tool "lookup-orders" execution failed: the orders backend is down');
    expect(result.text()).toContain('throw a ToolError');
    expect(result.text()).not.toContain('Original error');
  });

  test('names a resource error with its own JSON-RPC code in data.code', async ({ mcp }) => {
    const result = await mcp.resources.read('errors://missing');

    expect(result.isError).toBe(true);
    expect(result.error?.code).toBe(-32002);
    expect(result.error?.data).toMatchObject({ code: 'RESOURCE_NOT_FOUND', uri: 'errors://missing' });
  });
});
