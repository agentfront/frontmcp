import 'reflect-metadata';

import { FrontMcpInstance, LogLevel, type DirectMcpServer } from '@frontmcp/sdk';

import { ShopApp } from './app';

function caller(sub: string) {
  return { authContext: { sessionId: `session-${sub}`, user: { sub } } };
}

describe('the basic example', () => {
  let server: DirectMcpServer;

  beforeEach(async () => {
    // The example's app on a server in this process, without a port
    server = await FrontMcpInstance.createDirect({
      info: { name: 'cache-example', version: '1.0.0' },
      apps: [ShopApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterEach(async () => {
    await server.dispose();
  });

  it('answers a repeated call from the cache', async () => {
    const first = await server.callTool('get_exchange_rate', { from: 'EUR', to: 'USD' }, caller('alice'));
    const second = await server.callTool('get_exchange_rate', { from: 'EUR', to: 'USD' }, caller('alice'));

    expect(first._meta?.['cache']).toBeUndefined();
    expect(second._meta?.['cache']).toBe('hit');
    expect(second.structuredContent).toEqual(first.structuredContent);
  });

  it('runs the tool again for other arguments', async () => {
    await server.callTool('get_exchange_rate', { from: 'EUR', to: 'USD' }, caller('alice'));
    const other = await server.callTool('get_exchange_rate', { from: 'EUR', to: 'EUR' }, caller('alice'));

    expect(other._meta?.['cache']).toBeUndefined();
    expect(other.structuredContent).toMatchObject({ rate: 1 });
  });

  it('gives no caller the entry of another', async () => {
    await server.callTool('get_my_orders', {}, caller('alice'));
    const alice = await server.callTool('get_my_orders', {}, caller('alice'));
    const bob = await server.callTool('get_my_orders', {}, caller('bob'));

    expect(alice._meta?.['cache']).toBe('hit');
    expect(bob._meta?.['cache']).toBeUndefined();
    expect(bob.structuredContent).toMatchObject({ owner: 'bob' });
  });
});
