import { Server, type AddressInfo } from 'node:net';

import { MockCimdServer } from '../mock-cimd-server';

/** The server's request handler, called without a socket. */
function handlerOf(server: MockCimdServer): (req: unknown, res: unknown) => void {
  const handleRequest = (server as unknown as { handleRequest(req: unknown, res: unknown): void }).handleRequest;
  return handleRequest.bind(server);
}

describe('MockCimdServer', () => {
  it.each([null, undefined, 42, 'text'])('serves a registered invalid document %p without throwing', (document) => {
    const server = new MockCimdServer();
    (server as unknown as { _info: object })._info = { baseUrl: 'http://localhost:0', port: 0 };
    server.registerInvalidDocument('/clients/invalid/metadata.json', document);
    const res = { setHeader: jest.fn(), writeHead: jest.fn(), end: jest.fn() };

    expect(() => handlerOf(server)({ url: '/clients/invalid/metadata.json', method: 'GET' }, res)).not.toThrow();
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Content-Type': 'application/json' }));
    expect(res.end).toHaveBeenCalledWith(JSON.stringify(document));
  });

  it('listens on 127.0.0.1 by default', async () => {
    const listen = jest.spyOn(Server.prototype, 'listen');
    const server = new MockCimdServer();
    try {
      await server.start();
      const listener = listen.mock.instances[0] as unknown as Server;
      expect((listener.address() as AddressInfo).address).toBe('127.0.0.1');
    } finally {
      await server.stop();
      listen.mockRestore();
    }
  });
});
