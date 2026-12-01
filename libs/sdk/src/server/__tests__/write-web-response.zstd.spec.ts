/** writeWebResponse drops a fetched zstd body's encoding headers only when fetch() decoded it. */
import 'reflect-metadata';

import { EventEmitter } from 'node:events';

import { writeWebResponse } from '../server.validation';

class FakeResponse extends EventEmitter {
  destroyed = false;
  readonly headers = new Map<string, unknown>();
  readonly written: Uint8Array[] = [];
  readonly flushHeaders = jest.fn();
  readonly end = jest.fn();

  setHeader(name: string, value: unknown): void {
    this.headers.set(name.toLowerCase(), value);
  }

  status(): this {
    return this;
  }

  write(chunk: Uint8Array): boolean {
    this.written.push(chunk);
    return true;
  }
}

const ZSTD_FRAME: Uint8Array<ArrayBuffer> = Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x02, 0x11, 0x00, 0x00, 0x7b, 0x7d]);
const DECODED_JSON: Uint8Array<ArrayBuffer> = new TextEncoder().encode('{}');

function fetchedZstdResponse(body: Uint8Array<ArrayBuffer>): Response {
  const response = new Response(body, {
    headers: { 'content-encoding': 'zstd', 'content-length': '11', 'content-type': 'application/json' },
  });
  Object.defineProperty(response, 'url', { value: 'https://upstream.example/data' });
  return response;
}

function bytesOf(res: FakeResponse): number[] {
  return res.written.flatMap((chunk) => [...chunk]);
}

describe('writeWebResponse — a zstd body from fetch()', () => {
  it('keeps the encoding headers when fetch() passed the Zstandard frame through', async () => {
    const res = new FakeResponse();

    await writeWebResponse(res as never, fetchedZstdResponse(ZSTD_FRAME));

    expect(res.headers.get('content-encoding')).toBe('zstd');
    expect(res.headers.get('content-length')).toBe('11');
    expect(bytesOf(res)).toEqual([...ZSTD_FRAME]);
  });

  it('drops the encoding headers when fetch() decoded the body', async () => {
    const res = new FakeResponse();

    await writeWebResponse(res as never, fetchedZstdResponse(DECODED_JSON));

    expect(res.headers.has('content-encoding')).toBe(false);
    expect(res.headers.has('content-length')).toBe(false);
    expect(bytesOf(res)).toEqual([...DECODED_JSON]);
  });

  it('keeps the encoding headers of a zstd Response the route built', async () => {
    const res = new FakeResponse();
    const response = new Response(DECODED_JSON, { headers: { 'content-encoding': 'zstd' } });

    await writeWebResponse(res as never, response);

    expect(res.headers.get('content-encoding')).toBe('zstd');
  });
});
