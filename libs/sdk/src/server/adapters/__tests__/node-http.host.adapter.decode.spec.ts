// The built-in host decodes gzip, deflate and br bodies, with the body limit on the decoded bytes (#1584).
import type * as http from 'node:http';
import * as zlib from 'node:zlib';

import type { ServerRequest, ServerResponse } from '../../../common';
import { sdkHttpHandler } from '../../sdk-http-handler';
import type { ExpressHostAdapterOptions } from '../host-adapter.shared';
import { createBuiltInHost } from '../host-kit';
import { NodeHttpHostAdapter } from '../node-http.host.adapter';
import { send, type Exchange } from './node-http.host.parity';

const portOf = (host: NodeHttpHostAdapter): number =>
  ((host as unknown as { listener: { server: http.Server } }).listener.server.address() as { port: number }).port;

const echo = sdkHttpHandler((req: ServerRequest, res: ServerResponse) =>
  res.json({ body: req.body ?? null, bytes: req.bodyBytes?.length ?? null }),
);

const ENCODERS: Record<string, (input: Buffer) => Buffer> = {
  gzip: (input) => zlib.gzipSync(input),
  deflate: (input) => zlib.deflateSync(input),
  br: (input) => zlib.brotliCompressSync(input),
};

const jsonPost = (encoding: string, body: Buffer, contentType = 'application/json'): Exchange => ({
  method: 'POST',
  path: '/mcp',
  headers: { 'content-type': contentType, 'content-encoding': encoding },
  body,
});

describe('the built-in host with a compressed body', () => {
  const hosts: NodeHttpHostAdapter[] = [];

  beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await Promise.all(hosts.splice(0).map((host) => host.stop(0)));
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  async function started(options?: ExpressHostAdapterOptions): Promise<number> {
    const host = createBuiltInHost(options) as NodeHttpHostAdapter;
    host.registerRoute('POST', '/mcp', echo as never);
    await host.start(0, '127.0.0.1');
    hosts.push(host);
    return portOf(host);
  }

  it.each(Object.keys(ENCODERS))('decodes a %s JSON body', async (encoding) => {
    const port = await started();
    const text = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });

    const answer = await send(port, jsonPost(encoding.toUpperCase(), ENCODERS[encoding](Buffer.from(text))));

    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ body: JSON.parse(text), bytes: text.length });
  });

  it('decodes a gzip form body', async () => {
    const port = await started();

    const answer = await send(port, jsonPost('gzip', zlib.gzipSync('a=1&b=2'), 'application/x-www-form-urlencoded'));

    expect(JSON.parse(answer.body)).toEqual({ body: { a: '1', b: '2' }, bytes: 7 });
  });

  it.each(Object.keys(ENCODERS))('answers 400 to %s data that does not decode', async (encoding) => {
    const port = await started();
    const valid = ENCODERS[encoding](Buffer.from('{"a":1}'));
    const broken = Buffer.concat([valid.subarray(0, 2), Buffer.from('not compressed data')]);

    const answer = await send(port, jsonPost(encoding, broken));

    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.body)).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
  });

  it.each(['compress', 'gzip, br', 'x-gzip', 'constructor'])('answers 415 to the encoding "%s"', async (encoding) => {
    const port = await started();

    const answer = await send(port, jsonPost(encoding, Buffer.from('{}')));

    expect(answer.status).toBe(415);
    expect(JSON.parse(answer.body)).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: `unsupported content encoding "${encoding}"` },
    });
  });

  it('answers a body that decodes to more than the limit as it answers a body over the limit', async () => {
    const port = await started({ bodyLimit: '1kb' });
    const oversized = Buffer.from(JSON.stringify({ padding: 'x'.repeat(4096) }));

    const plain = await send(port, { ...jsonPost('identity', oversized) });
    const compressed = await send(port, jsonPost('gzip', zlib.gzipSync(oversized)));

    expect(compressed.status).toBe(413);
    expect(JSON.parse(compressed.body)).toEqual({
      ...JSON.parse(plain.body),
      error: { ...JSON.parse(plain.body).error, data: { limit: 1024 } },
    });
  });

  it('stops decoding a small body that decodes to 50 MB as soon as it passes the limit', async () => {
    const port = await started();
    const limit = 4 * 1024 * 1024;
    const compressed = zlib.gzipSync(Buffer.alloc(50 * 1024 * 1024, 0x20));
    let decodedBytes = 0;
    const createGunzip = zlib.createGunzip;
    jest.spyOn(zlib, 'createGunzip').mockImplementation((options) => {
      const decoder = createGunzip(options);
      decoder.on('data', (chunk: Buffer) => (decodedBytes += chunk.length));
      return decoder;
    });
    const startedAt = Date.now();

    const answer = await send(port, jsonPost('gzip', compressed));

    expect(compressed.length).toBeLessThan(100 * 1024);
    expect(answer.status).toBe(413);
    expect(JSON.parse(answer.body)).toMatchObject({ error: { data: { limit } } });
    expect(decodedBytes).toBeGreaterThan(limit);
    expect(decodedBytes).toBeLessThanOrEqual(limit + 64 * 1024);
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });
});
