/**
 * E2E: tools/call protocol errors on a 2025-11-25 session (#1704). An unknown tool and a tool hidden from the client
 * get the same JSON-RPC -32602 error, with data.code TOOL_NOT_FOUND; a malformed call is -32602 too; arguments that
 * fail a tool's input schema stay an isError result.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('tools/call protocol errors E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-errors/src/main.ts',
    project: 'demo-e2e-errors',
    publicMode: true,
  });

  test('answers an unknown tool with -32602 and data.code TOOL_NOT_FOUND', async ({ mcp }) => {
    const result = await mcp.tools.call('no-such-tool', {});

    expect(result).toBeError(-32602);
    expect(result).toBeError('TOOL_NOT_FOUND');
    expect(result.error?.data).toMatchObject({ tool: 'no-such-tool', errorId: expect.any(String) });
    expect(result).toHaveTextContent('Tool "no-such-tool" not found');
  });

  test('answers an internal tool as an unknown one, so its existence does not leak', async ({ mcp }) => {
    const tools = await mcp.tools.list();
    const result = await mcp.tools.call('purge-cache', {});

    expect(tools).not.toContainTool('purge-cache');
    expect(result).toBeError(-32602);
    expect(result).toBeError('TOOL_NOT_FOUND');
    expect(result.error?.data).toMatchObject({ tool: 'purge-cache' });
  });

  test("answers a malformed tools/call on a 2025-era session with the MCP SDK's -32602, without data", async ({
    mcp,
  }) => {
    const response = await mcp.raw.request({
      jsonrpc: '2.0',
      id: 'malformed-1',
      method: 'tools/call',
      params: { name: 'successful-tool', arguments: 'not an object' },
    });

    const error = (response as { error?: { code: number; message: string; data?: unknown } }).error;
    expect(error?.code).toBe(-32602);
    expect(error?.message).toContain('Invalid tools/call request: ');
    expect(error?.data).toBeUndefined();
  });

  test("keeps arguments that fail a tool's input schema an isError result", async ({ mcp }) => {
    const result = await mcp.tools.call('throw-validation-error', { value: 42 });

    expect(result.error).toBeUndefined();
    expect(result).toBeError('INVALID_INPUT');
  });
});
