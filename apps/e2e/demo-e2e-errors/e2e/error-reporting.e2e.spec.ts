/**
 * E2E: what a client reads of a failure.
 *
 * - A tool's `this.fail(error)` reaches the `catch` around `this.callTool()` as a `CalledToolError` that names the
 *   called tool and carries its error; uncaught, it answers `CALLED_TOOL_FAILED`, and a signal the client must handle
 *   (credentials required) passes through nested calls unwrapped.
 * - A public error reads the same from a tool, a resource and a prompt, and an internal error's text carries
 *   no stack of the error it wraps.
 * - A resource error with its own JSON-RPC code names the error in `data.code` too.
 */
import { expect, McpTestClient, test } from '@frontmcp/testing';

import { CONNECT_PAGE } from '../src/apps/errors/tools/report-failure.tool';

const ELICITATION_OFF = 'Elicitation is disabled on this server.';

test.describe('Error reporting E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-errors/src/main.ts',
    project: 'demo-e2e-errors',
    publicMode: true,
  });

  test("hands the catch around this.callTool() a CalledToolError with the called tool's error", async ({ mcp }) => {
    const result = await mcp.tools.call('summarize-ticket', { id: 'T-9' });

    expect(result).toBeSuccessful();
    expect(result.json()).toEqual({
      caught: true,
      code: 'CALLED_TOOL_FAILED',
      message: `Tool "get-ticket" failed: There's no ticket T-9.`,
      innerCode: 'NO_TICKET',
      innerTool: 'get-ticket',
      causeMessage: "There's no ticket T-9.",
    });
  });

  test('answers an uncaught this.callTool() failure as CALLED_TOOL_FAILED, naming the called tool', async ({ mcp }) => {
    const result = await mcp.tools.call('relay-call', { tool: 'get-ticket', args: { id: 'T-9' } });

    expect(result).toBeError('CALLED_TOOL_FAILED');
    expect(result.text()).toBe(`Tool "get-ticket" failed: There's no ticket T-9.`);
    expect(result.raw._meta).toMatchObject({ innerCode: 'NO_TICKET', innerTool: 'get-ticket' });
  });

  test("names the called tool's internal error code, with its message outside production only", async ({ mcp }) => {
    const result = await mcp.tools.call('relay-call', { tool: 'lookup-orders', args: {} });

    expect(result).toBeError('CALLED_TOOL_FAILED');
    expect(result.raw._meta).toMatchObject({ innerCode: 'TOOL_EXECUTION_ERROR', innerTool: 'lookup-orders' });
    // Outside production: the called tool's message, then the line saying production masks it
    expect(result.text()).toContain('the orders backend is down');
    expect(result.text()).toContain('production masks this message');
  });

  test('wraps an unknown tool called with this.callTool() as TOOL_NOT_FOUND', async ({ mcp }) => {
    const result = await mcp.tools.call('relay-call', { tool: 'no-such-tool', args: {} });

    expect(result).toBeError('CALLED_TOOL_FAILED');
    expect(result.raw._meta).toMatchObject({ innerCode: 'TOOL_NOT_FOUND', innerTool: 'no-such-tool' });
  });

  test('passes a credentials signal through two levels of this.callTool() unwrapped', async ({ mcp }) => {
    const result = await mcp.tools.call('relay-call', {
      tool: 'relay-call',
      args: { tool: 'report-failure', args: { how: 'need-credentials' } },
    });

    expect(result).toBeError('TOOL_CREDENTIALS_REQUIRED');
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

  test('never asks a URL-mode client to open a connect page on a server without elicitation', async ({ server }) => {
    const client = await McpTestClient.create({ baseUrl: server.info.baseUrl, transport: 'streamable-http' })
      .withCapabilities({ elicitation: { form: {}, url: {} } })
      .buildAndConnect();
    try {
      const result = await client.tools.call('report-failure', { how: 'need-connect-page' });

      expect(result).toBeError('TOOL_CREDENTIALS_REQUIRED');
      expect(result.raw._meta).toMatchObject({ authUrl: CONNECT_PAGE });
      expect(result.text()).toContain(CONNECT_PAGE);
    } finally {
      await client.disconnect();
    }
  });

  test('names a resource error with its own JSON-RPC code in data.code', async ({ mcp }) => {
    const result = await mcp.resources.read('errors://missing');

    expect(result.isError).toBe(true);
    expect(result.error?.code).toBe(-32002);
    expect(result.error?.data).toMatchObject({ code: 'RESOURCE_NOT_FOUND', uri: 'errors://missing' });
  });
});
