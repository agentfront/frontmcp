import 'reflect-metadata';

import { FrontMcpInstance, LogLevel, type DirectMcpServer } from '@frontmcp/sdk';

import { ordersApp } from './app';
import { startOrdersApi } from './orders-api';

function caller(sub: string) {
  return { authContext: { sessionId: `session-${sub}`, user: { sub } } };
}

describe('the basic example', () => {
  const apiKey = crypto.randomUUID();
  let api: Awaited<ReturnType<typeof startOrdersApi>>;
  let server: DirectMcpServer;

  beforeAll(async () => {
    api = await startOrdersApi(apiKey);
    // The example's app on a server in this process, without a port
    server = await FrontMcpInstance.createDirect({
      info: { name: 'openapi-example', version: '1.0.0' },
      apps: [ordersApp(api.url, apiKey)],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await server.dispose();
    await api.close();
  });

  it('has a tool for the operation, without the key in its schema', async () => {
    const { tools } = await server.listTools();

    expect(tools.map(({ name }) => name)).toEqual(['getOrder']);
    expect(Object.keys(tools[0].inputSchema.properties ?? {})).toEqual(['id']);
  });

  it('sends the key of the server and the caller of the request', async () => {
    const alice = await server.callTool('getOrder', { id: 'O-1' }, caller('alice'));
    const bob = await server.callTool('getOrder', { id: 'O-1' }, caller('bob'));

    expect(alice.structuredContent).toMatchObject({ data: { id: 'O-1', status: 'shipped', readBy: 'alice' } });
    expect(bob.structuredContent).toMatchObject({ data: { readBy: 'bob' } });
    expect(JSON.stringify(alice)).not.toContain(apiKey);
  });

  it('does not start without a key', () => {
    expect(() => ordersApp(api.url, undefined)).toThrow('Set ORDERS_API_KEY');
  });
});
