// CodeCall budgets for anonymous callers of protocol 2026-07-28, which has no sessions: each address has its own count.
import { expect, TestServer } from '@frontmcp/testing';

const PROTOCOL = '2026-07-28';
const ONE_CALL = "const { count } = await callTool('users-list', {});\nreturn count;";

describe('CodeCall budgets for anonymous callers without a session E2E', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-codecall/src/main-budgets.ts',
      project: 'demo-e2e-codecall',
      env: { FRONTMCP_TRUST_PROXY: 'true' },
      startupTimeout: 60000,
    });
  }, 90000);

  afterAll(() => server?.stop());

  async function executeFrom(address: string): Promise<unknown> {
    const name = 'codecall.execute';
    const _meta = {
      'io.modelcontextprotocol/protocolVersion': PROTOCOL,
      'io.modelcontextprotocol/clientInfo': { name: 'codecall-budget-e2e', version: '1.0.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const response = await fetch(server.info.baseUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL,
        'mcp-method': 'tools/call',
        'mcp-name': name,
        'x-forwarded-for': address,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { script: ONE_CALL }, _meta },
      }),
    });
    const { result } = (await response.json()) as { result?: { structuredContent?: unknown } };
    return result?.structuredContent;
  }

  it('counts the calls of one address, and leaves the budget of another one alone', async () => {
    expect(await executeFrom('192.0.2.1')).toMatchObject({ status: 'ok' });
    expect(await executeFrom('192.0.2.1')).toMatchObject({ status: 'denied', findings: [{ rule: 'budget-exceeded' }] });
    expect(await executeFrom('192.0.2.2')).toMatchObject({ status: 'ok' });
  });
});
