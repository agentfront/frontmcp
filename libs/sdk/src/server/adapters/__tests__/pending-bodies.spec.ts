// `http.maxPendingBodies` and `http.maxConnections`: what a host holds open at once.
import * as http from 'node:http';
import * as net from 'node:net';
import { gzipSync, type Gunzip } from 'node:zlib';

import { sdkHttpHandler } from '../../sdk-http-handler';
import { ExpressHostAdapter } from '../express.host.adapter';
import type { ExpressHostAdapterOptions } from '../host-adapter.shared';
import { NodeHttpHostAdapter } from '../node-http.host.adapter';
import { send } from './node-http.host.parity';

type Host = ExpressHostAdapter | NodeHttpHostAdapter;

const serverOf = (host: Host): http.Server =>
  (host as unknown as { listener: { server: http.Server } }).listener.server;
const portOf = (host: Host): number => (serverOf(host).address() as net.AddressInfo).port;
const JSON_BODY = { 'content-type': 'application/json' };

const echo = sdkHttpHandler(async (req: { body?: unknown }, res: { json(body: unknown): void }) => {
  res.json(req.body ?? null);
});

const HOSTS: Array<[string, (options: ExpressHostAdapterOptions) => Host]> = [
  ['the Express host', (options) => new ExpressHostAdapter(options)],
  ['the node:http host', (options) => new NodeHttpHostAdapter(options, { major: 5 })],
  ['the built-in host', (options) => new NodeHttpHostAdapter(options, { major: 5 }, { native: true })],
];

describe.each(HOSTS)('open requests on %s', (_name, createHost) => {
  let host: Host;

  beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => host.stop(0));
  afterAll(() => jest.restoreAllMocks());

  async function start(options: ExpressHostAdapterOptions): Promise<void> {
    host = createHost(options);
    host.registerRoute('POST', '/mcp', echo as never);
    await host.start(0, '127.0.0.1');
  }

  function openRequest() {
    const outgoing = http.request({
      port: portOf(host),
      host: '127.0.0.1',
      method: 'POST',
      path: '/mcp',
      agent: false,
      headers: { ...JSON_BODY, 'transfer-encoding': 'chunked' },
    });
    const answer = new Promise<http.IncomingMessage>((resolve, reject) => {
      outgoing.on('response', (response) => resolve(response.resume()));
      outgoing.on('error', reject);
    });
    outgoing.write('{"a":');
    return { outgoing, answer };
  }

  const arrivedRequests = (count: number) => {
    let arrived = 0;
    return new Promise<void>((resolve) => {
      serverOf(host).on('request', () => {
        arrived += 1;
        if (arrived === count) resolve();
      });
    });
  };

  it('answers the request that waits longest with 503 when one more body starts to arrive', async () => {
    await start({ maxPendingBodies: 2 });
    const firstTwo = arrivedRequests(2);
    const oldest = openRequest();
    const second = openRequest();
    await firstTwo;

    const complete = await send(portOf(host), { method: 'POST', path: '/mcp', headers: JSON_BODY, body: '{"b":2}' });
    const refused = await oldest.answer;
    second.outgoing.end('1}');

    expect(JSON.parse(complete.body)).toEqual({ b: 2 });
    expect(refused.statusCode).toBe(503);
    expect(refused.headers['retry-after']).toBe('1');
    expect((await second.answer).statusCode).toBe(200);
  });

  describe('an upload behind an open stream of the same connection', () => {
    const FIRST_BYTES = '{"text":"first bytes';

    /** Asks for a stream that stays open, then starts an upload on the same connection without ending it. */
    async function uploadBehindStream(encoding: 'identity' | 'gzip') {
      const stream = sdkHttpHandler(async (_req: unknown, res: http.ServerResponse) => void res.write('open'));
      host.registerRoute('GET', '/stream', stream as never);
      let decoder: Gunzip | undefined;
      const arrived = new Promise<http.IncomingMessage>((resolve) => {
        serverOf(host).prependListener('request', (req) => {
          if (req.method !== 'POST' || decoder) return;
          const pipe = req.pipe.bind(req);
          req.pipe = (to) => pipe((decoder = to as never));
          resolve(req);
        });
      });
      // It reads, or the end of the connection would stay behind the unread stream
      const client = net
        .connect(portOf(host), '127.0.0.1')
        .on('error', () => undefined)
        .resume();
      const head = 'Host: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 1000000\r\n';
      client.write('GET /stream HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
      client.write(`POST /mcp HTTP/1.1\r\n${head}Content-Encoding: ${encoding}\r\n\r\n`);
      client.write(encoding === 'gzip' ? gzipSync(FIRST_BYTES.repeat(100)).subarray(0, -8) : FIRST_BYTES);
      const upload = await arrived;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { client, upload, decoder };
    }

    it.each(['identity', 'gzip'] as const)('is read no longer once it is refused (%s)', async (encoding) => {
      await start({ maxPendingBodies: 1 });
      const { client, upload: refused, decoder } = await uploadBehindStream(encoding);
      const isReading = () => refused.listenerCount('data') > 0;
      expect(isReading()).toBe(true);
      const left = new Promise((resolve) => client.once('close', resolve));

      const later = await send(portOf(host), { method: 'POST', path: '/mcp', headers: JSON_BODY, body: '{"b":2}' });
      const decodedAtRefusal = decoder?.bytesWritten;
      client.write(Buffer.alloc(500_000, 'x'));
      await left;

      expect(later.status).toBe(200);
      expect(refused.destroyed).toBe(true);
      expect(refused.complete).toBe(false);
      if (encoding === 'identity') expect(isReading()).toBe(false);
      expect(decoder?.bytesWritten).toBe(decodedAtRefusal);
    });
  });

  it('cuts off a refused request whose client does not take the answer', async () => {
    await start({ maxPendingBodies: 1 });
    const arrived = new Promise<http.IncomingMessage>((resolve) => serverOf(host).once('request', resolve));
    const stalled = openRequest();
    stalled.answer.catch(() => undefined);
    const refused = await arrived;
    const closed = new Promise((resolve) => refused.once('close', resolve));
    jest.spyOn(refused.socket, 'write').mockReturnValue(false);

    await send(portOf(host), { method: 'POST', path: '/mcp', headers: JSON_BODY, body: '{"b":2}' });
    expect(refused.destroyed).toBe(false);
    await closed;

    expect(refused.listenerCount('data')).toBe(0);
  });

  it('counts a request no longer once its body has arrived', async () => {
    await start({ maxPendingBodies: 1 });

    for (const body of ['1', '2', '3']) {
      const answer = await send(portOf(host), { method: 'POST', path: '/mcp', headers: JSON_BODY, body: `[${body}]` });
      expect(answer.status).toBe(200);
    }
  });

  it('leaves the bodies that arrive alone when a request without one comes', async () => {
    await start({ maxPendingBodies: 1 });
    host.registerRoute('GET', '/state', echo as never);
    const first = arrivedRequests(1);
    const arriving = openRequest();
    await first;

    const state = await send(portOf(host), { method: 'GET', path: '/state', headers: JSON_BODY });
    arriving.outgoing.end('1}');

    expect(state.status).toBe(200);
    expect((await arriving.answer).statusCode).toBe(200);
  });

  it('closes a connection above maxConnections', async () => {
    await start({ maxConnections: 1 });
    const kept = net.connect(portOf(host), '127.0.0.1');
    await new Promise((resolve) => kept.once('connect', resolve));

    const refused = net.connect(portOf(host), '127.0.0.1');
    refused.on('error', () => undefined);
    await new Promise((resolve) => refused.once('close', resolve));

    expect(kept.destroyed).toBe(false);
    kept.destroy();
  });

  it('sets neither limit by default', async () => {
    await start({});
    const requests = Array.from({ length: 20 }, () => openRequest());
    await arrivedRequests(1);
    for (const { outgoing } of requests) outgoing.end('1}');

    const statuses = await Promise.all(requests.map(async ({ answer }) => (await answer).statusCode));
    expect(new Set(statuses)).toEqual(new Set([200]));
    expect(serverOf(host).maxConnections).toBeFalsy();
  });
});
