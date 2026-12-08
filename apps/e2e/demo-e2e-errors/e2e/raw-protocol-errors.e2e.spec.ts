/**
 * E2E (#1749): a protocol error a hook or a dependency throws is not one FrontMCP built, so a production server masks
 * it like any internal error: its message and data never reach the client. FrontMCP's own protocol errors keep theirs.
 */
import { expect, test } from '@frontmcp/testing';

const LEAKED = 'hunter2';
const PRODUCTION = { NODE_ENV: 'production', MCP_SESSION_SECRET: 'protocol-leak-e2e-session-secret-0123456789abcdef' };

test.describe('a raw protocol error from a hook on a production server', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-errors/src/main.protocol-leak.ts',
    project: 'demo-e2e-errors',
    publicMode: true,
    env: PRODUCTION,
  });

  test('is masked: no message, no data, a SERVER_ERROR with an error ID', async ({ mcp }) => {
    const result = await mcp.tools.call('get-ticket', { id: 'T-1' });

    expect(JSON.stringify({ raw: result.raw, error: result.error })).not.toContain(LEAKED);
    expect(result).toBeError('SERVER_ERROR');
    expect(result).toHaveTextContent('error ID');
  });

  test("leaves FrontMCP's own protocol errors as they are: an unknown tool is still -32602", async ({ mcp }) => {
    const result = await mcp.tools.call('no-such-tool', {});

    expect(result).toBeError(-32602);
    expect(result).toBeError('TOOL_NOT_FOUND');
  });
});
