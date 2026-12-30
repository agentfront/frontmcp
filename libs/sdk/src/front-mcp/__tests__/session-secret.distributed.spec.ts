/** Outside production a distributed deployment encrypts session ids with MCP_SESSION_SECRET too. */
import 'reflect-metadata';

import { resetRuntimeContext } from '@frontmcp/utils';

import { App, LogLevel, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../front-mcp';
import { checkNodeSessionSecret, checkSessionSecret } from '../session-secret.check';

type ServerConfig = Parameters<typeof checkSessionSecret>[0];

@App({ id: 'desk', name: 'Desk' })
class DeskApp {}

const config: FrontMcpConfigInput = {
  info: { name: 'distributed-server', version: '1.0.0' },
  apps: [DeskApp],
  logging: { level: LogLevel.Off, enableConsole: false },
  auth: { mode: 'public' },
};

describe('a distributed deployment outside production, without MCP_SESSION_SECRET', () => {
  const saved = { mode: process.env['FRONTMCP_DEPLOYMENT_MODE'], secret: process.env['MCP_SESSION_SECRET'] };

  beforeAll(() => {
    process.env['FRONTMCP_DEPLOYMENT_MODE'] = 'distributed';
    delete process.env['MCP_SESSION_SECRET'];
    resetRuntimeContext();
  });

  afterAll(() => {
    if (saved.mode === undefined) delete process.env['FRONTMCP_DEPLOYMENT_MODE'];
    else process.env['FRONTMCP_DEPLOYMENT_MODE'] = saved.mode;
    if (saved.secret !== undefined) process.env['MCP_SESSION_SECRET'] = saved.secret;
    resetRuntimeContext();
  });

  it('serves an older client that needs no session', async () => {
    const handler = await FrontMcpInstance.createFetchHandler(config);
    const response = await handler(
      new Request('https://desk.example.com/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'older', version: '1.0.0' } },
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBeNull();
  });

  it('starts with sessions as before, and reports that they need the secret', () => {
    const withoutSessions = { transport: { protocol: 'stateless-api' } } as ServerConfig;

    expect(checkSessionSecret({} as ServerConfig, 'legacy')).toBe(true);
    expect(checkNodeSessionSecret(withoutSessions)).toBe(false);
  });
});
