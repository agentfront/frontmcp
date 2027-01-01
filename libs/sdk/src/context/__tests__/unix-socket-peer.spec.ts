import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { cameOverUnixSocket } from '../unix-socket-peer';

describe('cameOverUnixSocket', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-'));
  });

  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  /** What a server that listens on `where` finds for a request, before and after its client closed the connection. */
  async function foundOn(where: http.ServerOptions & { path?: string; port?: number; host?: string }) {
    const found: boolean[] = [];
    let closed: () => void = () => undefined;
    const connectionClosed = new Promise<void>((resolve) => (closed = resolve));
    const server = http.createServer((request) => {
      found.push(cameOverUnixSocket(request));
      request.socket.on('close', () => {
        found.push(cameOverUnixSocket(request));
        closed();
      });
    });
    await new Promise<void>((resolve) => server.listen(where, resolve));
    const address = server.address();
    const target = typeof address === 'string' ? { socketPath: address } : { host: '127.0.0.1', port: address?.port };
    const client = http.get({ ...target, agent: false });
    client.on('error', () => undefined);
    client.on('socket', () => setTimeout(() => client.destroy(), 100));
    await connectionClosed;
    await new Promise((resolve) => server.close(resolve));
    return found;
  }

  it('is true for a request to a server that listens on a socket path', async () => {
    expect(await foundOn({ path: path.join(directory, 's') })).toEqual([true, true]);
  });

  it('is false for a TCP client, also once its connection is closed', async () => {
    expect(await foundOn({ port: 0, host: '127.0.0.1' })).toEqual([false, false]);
  });

  it('is false for a request without a socket of Node.js', () => {
    expect(cameOverUnixSocket(undefined)).toBe(false);
    expect(cameOverUnixSocket({})).toBe(false);
    expect(cameOverUnixSocket({ socket: { remoteAddress: undefined } })).toBe(false);
  });
});
