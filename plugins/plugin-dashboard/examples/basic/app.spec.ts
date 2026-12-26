import 'reflect-metadata';

import { DashboardApp } from '@frontmcp/plugin-dashboard';
import { FrontMcpInstance, LogLevel } from '@frontmcp/sdk';

import { dashboardFor, HelpDeskApp } from './app';

const PROTOCOL_VERSION = '2026-07-28';

describe('the basic example', () => {
  // Made for this run, as you would make yours
  const token = crypto.randomUUID();
  let handle: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    // The example's server as a function from request to response, without a port
    handle = await FrontMcpInstance.createFetchHandler({
      info: { name: 'dashboard-example', version: '1.0.0' },
      apps: [HelpDeskApp, DashboardApp],
      plugins: [dashboardFor(token)],
      auth: { mode: 'public' },
      logging: { level: LogLevel.Off },
    });
  });

  /** Calls a tool at the dashboard's MCP endpoint, as its page does. */
  function callDashboard(name: string, headers: Record<string, string>) {
    const _meta = {
      'io.modelcontextprotocol/protocolVersion': PROTOCOL_VERSION,
      'io.modelcontextprotocol/clientInfo': { name: 'dashboard-spec', version: '1.0.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    return handle(
      new Request('http://127.0.0.1/dashboard', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': PROTOCOL_VERSION,
          'mcp-method': 'tools/call',
          'mcp-name': name,
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: {}, _meta },
        }),
      }),
    );
  }

  it('shows the tools of the server to a caller with the token', async () => {
    const response = await callDashboard('dashboard.graph', { authorization: `Bearer ${token}` });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain('search_tickets');
  });

  it('answers 401 without the token, to the page and to a call', async () => {
    const page = await handle(new Request('http://127.0.0.1/dashboard'));
    const call = await callDashboard('dashboard.graph', {});

    expect([page.status, call.status]).toEqual([401, 401]);
  });

  it('does not start without a token', () => {
    expect(() => dashboardFor(undefined)).toThrow('Set DASHBOARD_TOKEN');
  });
});
