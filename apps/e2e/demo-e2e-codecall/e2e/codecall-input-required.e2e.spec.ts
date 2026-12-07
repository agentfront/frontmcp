/**
 * #1752 over HTTP, protocol 2026-07-28: a CodeCall run a tool's request for user input stops. With no call with effects
 * before it, the client is asked, and its retry with the answer completes the run; after one, the run ends
 * `tool_error` without asking, since a retry would run the script, and that call, again.
 */
import { expect, test } from '@frontmcp/testing';

const PROTOCOL = '2026-07-28';

interface WireAnswer {
  result?: {
    resultType?: string;
    inputRequests?: Record<string, unknown>;
    requestState?: string;
    structuredContent?: { status: string; result?: unknown; error?: { toolName?: string; message?: string } };
  };
}

async function callTool(
  baseUrl: string,
  name: string,
  args: Record<string, unknown>,
  retry?: Record<string, unknown>,
): Promise<WireAnswer> {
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
        ...retry,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': PROTOCOL,
          'io.modelcontextprotocol/clientInfo': { name: 'codecall-input-e2e', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
        },
      },
    }),
  });
  return (await response.json()) as WireAnswer;
}

test.describe('CodeCall and a request for user input E2E (2026-07-28)', () => {
  test.use({ server: 'apps/e2e/demo-e2e-codecall/src/main-input.ts', project: 'demo-e2e-codecall', publicMode: true });

  test('asks the client, and the retry with its answer completes the run', async ({ server }) => {
    const script = `return await callTool('deploys-confirm', {});`;

    const asked = await callTool(server.info.baseUrl, 'codecall.execute', { script });

    expect(asked.result?.resultType).toBe('input_required');
    const [key] = Object.keys(asked.result?.inputRequests ?? {});
    const answered = await callTool(
      server.info.baseUrl,
      'codecall.execute',
      { script },
      {
        inputResponses: { [key]: { action: 'accept', content: { ok: true } } },
        requestState: asked.result?.requestState,
      },
    );
    expect(answered.result?.structuredContent).toMatchObject({ status: 'ok', result: { confirmed: true } });
  });

  test('ends the run tool_error without asking once a call with effects ran, and that call ran once', async ({
    server,
  }) => {
    const marker = `input-e2e-${Date.now()}`;
    const script =
      `await callTool('activities-log', { userId: 'user-4', type: 'note', description: '${marker}' });\n` +
      `return await callTool('deploys-confirm', {});`;

    const stopped = await callTool(server.info.baseUrl, 'codecall.execute', { script });

    expect(stopped.result?.resultType).not.toBe('input_required');
    expect(stopped.result?.structuredContent).toMatchObject({
      status: 'tool_error',
      error: { toolName: 'deploys-confirm' },
    });
    expect(stopped.result?.structuredContent?.error?.message).toContain('"activities-log" already ran');
    const listed = await callTool(server.info.baseUrl, 'codecall.invoke', {
      tool: 'activities-list',
      input: { userId: 'user-4' },
    });
    expect(JSON.stringify(listed.result?.structuredContent).split(marker)).toHaveLength(2);
  });
});
