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

  describe('client paths', () => {
    const nameToPath = (name: string) =>
      (new MockCimdServer() as unknown as { nameToPath(name: string): string }).nameToPath(name);
    const previous = (name: string) =>
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');

    it('turns a client name into the same path as before', () => {
      const names = ['My Client', '--a--b--', '  Spaced  ', '---', '', 'a', 'Ünïcode App!', 'a-b_c.d'];
      let state = 0x9e3779b9 | 0;
      const next = () => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state >>> 0;
      };
      const alphabet = ['-', 'a', 'B', ' ', '_', '1', '.'];
      for (let i = 0; i < 4000; i++) {
        let name = '';
        for (let j = next() % 13; j > 0; j--) name += alphabet[next() % alphabet.length];
        names.push(name);
      }
      for (const name of names) expect([name, nameToPath(name)]).toEqual([name, previous(name)]);
    });

    it('takes linear time on a long name', () => {
      const name = `a${'-'.repeat(100_000)}!a`;
      const started = performance.now();
      expect(nameToPath(name)).toBe('a-a');
      expect(nameToPath(`${'-'.repeat(100_000)}x`)).toBe('x');
      expect(performance.now() - started).toBeLessThan(50);
    });
  });
});
