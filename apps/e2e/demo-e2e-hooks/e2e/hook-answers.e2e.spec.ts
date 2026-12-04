/**
 * E2E: hooks that answer tool calls, custom flows, and the closing stages of a streamed 2026-07-28 request, with the
 * 1.x defaults (and their one-time warnings) and with the 2.0 behaviors the `future` flags turn on.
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

test.describe('Hook answers E2E with the 1.x defaults', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true });

  test('a hook reads an app provider and answers with a bare value, which arrives with an empty content', async ({
    mcp,
    server,
  }) => {
    const first = await mcp.tools.call('get_ticket', { id: 'T-1' });
    await mcp.tools.call('get_ticket', { id: 'T-1' });

    expect(first.raw.content).toEqual([]);
    expect(first.raw.structuredContent).toBeUndefined();
    expect((first.raw as Record<string, unknown>)['status']).toBe('open');
    const logs = await logsWith(server, 'finalizeHookAnswers');
    expect(countOf(logs, 'A hook answered tool "get_ticket"')).toBe(1);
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

  test('the closing stage of a streamed 2026-07-28 call runs before the tool, with a warning', async ({
    mcp,
    server,
  }) => {
    const streamed = await streamedCall(server.info.baseUrl, 'export_tickets');
    const ran = (await mcp.tools.call('get_close_log', {})).json<{ ran: string[] }>().ran;

    expect(streamed.contentType).toContain('text/event-stream');
    expect(streamed.text).toContain('"exported":true');
    expect(ran).toEqual(['http:finalize', 'tool:start', 'tool:end']);
    expect(countOf(await logsWith(server, 'finalizeAfterStream'), 'finalizeAfterStream')).toBe(1);
  });

  test('a flow named tools:list-tools replaces the built-in one, with a warning', async ({ mcp, server }) => {
    const result = await mcp.tools.call('replace_tools_list', {});

    expect(result).toBeSuccessful();
    expect((await mcp.tools.list()).map((tool) => tool.name)).toEqual(['fixed']);
    expect(await logsWith(server, 'uniqueFlowNames')).toContain(
      'Flow "tools:list-tools" registered by FixedToolsListFlow',
    );
  });
});

test.describe('Hook answers E2E with the 2.0 behaviors turned on', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true, env: { HOOK_ANSWERS_FUTURE: '1' } });

  test("a hook's bare value is finalized as the tool's output", async ({ mcp, server }) => {
    const result = await mcp.tools.call('get_ticket', { id: 'T-1' });

    expect(result).toBeSuccessful();
    expect(result.raw.structuredContent).toEqual({ id: 'T-1', status: 'open' });
    expect(result.raw.content).toEqual([{ type: 'text', text: JSON.stringify({ id: 'T-1', status: 'open' }) }]);
    expect(server.getLogs().join('\n')).not.toContain('finalizeHookAnswers');
  });

  test('the closing stage of a streamed 2026-07-28 call runs after the tool', async ({ mcp, server }) => {
    const streamed = await streamedCall(server.info.baseUrl, 'export_tickets');
    const ran = (await mcp.tools.call('get_close_log', {})).json<{ ran: string[] }>().ran;

    expect(streamed.text).toContain('"exported":true');
    expect(ran).toEqual(['tool:start', 'tool:end', 'http:finalize']);
  });

  test('a flow named tools:list-tools is refused, and tools/list is unchanged', async ({ mcp }) => {
    const result = await mcp.tools.call('replace_tools_list', {});

    expect(result).toBeError();
    expect((await mcp.tools.list()).map((tool) => tool.name)).toContain('get_ticket');
  });
});
