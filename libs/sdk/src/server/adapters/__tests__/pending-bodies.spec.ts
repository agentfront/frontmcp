// `http.maxPendingBodies` and `http.maxConnections`: what a host holds open at once.
import * as http from 'node:http';
import * as net from 'node:net';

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
