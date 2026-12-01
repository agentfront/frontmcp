import 'reflect-metadata';

import * as http from 'node:http';

import { App, FrontMcpInstance, hostKit, HostServerAdapter } from '@frontmcp/sdk';

import { DEFAULT_EXPRESS_BODY_LIMIT, expressHost, ExpressHostAdapter, UserContentListener } from '../index';

@App({ id: 'empty', name: 'Empty' })
class EmptyApp {}

async function serve(listener: http.RequestListener, request: (port: number) => Promise<Response>) {
  const server = http.createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await request((server.address() as { port: number }).port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('@frontmcp/host-express', () => {
  it("re-exports the SDK's Express host and user-content listener", () => {
    const sdkExpressHost = hostKit().loadExpressHost();

    expect(ExpressHostAdapter).toBe(sdkExpressHost.ExpressHostAdapter);
    expect(UserContentListener).toBe(sdkExpressHost.UserContentListener);
    expect(new ExpressHostAdapter()).toBeInstanceOf(HostServerAdapter);
    expect(DEFAULT_EXPRESS_BODY_LIMIT).toBe('4mb');
  });

  describe('expressHost()', () => {
    const handlerOf = (hostFactory: ReturnType<typeof expressHost>) =>
      FrontMcpInstance.createHandler({
        info: { name: 'host-express', version: '1.0.0' },
        apps: [EmptyApp],
        http: { hostFactory, cors: { origin: ['https://app.example'] } },
      }) as Promise<http.RequestListener & { use?: unknown }>;

    it('serves the server on the Express host with the options the SDK resolves', async () => {
      const handler = await handlerOf(expressHost());

      expect(typeof handler.use).toBe('function');
      const response = await serve(handler, (port) =>
        fetch(`http://127.0.0.1:${port}/health`, { headers: { origin: 'https://app.example' } }),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example');
    });

    it('puts its options over the resolved ones', async () => {
      const handler = await handlerOf(expressHost({ bodyLimit: 16 }));

      const response = await serve(handler, (port) =>
        fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        }),
      );
      expect(response.status).toBe(413);
    });
  });
});
