/** Which fetched encodings writeWebResponse treats as decoded, following the runtime's undici and zlib. */
import 'reflect-metadata';

import { EventEmitter } from 'node:events';
import { zstdCompressSync } from 'node:zlib';

import { codingsFetchDecodes, writeWebResponse } from '../server.validation';

class FakeResponse extends EventEmitter {
  destroyed = false;
  readonly headers = new Map<string, unknown>();
  readonly flushHeaders = jest.fn();
  readonly end = jest.fn();

  setHeader(name: string, value: unknown): void {
    this.headers.set(name.toLowerCase(), value);
  }

  status(): this {
    return this;
  }

  write(): boolean {
    return true;
  }
}

function fetchedResponse(contentEncoding: string): Response {
  const response = new Response(new TextEncoder().encode('{}'), {
    headers: { 'content-encoding': contentEncoding, 'content-length': '11' },
  });
  Object.defineProperty(response, 'url', { value: 'https://upstream.example/data' });
  return response;
}

describe('codingsFetchDecodes', () => {
  it('leaves zstd out before undici 7.11.0, as on Node 24.0.0', () => {
    expect(codingsFetchDecodes('7.8.0', true).has('zstd')).toBe(false);
    expect(codingsFetchDecodes('7.10.0', true).has('zstd')).toBe(false);
  });

  it('includes zstd from undici 7.11.0 when zlib has Zstandard', () => {
    expect(codingsFetchDecodes('7.11.0', true).has('zstd')).toBe(true);
    expect(codingsFetchDecodes('8.0.0', true).has('zstd')).toBe(true);
    expect(codingsFetchDecodes('7.11.0', false).has('zstd')).toBe(false);
  });

  it('always includes gzip, deflate and br, and nothing without a version', () => {
    expect([...codingsFetchDecodes(undefined, false)]).toEqual(['gzip', 'x-gzip', 'deflate', 'br']);
  });
});

describe('writeWebResponse — a fetched encoded body', () => {
  it('drops the headers of a zstd body on a runtime whose fetch() decodes zstd', async () => {
    const res = new FakeResponse();
    const decodesZstd = codingsFetchDecodes(process.versions['undici'], typeof zstdCompressSync === 'function').has(
      'zstd',
    );

    await writeWebResponse(res as never, fetchedResponse('zstd'));

    expect(res.headers.has('content-encoding')).toBe(!decodesZstd);
  });

  it('keeps the headers of a chain with a coding fetch() passes through', async () => {
    const res = new FakeResponse();

    await writeWebResponse(res as never, fetchedResponse('gzip, compress'));

    expect(res.headers.get('content-encoding')).toBe('gzip, compress');
    expect(res.headers.get('content-length')).toBe('11');
  });
});
