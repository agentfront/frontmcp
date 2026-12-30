/**
 * E2E: a caller without sign-in on protocol 2026-07-28, whose client declares the tasks extension as an official client
 * does. It can own no task, so a tool that may run without one answers within the call.
 */
import { expect, test } from '@frontmcp/testing';

const PROTOCOL = '2026-07-28';

async function callTool(baseUrl: string, name: string, args: Record<string, unknown>) {
  const response = await fetch(baseUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL,
      'mcp-method': 'tools/call',
      'mcp-name': name,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': PROTOCOL,
          'io.modelcontextprotocol/clientInfo': { name: 'anonymous', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } },
        },
      },
    }),
  });
  return (await response.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
}

test.describe('a caller without sign-in who declares the tasks extension', () => {
  test.use({ server: 'apps/e2e/demo-e2e-tasks/src/main.ts', project: 'demo-e2e-tasks', publicMode: true });

  test('gets the result of a tool with optional task support within the call', async ({ server }) => {
    const { result, error } = await callTool(server.info.baseUrl, 'read-pages', { pages: 2, pageMs: 10 });

    expect(error).toBeUndefined();
    expect(result).toMatchObject({ resultType: 'complete', structuredContent: { read: 2 } });
  });

  test('is refused a tool that runs only as a task', async ({ server }) => {
    const { error } = await callTool(server.info.baseUrl, 'big-report', {});

    expect(error).toMatchObject({ code: -32602, message: expect.stringContaining('authenticated caller') });
  });
});
