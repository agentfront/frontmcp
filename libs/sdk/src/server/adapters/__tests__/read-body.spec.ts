// The node:http host reads a body itself when raw-body is missing, as 2.0 runs without it (#1539).
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';

import { bodyStream, readBody, type BodyError } from '../node-http/read-body';

jest.mock('raw-body', () => {
  throw Object.assign(new Error("Cannot find module 'raw-body'"), { code: 'MODULE_NOT_FOUND' });
});

async function read(
  limit: number,
  body: string | Buffer,
  length = String(Buffer.byteLength(body)),
  headers: Record<string, string> = {},
  prepare: (req: http.IncomingMessage) => void = () => undefined,
) {
  let outcome: { error: BodyError | null; body: string } | undefined;
  const server = http.createServer((req, res) => {
    prepare(req);
    let stream: ReturnType<typeof bodyStream>;
    try {
      stream = bodyStream(req);
    } catch (error) {
      outcome = { error: error as BodyError, body: '' };
      req.resume();
      res.end();
      return;
    }
    readBody(stream, limit, stream === req ? req.headers['content-length'] : undefined, (error, bytes) => {
      outcome = { error, body: bytes.toString() };
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => {
    const req = http.request(
      { port, method: 'POST', agent: false, headers: { 'content-length': length, ...headers } },
      (res) => {
        res.resume();
        res.on('end', resolve);
      },
    );
    req.on('error', () => resolve());
    req.end(body);
  });
  await new Promise((resolve) => server.close(resolve));
  return outcome;
}

describe('readBody without raw-body', () => {
  it('reads the whole body', async () => {
    expect(await read(100, '{"a":1}')).toEqual({ error: null, body: '{"a":1}' });
  });

  it('reads a body that comes in several pieces', async () => {
    const stream = Object.assign(new EventEmitter(), { complete: true, readableEncoding: null });
    const outcome = new Promise((resolve) =>
      readBody(stream as never, 100, '7', (error, bytes) => resolve({ error, body: bytes.toString() })),
    );
    for (const piece of ['{"a"', ':', '1}']) stream.emit('data', Buffer.from(piece));
    stream.emit('end');

    expect(await outcome).toEqual({ error: null, body: '{"a":1}' });
  });

  it('refuses a declared length over the limit before reading', async () => {
    const outcome = await read(4, '{"a":1}');

    expect(outcome?.error).toMatchObject({ status: 413, expose: true, type: 'entity.too.large', limit: 4, length: 7 });
  });

  it('reads a gzip body decoded, with the limit on the decoded bytes', async () => {
    const gzip = { 'content-encoding': 'gzip' };

    expect(await read(100, gzipSync('{"a":1}'), undefined, gzip)).toEqual({ error: null, body: '{"a":1}' });
    expect((await read(100, gzipSync('x'.repeat(1000)), undefined, gzip))?.error).toMatchObject({
      status: 413,
      type: 'entity.too.large',
    });
  });

  it('refuses a request whose encoding was set, before reading it', async () => {
    const outcome = await read(100, '{"a":1}', undefined, {}, (req) => req.setEncoding('utf8'));

    expect(outcome).toMatchObject({
      error: { status: 500, expose: false, type: 'stream.encoding.set' },
      body: '',
    });
  });

  it('refuses a gzip request whose encoding was set, before decoding it', async () => {
    const outcome = await read(100, gzipSync('{"a":1}'), undefined, { 'content-encoding': 'gzip' }, (req) =>
      req.setEncoding('utf8'),
    );

    expect(outcome?.error).toMatchObject({ status: 500, type: 'stream.encoding.set' });
  });

  it('goes on in the async context of the request it read', async () => {
    const running = new AsyncLocalStorage<string>();
    const seen: Array<string | undefined> = [];
    const server = http.createServer((req, res) =>
      running.run(String(req.url), () =>
        readBody(req, 1000, req.headers['content-length'], () => {
          seen.push(running.getStore());
          res.end();
        }),
      ),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    const send = (path: string) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body: 'a body' });
    await Promise.all([send('/first'), send('/second')]);
    await new Promise((resolve) => server.close(resolve));

    expect(seen.sort()).toEqual(['/first', '/second']);
  });
});
