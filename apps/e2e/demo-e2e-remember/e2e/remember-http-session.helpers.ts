/**
 * Raw HTTP helpers for the Remember session-end specs: they send `initialize` with a chosen
 * `mcp-session-id` and end a session with DELETE, which the test client does not expose.
 */
const JSON_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};

function parseBody(text: string): Record<string, unknown> {
  const data = text.match(/^data: (.+)$/m);
  try {
    return JSON.parse(data ? data[1] : text) as Record<string, unknown>;
  } catch {
    return { raw: text };
  }
}

/** `initialize`, presenting `sessionId` when given; resolves with the session id the server answered with. */
export async function initialize(baseUrl: string, sessionId?: string): Promise<{ status: number; sessionId: string }> {
  const response = await fetch(`${baseUrl}/`, {
    method: 'POST',
    headers: { ...JSON_HEADERS, ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'session-end', version: '1.0.0' },
      },
    }),
  });
  await response.text();
  const answered = response.headers.get('mcp-session-id') ?? '';
  if (response.status === 200) {
    await fetch(`${baseUrl}/`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'mcp-session-id': answered },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }).then((r) => r.text());
  }
  return { status: response.status, sessionId: answered };
}

export async function endSession(baseUrl: string, sessionId: string): Promise<number> {
  const response = await fetch(`${baseUrl}/`, { method: 'DELETE', headers: { 'mcp-session-id': sessionId } });
  await response.text();
  return response.status;
}

/** Calls a tool in the session; resolves with the HTTP status and the tool's structured output. */
export async function callTool(
  baseUrl: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ status: number; output: Record<string, unknown> | undefined }> {
  const response = await fetch(`${baseUrl}/`, {
    method: 'POST',
    headers: { ...JSON_HEADERS, 'mcp-session-id': sessionId },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = parseBody(await response.text());
  const result = body['result'] as { structuredContent?: Record<string, unknown> } | undefined;
  return { status: response.status, output: result?.structuredContent };
}
