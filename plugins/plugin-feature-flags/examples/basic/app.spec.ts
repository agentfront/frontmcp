import 'reflect-metadata';

import { FrontMcpInstance, LogLevel, type DirectMcpServer } from '@frontmcp/sdk';

import { HelpDeskApp } from './app';

function caller(sub: string) {
  return { authContext: { sessionId: `session-${sub}`, user: { sub } } };
}

describe('the basic example', () => {
  let server: DirectMcpServer;

  beforeEach(async () => {
    // The example's app on a server in this process, without a port
    server = await FrontMcpInstance.createDirect({
      info: { name: 'feature-flags-example', version: '1.0.0' },
      apps: [HelpDeskApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterEach(async () => {
    await server.dispose();
  });

  async function toolsOf(options?: ReturnType<typeof caller>) {
    return (await server.listTools(options)).tools.map(({ name }) => name).sort();
  }

  it('lists the gated tool only for a caller whose flag is on', async () => {
    await expect(toolsOf(caller('alice'))).resolves.toEqual(['bulk_export', 'search_tickets']);
    await expect(toolsOf(caller('bob'))).resolves.toEqual(['search_tickets']);
    await expect(toolsOf()).resolves.toEqual(['search_tickets']);
  });

  it('refuses the call of a caller whose flag is off', async () => {
    const alice = await server.callTool('bulk_export', {}, caller('alice'));
    const bob = await server.callTool('bulk_export', {}, caller('bob'));

    expect(alice.structuredContent).toMatchObject({ csv: expect.stringContaining('T-1') });
    expect(bob).toMatchObject({ isError: true, _meta: { code: 'FEATURE_FLAG_DISABLED' } });
  });

  it('answers a tool that asks for a flag by itself', async () => {
    const alice = await server.callTool('search_tickets', { query: 'login' }, caller('alice'));
    const bob = await server.callTool('search_tickets', { query: 'login' }, caller('bob'));

    expect(alice.structuredContent).toMatchObject({ ranking: 'semantic' });
    expect(bob.structuredContent).toMatchObject({ ranking: 'keyword' });
  });
});
