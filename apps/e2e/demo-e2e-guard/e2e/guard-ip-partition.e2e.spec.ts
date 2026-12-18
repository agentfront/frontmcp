/**
 * `partitionBy: 'ip'` keys one IPv4 client the same whether it arrives as `a.b.c.d` or as the IPv4-mapped
 * `::ffff:a.b.c.d` a dual-stack listener reports (#1975). FRONTMCP_TRUST_PROXY lets X-Forwarded-For stand in for clients.
 */
import { expect, test } from '@frontmcp/testing';

interface ToolCallBody {
  result?: { isError?: boolean };
  error?: { code: number };
}

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

/** The JSON-RPC message of a JSON or a single-event SSE response. */
function parseMessage(text: string): ToolCallBody {
  const dataLine = text.split('\n').find((line) => line.startsWith('data:'));
  return JSON.parse(dataLine ? dataLine.slice('data:'.length) : text) as ToolCallBody;
}

async function openSession(baseUrl: string): Promise<string> {
  const response = await fetch(`${baseUrl}/`, {
    method: 'POST',
    headers: MCP_HEADERS,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'ip-partition-e2e', version: '1.0.0' },
      },
    }),
  });
  const sessionId = response.headers.get('mcp-session-id');
  if (!sessionId) throw new Error(`no session: ${response.status} ${await response.text()}`);
  return sessionId;
}

async function callAs(baseUrl: string, sessionId: string, clientIp: string, id: number): Promise<ToolCallBody> {
  const response = await fetch(`${baseUrl}/`, {
    method: 'POST',
    headers: { ...MCP_HEADERS, 'mcp-session-id': sessionId, 'x-forwarded-for': clientIp },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'ip-rate-limited', arguments: { message: `call-${id}` } },
    }),
  });
  return parseMessage(await response.text());
}

function wasRefused(body: ToolCallBody): boolean {
  return body.error !== undefined || body.result?.isError === true;
}

test.describe('Guard rate limit partitioned by client IP', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-guard/src/main.ts',
    project: 'demo-e2e-guard',
    publicMode: true,
    env: { FRONTMCP_TRUST_PROXY: 'true' },
  });

  test('counts an IPv4 client and its IPv4-mapped IPv6 form against one bucket', async ({ server }) => {
    const baseUrl = server.info.baseUrl;
    const sessionId = await openSession(baseUrl);

    const asIpv4 = await callAs(baseUrl, sessionId, '198.51.100.21', 1);
    const asMapped = await callAs(baseUrl, sessionId, '::ffff:198.51.100.21', 2);
    const asMappedUpperCase = await callAs(baseUrl, sessionId, '::FFFF:198.51.100.21', 3);

    expect([wasRefused(asIpv4), wasRefused(asMapped), wasRefused(asMappedUpperCase)]).toEqual([false, false, true]);
  });

  test('counts two spellings of one IPv6 client against one bucket', async ({ server }) => {
    const baseUrl = server.info.baseUrl;
    const sessionId = await openSession(baseUrl);

    const compressed = await callAs(baseUrl, sessionId, '2001:db8::21', 1);
    const expanded = await callAs(baseUrl, sessionId, '2001:0DB8:0:0:0:0:0:21', 2);
    const bracketed = await callAs(baseUrl, sessionId, '[2001:db8::21]', 3);

    expect([wasRefused(compressed), wasRefused(expanded), wasRefused(bracketed)]).toEqual([false, false, true]);
  });

  test('keeps a different client in its own bucket', async ({ server }) => {
    const baseUrl = server.info.baseUrl;
    const sessionId = await openSession(baseUrl);

    await callAs(baseUrl, sessionId, '198.51.100.22', 1);
    await callAs(baseUrl, sessionId, '198.51.100.22', 2);
    const otherClient = await callAs(baseUrl, sessionId, '::ffff:198.51.100.23', 3);

    expect(wasRefused(otherClient)).toBe(false);
  });
});
