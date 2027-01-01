// The address of a connection's peer is taken when the server accepts the connection, and kept with it.
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { duplexPair } from 'node:stream';

import { peerAddressOf } from '../../../context/connection-peer';
import { keepPeerAddress, keepPeerAddresses } from '../connection-peers';

const servers: http.Server[] = [];
/** The address found for each request once its client has gone. */
let found: Array<string | undefined>;

let warnings: jest.SpyInstance;

beforeEach(() => {
  found = [];
  warnings = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  warnings.mockRestore();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** A server whose requests are answered, or left until their client closes the connection. */
async function listening(
  where: net.ListenOptions,
  onRequest: (request: http.IncomingMessage) => void = () => undefined,
) {
  const server = http.createServer((request, response) => {
    onRequest(request);
    request.socket.on('close', () => found.push(peerAddressOf(request)));
    if (request.url === '/answered') response.end('ok');
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(where, resolve));
  return server;
}

const portOf = (server: http.Server) => (server.address() as net.AddressInfo).port;

async function requestAndLeave(server: http.Server): Promise<void> {
  const before = found.length;
  const client = net.connect(portOf(server), '127.0.0.1');
  client.on('error', () => undefined);
  client.write('GET / HTTP/1.1\r\nhost: localhost\r\n\r\n', () => setTimeout(() => client.destroy(), 20));
  while (found.length === before) await new Promise((resolve) => setTimeout(resolve, 5));
}

/** The status `server` answers over `connection`, or 0 when it closed the connection without one. */
function statusOver(connection: NodeJS.ReadWriteStream): Promise<number> {
  return new Promise((resolve) => {
    let answer = '';
    connection.on('data', (chunk) => (answer += String(chunk)));
    connection.on('error', () => undefined);
    const end = () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(answer)?.[1] ?? 0));
    connection.on('end', end).on('close', end);
    connection.write('GET /answered HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n');
  });
}

/** The connections of `server` report no address from the start, as one its peer has already closed. */
const withoutAddresses = (server: http.Server) =>
  server.prependListener('connection', (socket) =>
    Object.defineProperty(socket, 'remoteAddress', { value: undefined }),
  );

describe('keepPeerAddresses', () => {
  it('knows the address of a request whose client has gone', async () => {
    const server = await listening({ port: 0, host: '127.0.0.1' });
    keepPeerAddresses(server);
    await requestAndLeave(server);
    expect(found).toEqual(['127.0.0.1']);
  });

  it('listens to a server once', () => {
    const server = http.createServer();
    keepPeerAddresses(server);
    const watched = server.listenerCount('connection');
    keepPeerAddresses(server);
    expect(server.listenerCount('connection')).toBe(watched);
  });

  it('closes a TCP connection that has no address when it is accepted, and handles no request of it', async () => {
    const requests: unknown[] = [];
    const server = await listening({ port: 0, host: '127.0.0.1' }, (request) => requests.push(request.url));
    withoutAddresses(server);
    keepPeerAddresses(server);

    expect(await statusOver(net.connect(portOf(server), '127.0.0.1'))).toBe(0);
    expect(await statusOver(net.connect(portOf(server), '127.0.0.1'))).toBe(0);
    expect(requests).toEqual([]);
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(warnings).toHaveBeenCalledWith(expect.stringContaining('without a client address'));
  });

  it('serves such a connection on a runtime with a node:net of its own', async () => {
    const versions = Object.getOwnPropertyDescriptor(process, 'versions') as PropertyDescriptor;
    Object.defineProperty(process, 'versions', { ...versions, value: { ...process.versions, webcontainer: '1' } });
    try {
      const server = await listening({ port: 0, host: '127.0.0.1' });
      withoutAddresses(server);
      keepPeerAddresses(server);
      expect(await statusOver(net.connect(portOf(server), '127.0.0.1'))).toBe(200);
    } finally {
      Object.defineProperty(process, 'versions', versions);
    }
  });

  it('serves the connections of a Unix socket, which have no address', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'peers-'));
    try {
      const socketPath = path.join(directory, 's');
      keepPeerAddresses(await listening({ path: socketPath }));
      expect(await statusOver(net.connect(socketPath))).toBe(200);
      expect(await statusOver(net.connect(socketPath))).toBe(200);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('serves the connections of a Unix socket that are handed to a server on a port', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'peers-'));
    const server = await listening({ port: 0, host: '127.0.0.1' });
    keepPeerAddresses(server);
    const front = net.createServer((socket) => server.emit('connection', socket));
    try {
      const socketPath = path.join(directory, 's');
      await new Promise<void>((resolve) => front.listen(socketPath, resolve));
      expect(await statusOver(net.connect(socketPath))).toBe(200);
      expect(await statusOver(net.connect(socketPath))).toBe(200);
      expect(await statusOver(net.connect(portOf(server), '127.0.0.1'))).toBe(200);
      expect(warnings).not.toHaveBeenCalled();
    } finally {
      await new Promise((resolve) => front.close(resolve));
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('serves a stream that its owner hands to the server as a connection', async () => {
    const server = await listening({ port: 0, host: '127.0.0.1' });
    keepPeerAddresses(server);
    const [client, connection] = duplexPair();
    server.emit('connection', connection);
    expect(await statusOver(client)).toBe(200);
  });
});

describe('keepPeerAddress', () => {
  it("keeps the request's address, and watches the server it came from", async () => {
    const server = await listening({ port: 0, host: '127.0.0.1' }, keepPeerAddress);
    const before = server.listenerCount('connection');
    await requestAndLeave(server);
    const watched = server.listenerCount('connection');
    await requestAndLeave(server);
    expect(found).toEqual(['127.0.0.1', '127.0.0.1']);
    expect(watched).toBeGreaterThan(before);
    expect(server.listenerCount('connection')).toBe(watched);
  });

  it('takes a request that comes with no server, as on a serverless platform', () => {
    expect(() => keepPeerAddress({} as http.IncomingMessage)).not.toThrow();
    expect(() => keepPeerAddress({ socket: { remoteAddress: '::1' } } as http.IncomingMessage)).not.toThrow();
  });
});
