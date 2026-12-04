/**
 * E2E: a webhook event reaches `onEvent()` outside any MCP request. `onEvent()` runs in a request context of its own:
 * `this.context` works, its tool calls succeed and share one session, and they run as an anonymous caller, so a tool
 * an anonymous caller is refused stays refused. The server's instructions also name each channel's description.
 */
import { expect, test } from '@frontmcp/testing';

interface IntakeEntry {
  requestId: string;
  sessionId: string;
  traceId: string;
  anonymous: boolean;
  callers: Array<{ sessionId: string; anonymous: boolean; roles: string[] }>;
  closeRefused: boolean;
}

test.describe('Channel onEvent() request context over HTTP', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-channels/src/main.ts',
    project: 'demo-e2e-channels',
    publicMode: true,
  });

  async function postTicket(baseUrl: string, title: string): Promise<Response> {
    return fetch(`${baseUrl}/hooks/tickets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title }),
    });
  }

  async function intakeLog(mcp: { tools: { call(name: string, args: object): Promise<unknown> } }) {
    const result = (await mcp.tools.call('get-ticket-intake-log', {})) as {
      json<T>(): T;
    };
    return result.json<{ entries: IntakeEntry[] }>().entries;
  }

  test('gives a webhook event its own anonymous context, shared by its tool calls', async ({ server, mcp }) => {
    const response = await postTicket(server.info.baseUrl, 'Printer on fire');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, channel: 'ticket-intake' });

    const entries = await intakeLog(mcp);
    const entry = entries[entries.length - 1];

    expect(entry.requestId).toEqual(expect.any(String));
    expect(entry.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(entry.sessionId).toMatch(/^anon:/);
    expect(entry.anonymous).toBe(true);
    expect(entry.callers).toEqual([
      { sessionId: entry.sessionId, anonymous: true, roles: [] },
      { sessionId: entry.sessionId, anonymous: true, roles: [] },
    ]);
  });

  test('refuses a tool an anonymous caller is refused, from onEvent() too', async ({ server, mcp }) => {
    await postTicket(server.info.baseUrl, 'Close me');

    const entries = await intakeLog(mcp);
    expect(entries[entries.length - 1].closeRefused).toBe(true);
    const direct = await mcp.tools.call('close-ticket', {});
    expect(direct).toBeError();
  });

  test('gives each event a context and session of its own', async ({ server, mcp }) => {
    await postTicket(server.info.baseUrl, 'First');
    await postTicket(server.info.baseUrl, 'Second');

    const entries = await intakeLog(mcp);
    const [first, second] = entries.slice(-2);
    expect(second.requestId).not.toBe(first.requestId);
    expect(second.sessionId).not.toBe(first.sessionId);
  });

  test("names each channel's description in the initialize instructions", async ({ server }) => {
    const response = await fetch(`${server.info.baseUrl}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } },
      }),
    });
    const text = await response.text();
    const data = text.trimStart().startsWith('{')
      ? text
      : text
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5))
          .join('');
    const instructions = (JSON.parse(data) as { result: { instructions: string } }).result.instructions;

    expect(instructions).toContain('Events arrive as <channel> tags.');
    expect(instructions).toContain('Channel ticket-intake: New support tickets from the help desk.');
    expect(instructions).toContain('Channel deploy-alerts: CI/CD deployment status notifications.');
  });
});
