// A host stops as soon as nothing is left to answer, not only when the time it gives to requests in flight is over (#712).
import * as http from 'node:http';
import * as http2 from 'node:http2';
import * as https from 'node:https';
import * as net from 'node:net';
import { networkInterfaces } from 'node:os';
import * as tls from 'node:tls';

import { sdkHttpHandler } from '../../sdk-http-handler';
import { HttpListener } from '../host-adapter.shared';
import { NodeHttpHostAdapter } from '../node-http.host.adapter';

/** What the stops here give to requests in flight, and what a stop that waits for none stays under on a slow machine. */
const DRAIN_MS = 20_000;
const SOON_MS = 8_000;
/** Longer than the server goes between two looks at its connections. */
const LATER_MS = 700;
/** More than the buffers of the system take, so most of it waits in the server until the client reads. */
const LARGE = 'x'.repeat(8 * 1024 * 1024);
/** A listener on 127.0.0.1 listens on `::1` too, where the machine has it. */
const ifIpv6 = Object.values(networkInterfaces()).some((all) => all?.some(({ address }) => address === '::1'))
  ? it
  : it.skip;

const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A connection of a client that keeps it open, and what it received; `ended` once the server closed it. */
interface Client {
  socket: net.Socket;
  received(): string;
  ended: Promise<void>;
}

function clientOn(socket: net.Socket): Client {
  let received = '';
  socket.setEncoding('utf8').on('data', (chunk: string) => (received += chunk));
  // A connection the server resets has ended too.
  socket.on('error', () => undefined);
  return {
    socket,
    received: () => received,
    ended: new Promise((resolve) => socket.once('close', () => resolve())),
  };
}

const listenerOf = (host: NodeHttpHostAdapter): { server: net.Server; partner: net.Server } =>
  (host as unknown as { listener: { server: net.Server; partner: net.Server } }).listener;
const serverOf = (host: NodeHttpHostAdapter): net.Server => listenerOf(host).server;
const portOf = (host: NodeHttpHostAdapter): number => (serverOf(host).address() as net.AddressInfo).port;
const get = (host: NodeHttpHostAdapter, path: string): string =>
  `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${portOf(host)}\r\n\r\n`;

/** Connects to `host`; resolves once the server has the connection. */
async function connected(host: NodeHttpHostAdapter): Promise<Client> {
  const accepted = new Promise((resolve) => serverOf(host).once('connection', resolve));
  const client = clientOn(net.connect(portOf(host), '127.0.0.1'));
  await accepted;
  return client;
}

/** How long `stop` takes, in milliseconds. */
async function timeOf(stop: Promise<void>): Promise<number> {
  const startedAt = Date.now();
  await stop;
  return Date.now() - startedAt;
}

describe('a host that stops', () => {
  const hosts: NodeHttpHostAdapter[] = [];
  const clients: Client[] = [];
  /** Lets `/slow` answer. */
  let release: () => void;
  /** Resolves once a request reached `/slow`. */
  let arrived: Promise<void>;

  beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    for (const { socket } of clients.splice(0)) socket.destroy();
    await Promise.all(hosts.splice(0).map((host) => host.stop(0)));
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  async function started(): Promise<NodeHttpHostAdapter> {
    const host = new NodeHttpHostAdapter();
    const released = new Promise<void>((resolve) => (release = resolve));
    let arrive: () => void;
    arrived = new Promise((resolve) => (arrive = resolve));
    const slow = sdkHttpHandler(async (_req: unknown, res: { json(body: unknown): void }) => {
      arrive();
      await released;
      res.json({ answered: true });
    });
    const stream = sdkHttpHandler(async (_req: unknown, res: { write(chunk: string): void }) => {
      res.write('first;');
      arrive();
      await released;
      res.write('second;');
    });
    const large = sdkHttpHandler(async (_req: unknown, res: { json(body: unknown): void }) => {
      arrive();
      await released;
      res.json({ text: LARGE });
    });
    host.registerRoute('GET', '/slow', slow as never);
    host.registerRoute('GET', '/large', large as never);
    host.registerRoute('GET', '/stream', stream as never);
    await host.start(0, '127.0.0.1');
    hosts.push(host);
    return host;
  }

  async function clientOf(host: NodeHttpHostAdapter): Promise<Client> {
    const client = await connected(host);
    clients.push(client);
    return client;
  }

  it('does not wait for a connection that never sent a request', async () => {
    const host = await started();
    const spare = await clientOf(host);

    expect(await timeOf(host.stop(DRAIN_MS))).toBeLessThan(SOON_MS);
    await spare.ended;
  }, 30_000);

  ifIpv6(
    'does not wait for one to the other loopback address either',
    async () => {
      const host = await started();
      const accepted = new Promise((resolve) => listenerOf(host).partner.once('connection', resolve));
      const spare = clientOn(net.connect(portOf(host), '::1'));
      clients.push(spare);
      await accepted;

      expect(await timeOf(host.stop(DRAIN_MS))).toBeLessThan(SOON_MS);
      await spare.ended;
    },
    30_000,
  );

  it('answers a request in flight, and does not wait for its keep-alive connection after that', async () => {
    const host = await started();
    const client = await clientOf(host);
    client.socket.write(get(host, '/slow'));
    await arrived;

    const stopped = timeOf(host.stop(DRAIN_MS));
    await later(LATER_MS);
    release();

    expect(await stopped).toBeLessThan(SOON_MS);
    await client.ended;
    expect(client.received()).toContain('{"answered":true}');
  }, 30_000);

  it.each([
    ['ends during the stop', false],
    ['ended just before the stop', true],
  ])(
    'sends all of a large answer that %s to a client that reads it later',
    async (_when, endedBefore) => {
      const host = await started();
      const client = await clientOf(host);
      client.socket.pause();
      client.socket.write(get(host, '/large'));
      await arrived;
      if (endedBefore) {
        release();
        await later(100);
      }

      const stopped = timeOf(host.stop(DRAIN_MS));
      release();
      await later(LATER_MS);
      client.socket.resume();

      expect(await stopped).toBeLessThan(SOON_MS);
      await client.ended;
      const [, body] = client.received().split('\r\n\r\n');
      expect(body.length).toBe(JSON.stringify({ text: LARGE }).length);
    },
    30_000,
  );

  it('answers a request whose second half comes during the stop', async () => {
    const host = await started();
    const client = await clientOf(host);
    const request = get(host, '/slow');
    const read = new Promise((resolve) => setTimeout(resolve, 100));
    client.socket.write(request.slice(0, 20));
    await read;
    release();

    const stopped = timeOf(host.stop(DRAIN_MS));
    await later(LATER_MS);
    client.socket.write(request.slice(20));

    expect(await stopped).toBeLessThan(SOON_MS);
    await client.ended;
    expect(client.received()).toContain('{"answered":true}');
  }, 30_000);

  it('answers a request that came in while the event loop was busy', async () => {
    const host = await started();
    const client = await clientOf(host);
    client.socket.write(get(host, '/slow'));
    await arrived;
    const second = get(host, '/slow');

    const stopped = host.stop(DRAIN_MS);
    await new Promise<void>((resolve) => {
      setImmediate(() => {
        // Past the time of the next look, which finds this connection idle unless it reads the second request first.
        const until = Date.now() + LATER_MS;
        release();
        while (Date.now() < until);
        client.socket.write(second);
        resolve();
      });
    });
    await stopped;

    await client.ended;
    expect(client.received().match(/\{"answered":true\}/g)).toHaveLength(2);
  }, 30_000);

  it('leaves a stream open until the time for requests in flight is over', async () => {
    const host = await started();
    const client = await clientOf(host);
    client.socket.write(get(host, '/stream'));
    await arrived;

    const stopped = timeOf(host.stop(2 * LATER_MS));
    await later(LATER_MS);
    release();

    expect(await stopped).toBeGreaterThanOrEqual(2 * LATER_MS - 50);
    await client.ended;
    expect(client.received()).toContain('first;');
    expect(client.received()).toContain('second;');
  }, 30_000);

  it('looks no more at a connection the client closed', async () => {
    const host = await started();
    const accepted = new Promise<net.Socket>((resolve) => serverOf(host).once('connection', resolve));
    const client = await clientOf(host);
    const socket = await accepted;
    const closed = new Promise((resolve) => socket.once('close', resolve));
    client.socket.destroy();
    await closed;
    let looks = 0;
    Object.defineProperty(socket, 'writableLength', { get: () => (looks += 1) });

    await host.stop(DRAIN_MS);

    expect(looks).toBe(0);
  }, 30_000);

  it('closes a server once, which can listen again right after', async () => {
    const server = http.createServer();
    // The second one is for the other loopback address.
    const listener = new HttpListener(() => (server.listening ? http.createServer() : server), 'test');
    let closed = 0;
    server.on('close', () => (closed += 1));
    const listeners = server.listenerCount('connection');

    for (const times of [1, 2]) {
      expect(await listener.listen(0, '127.0.0.1', () => undefined)).toBe(true);
      await listener.close(DRAIN_MS);
      expect(closed).toBe(times);
      // Nothing of a stop stays on it, and a start adds its three listeners once: one for the open connections, two for their peers
      expect(Object.hasOwn(server, 'closeIdleConnections')).toBe(false);
      expect(server.listenerCount('connection')).toBe(listeners + 3);
    }
    await later(0);
    expect(closed).toBe(2);
  }, 30_000);

  /** Stops an HTTP/2 server while a client keeps a session open, whose request ends after `answerMs`, or never. */
  async function http2Stop(drainMs: number, answerMs?: number): Promise<{ took: number; received: string }> {
    const answer = (_req: http2.Http2ServerRequest, res: http2.Http2ServerResponse): void => {
      res.write('first;');
      if (answerMs !== undefined) setTimeout(() => res.end('last;'), answerMs);
    };
    // As a host passes it that makes its own server; node:http2 has no `closeIdleConnections()` and `closeAllConnections()`.
    const listener = new HttpListener(() => http2.createServer(answer) as never, 'test');
    let port = 0;
    await listener.listen(0, '127.0.0.1', (bound) => (port = Number(bound)));
    const session = http2.connect(`http://127.0.0.1:${port}`).on('error', () => undefined);
    const ended = new Promise((resolve) => session.once('close', resolve));
    let received = '';
    const stream = session.request({ ':path': '/' }).setEncoding('utf8');
    stream.on('data', (chunk: string) => (received += chunk)).on('error', () => undefined);
    await new Promise((resolve) => stream.once('data', resolve));

    const took = await timeOf(listener.close(drainMs));
    await ended;
    return { took, received };
  }

  it('leaves the connections of the next start alone in a look that still waited when the stop ended', async () => {
    const server = http2.createServer((_req, res) => void res.write('first;'));
    // The second one is for the other loopback address.
    const listener = new HttpListener(() => (server.listening ? http2.createServer() : server) as never, 'test');
    let port = 0;
    const listen = () => listener.listen(0, '127.0.0.1', (bound) => (port = Number(bound)));
    await listen();
    const session = http2.connect(`http://127.0.0.1:${port}`).on('error', () => undefined);
    const request = session.request({ ':path': '/' }).on('error', () => undefined);
    await new Promise((resolve) => request.once('data', resolve));

    // In a busy event loop a look can come after the stop has ended. Here it comes when the test calls it.
    const looks: Array<() => void> = [];
    const immediate = jest.spyOn(global, 'setImmediate').mockImplementation(((look: () => void) => {
      looks.push(look);
    }) as never);
    const stopped = listener.close(DRAIN_MS);
    await later(LATER_MS);
    session.destroy();
    await stopped;
    immediate.mockRestore();
    expect(looks.length).toBeGreaterThan(0);

    await listen();
    const accepted = new Promise<net.Socket>((resolve) => server.once('connection', resolve));
    clients.push(clientOn(net.connect(port, '127.0.0.1')));
    const socket = await accepted;
    for (const look of looks) look();
    const { destroyed } = socket;
    await listener.close(0);

    expect(destroyed).toBe(false);
  }, 30_000);

  it('answers a request in flight over HTTP/2, and does not wait for its session after that', async () => {
    const { took, received } = await http2Stop(DRAIN_MS, LATER_MS);

    expect(received).toBe('first;last;');
    expect(took).toBeLessThan(SOON_MS);
  }, 30_000);

  it('ends an HTTP/2 session with an open request once the time for it is over', async () => {
    const { took, received } = await http2Stop(LATER_MS);

    expect(received).toBe('first;');
    expect(took).toBeGreaterThanOrEqual(LATER_MS - 50);
    expect(took).toBeLessThan(SOON_MS);
  }, 30_000);

  it('leaves no timer running', async () => {
    let looks = 0;
    const listener = new HttpListener(() => {
      const server = http.createServer({ connectionsCheckingInterval: 50 });
      const closeIdle = server.closeIdleConnections.bind(server);
      server.closeIdleConnections = () => {
        looks += 1;
        closeIdle();
      };
      // Node reads it each time its own timer looks for requests that stalled.
      Object.defineProperty(server, 'headersTimeout', {
        get: () => {
          looks += 1;
          return 60_000;
        },
      });
      return server;
    }, 'test');
    await listener.listen(0, '127.0.0.1', () => undefined);
    await later(LATER_MS);
    expect(looks).toBeGreaterThan(0);

    await listener.close(DRAIN_MS);
    looks = 0;
    await later(LATER_MS);

    expect(looks).toBe(0);
  }, 30_000);

  it('does not wait for a TLS connection that sent no request, or not even a handshake', async () => {
    // A key both sides know, so the test needs no certificate.
    const psk = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const shared = { ciphers: 'PSK-AES128-GCM-SHA256', maxVersion: 'TLSv1.2' } as const;
    const listener = new HttpListener(
      () => https.createServer({ ...shared, pskCallback: () => psk }, (_req, res) => res.end()),
      'test',
    );
    let port = 0;
    await listener.listen(0, '127.0.0.1', (bound) => (port = Number(bound)));
    const silent = clientOn(net.connect(port, '127.0.0.1'));
    const secure = tls.connect({
      ...shared,
      port,
      host: '127.0.0.1',
      pskCallback: () => ({ psk, identity: 'test' }),
      checkServerIdentity: () => undefined,
    });
    const spare = clientOn(secure);
    clients.push(silent, spare);
    await new Promise((resolve) => secure.once('secureConnect', resolve));

    expect(await timeOf(listener.close(DRAIN_MS))).toBeLessThan(SOON_MS);
    await Promise.all([silent.ended, spare.ended]);
  }, 30_000);
});
