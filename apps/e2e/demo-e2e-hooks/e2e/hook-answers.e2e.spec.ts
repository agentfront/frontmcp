/**
 * E2E: hooks that answer tool calls (BC2-011), custom flows (BC2-012), and the closing stages of a streamed
 * 2026-07-28 request (BC2-013), with the 2.0 defaults; and a server that still sets the 1.15 `future` flags, which
 * starts and logs one warning naming each flag's entry.
 */
import { expect, test } from '@frontmcp/testing';

const SERVER = 'apps/e2e/demo-e2e-hooks/src/main.hook-answers.ts';
const PROJECT = 'demo-e2e-hooks';

const countOf = (logs: string, text: string) => logs.split(text).length - 1;

/** The server's logs once they hold `text`: a warning logged during a call can reach the spec after its answer. */
async function logsWith(server: { getLogs(): string[] }, text: string): Promise<string> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const logs = server.getLogs().join('\n');
    if (logs.includes(text)) return logs;
    if (Date.now() > deadline) throw new Error(`The server never logged '${text}'`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A 2026-07-28 `tools/call` that asks for progress, so the server answers with an SSE stream. */
async function streamedCall(baseUrl: string, name: string): Promise<{ contentType: string | null; text: string }> {
  const response = await fetch(baseUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': name,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name,
        arguments: {},
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'hook-answers-e2e', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
          progressToken: 'export-1',
        },
      },
    }),
  });
  return { contentType: response.headers.get('content-type'), text: await response.text() };
}

test.describe('Hook answers E2E with the 2.0 defaults', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true });

  test("a hook reads an app provider and answers with a bare value, finalized as the tool's output", async ({
    mcp,
    server,
  }) => {
    const result = await mcp.tools.call('get_ticket', { id: 'T-1' });

    expect(result).toBeSuccessful();
    expect(result.raw.structuredContent).toEqual({ id: 'T-1', status: 'open' });
    expect(result.raw.content).toEqual([{ type: 'text', text: JSON.stringify({ id: 'T-1', status: 'open' }) }]);
    expect(server.getLogs().join('\n')).not.toContain('finalizeHookAnswers');
  });

  test('a call no hook answers runs the tool', async ({ mcp }) => {
    const result = await mcp.tools.call('get_ticket', { id: 'T-9' });

    expect(result).toBeSuccessful();
    expect(result.json()).toEqual({ id: 'T-9', status: 'from-execute' });
  });

  test('an Around hook that skips the tool answers with the output it sets', async ({ mcp }) => {
    const result = await mcp.tools.call('ticket_status', {});

    expect(result).toBeSuccessful();
    expect(result.text()).toBe('open (cached)');
  });

  test('a custom flow without outputSchema answers with its value', async ({ mcp }) => {
    const result = await mcp.tools.call('run_untyped_flow', {});

    expect(result).toBeSuccessful();
    expect(result.json()).toEqual({ answer: { ticket: 'T-1', status: 'open' } });
  });

  test('the closing stage of a streamed 2026-07-28 call runs after the tool', async ({ mcp, server }) => {
    const streamed = await streamedCall(server.info.baseUrl, 'export_tickets');
    const ran = (await mcp.tools.call('get_close_log', {})).json<{ ran: string[] }>().ran;

    expect(streamed.contentType).toContain('text/event-stream');
    expect(streamed.text).toContain('"exported":true');
    expect(ran).toEqual(['tool:start', 'tool:end', 'http:finalize']);
  });

  test('a flow named tools:list-tools is refused, and tools/list is unchanged', async ({ mcp }) => {
    const result = await mcp.tools.call('replace_tools_list', {});

    expect(result).toBeError();
    expect((await mcp.tools.list()).map((tool) => tool.name)).toContain('get_ticket');
  });
});

test.describe('Hook answers E2E with the removed 1.15 future flags still set', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true, env: { HOOK_ANSWERS_REMOVED_FLAGS: '1' } });

  test('starts, logs one warning naming the entry of each flag, and keeps the 2.0 behaviour', async ({
    mcp,
    server,
  }) => {
    const result = await mcp.tools.call('get_ticket', { id: 'T-1' });
    const logs = await logsWith(server, 'future.finalizeAfterStream is no longer an option');

    expect(result.raw.structuredContent).toEqual({ id: 'T-1', status: 'open' });
    expect(countOf(logs, 'future.finalizeHookAnswers is no longer an option')).toBe(1);
    expect(countOf(logs, 'future.uniqueFlowNames is no longer an option')).toBe(1);
    expect(logs).toContain('BREAKING_CHANGES.v2.md#bc2-011-a-hooks-answer-to-a-tool-call-is-the-tools-output');
    expect(logs).toContain('BREAKING_CHANGES.v2.md#bc2-012-a-flow-name-another-class-registered-is-refused');
    expect(logs).toContain('BREAKING_CHANGES.v2.md#bc2-013-a-streamed-2026-07-28-request-closes-once-its-stream-ends');
    expect(await mcp.tools.call('replace_tools_list', {})).toBeError();
  });
});
