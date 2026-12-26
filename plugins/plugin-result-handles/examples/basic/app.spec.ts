import 'reflect-metadata';

import { FrontMcpInstance, LogLevel, type DirectMcpServer } from '@frontmcp/sdk';

import { OrdersApp } from './app';

function caller(sub: string) {
  return { authContext: { sessionId: `session-${sub}`, user: { sub } } };
}

describe('the basic example', () => {
  let server: DirectMcpServer;

  beforeEach(async () => {
    // The example's app on a server in this process, without a port
    server = await FrontMcpInstance.createDirect({
      info: { name: 'result-handles-example', version: '1.0.0' },
      apps: [OrdersApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterEach(async () => {
    await server.dispose();
  });

  /** The handle `sub` gets in place of the whole answer. */
  async function handleOf(sub: string) {
    const { structuredContent } = await server.callTool('export_my_orders', {}, caller(sub));
    expect(structuredContent).toMatchObject({ preview: { owner: sub, orders: [{ id: 0 }, { id: 1 }] } });
    return structuredContent?.['handle'];
  }

  it('answers with a preview and a handle, which result_query reads', async () => {
    const query = {
      handle: await handleOf('alice'),
      path: 'orders',
      where: [{ field: 'status', op: 'eq', value: 'open' }],
      limit: 3,
      fields: ['id'],
    };
    const { structuredContent } = await server.callTool('result_query', query, caller('alice'));

    expect(structuredContent).toMatchObject({ value: [{ id: 0 }, { id: 2 }, { id: 4 }], total: 250 });
  });

  it('gives no caller the answer of another', async () => {
    const handle = await handleOf('alice');
    const bob = await server.callTool('result_query', { handle, path: 'orders' }, caller('bob'));

    expect(bob).toMatchObject({ isError: true, _meta: { code: 'RESULT_HANDLE_NOT_FOUND' } });
  });
});
