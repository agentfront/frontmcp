// write-response.ts
import { base64Decode } from '@frontmcp/utils';

import { httpOutputSchema, serializeHttpCookie, type HttpCookie, type ServerResponse } from '../common';
import { serializeContentDisposition } from '../common/utils/content-disposition.utils';
import { toLocationHeader } from '../utils/http-location.utils';

/* ----------------------- helpers ----------------------- */

function applyHeaders(res: ServerResponse, headers?: Record<string, string | string[]>) {
  if (!headers) return;
  for (const [k, v] of Object.entries(headers)) {
    res.setHeader(k, v);
  }
}

function applyCookies(res: ServerResponse, cookies?: Array<HttpCookie>) {
  if (!cookies || cookies.length === 0) return;
  const existing = typeof res.getHeader === 'function' ? res.getHeader('Set-Cookie') : undefined;
  const existingArr = Array.isArray(existing) ? existing : existing ? [String(existing)] : [];
  const cookieStrings = cookies.map(serializeHttpCookie);
  res.setHeader('Set-Cookie', [...existingArr, ...cookieStrings]);
}

function utf8ByteLength(s: string): number {
  // TextEncoder is universal (Node 16+ & browsers)
  const enc = new TextEncoder();
  return enc.encode(s).byteLength;
}

function stringToBytes(str: string, encoding: 'utf8' | 'base64'): Uint8Array {
  if (encoding === 'utf8') {
    return new TextEncoder().encode(str);
  }
  try {
    return base64Decode(str);
  } catch (err) {
    throw new Error(`Invalid base64 body: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/**
 * Write an `sse` output's chunks, taking the next one only once a full socket drains, so a slow reader leaves the
 * waiting to the stream. The client leaving, before or while writing, ends the iterator.
 */
async function writeSseChunks(res: ServerResponse, iterator: AsyncIterator<Uint8Array | string>): Promise<void> {
  let clientLeft = false;
  let resume: (() => void) | undefined;
  const stop = () => {
    if (clientLeft) return;
    clientLeft = true;
    resume?.();
    // The client has left, so a stream that fails to stop has no one left to tell
    iterator.return?.()?.catch(() => undefined);
  };
  const drained = () => resume?.();
  res.on?.('close', stop);
  res.on?.('drain', drained);
  if (res.destroyed) stop();
  try {
    for (let step = await iterator.next(); !step.done && !clientLeft; step = await iterator.next()) {
      if (res.write(step.value) === false && !clientLeft) await new Promise<void>((resolve) => (resume = resolve));
      resume = undefined;
    }
  } finally {
    res.off?.('close', stop);
    res.off?.('drain', drained);
  }
}

/** The codings `fetch()` decodes: gzip, deflate and br, plus zstd from undici 7.11.0 when zlib has Zstandard. */
export function codingsFetchDecodes(undiciVersion: string | undefined, zlibHasZstd: boolean): ReadonlySet<string> {
  const [major = 0, minor = 0] = (undiciVersion ?? '').split('.').map(Number);
  const undiciDecodesZstd = major > 7 || (major === 7 && minor >= 11);
  const codings = ['gzip', 'x-gzip', 'deflate', 'br'];
  return new Set(undiciDecodesZstd && zlibHasZstd ? [...codings, 'zstd'] : codings);
}

let runtimeCodings: ReadonlySet<string> | undefined;

function codingsThisRuntimeDecodes(): ReadonlySet<string> {
  if (runtimeCodings) return runtimeCodings;
  const runtime = (globalThis as { process?: NodeJS.Process }).process;
  const zlib = runtime?.getBuiltinModule?.('node:zlib');
  runtimeCodings = codingsFetchDecodes(runtime?.versions?.['undici'], typeof zlib?.createZstdDecompress === 'function');
  return runtimeCodings;
}

/** Whether `response` came from `fetch()` with a body it decoded, so its encoding and length headers no longer fit. */
function isDecodedByFetch(response: Response): boolean {
  const contentEncoding = response.headers.get('content-encoding');
  if (!response.url || !response.body || !contentEncoding) return false;
  const decodable = codingsThisRuntimeDecodes();
  return contentEncoding.split(',').every((coding) => decodable.has(coding.trim().toLowerCase()));
}

/** Write a Web `Response`, each `Set-Cookie` on its own and each chunk once the socket drained. */
export async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const cookies = response.headers.getSetCookie?.();
  const decodedByFetch = isDecodedByFetch(response);
  response.headers.forEach((value, name) => {
    if (decodedByFetch && (name === 'content-encoding' || name === 'content-length')) return;
    if (!cookies || name !== 'set-cookie') res.setHeader(name, value);
  });
  if (cookies?.length) res.setHeader('Set-Cookie', cookies);
  res.status(response.status);
  if (response.statusText) res.statusMessage = response.statusText;
  if (response.body) {
    if ('flushHeaders' in res && typeof res.flushHeaders === 'function') res.flushHeaders();
    const reader = response.body.getReader();
    const chunks: AsyncIterator<Uint8Array> = {
      next: () => reader.read() as Promise<IteratorResult<Uint8Array>>,
      return: async () => {
        await reader.cancel();
        return { done: true, value: undefined };
      },
    };
    await writeSseChunks(res, chunks);
  }
  res.end();
}

/* ----------------------- writer ------------------------ */

export async function writeHttpResponse(res: ServerResponse, value: any): Promise<void> {
  const parsed = httpOutputSchema.safeParse(value);
  if (!parsed.success) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.status(500).end('Internal Server Error');
    return;
  }

  const out = parsed.data;

  if (out.kind === 'next' || out.kind === 'consumed') {
    return;
  }

  // common headers/cookies first
  const { headers, cookies } = out as any;
  if (headers) {
    applyHeaders(res, headers);
  }
  if (cookies) {
    applyCookies(res, cookies);
  }

  switch (out.kind) {
    case 'redirect': {
      // Not `res.redirect()`: Express 4 reads the location `back` as the request's Referer
      res.setHeader('Location', toLocationHeader(out.location));
      res.status(out.status).end();
      return;
    }

    case 'json': {
      res.setHeader('Content-Type', out.contentType);
      res.status(out.status ?? 200);
      if (typeof res.json !== 'function') {
        res.end(JSON.stringify(out.body));
      } else {
        res.json(out.body);
      }
      return;
    }

    case 'text':
    case 'html': {
      res.setHeader('Content-Type', out.contentType);
      res.setHeader('Content-Length', utf8ByteLength(out.body));
      res.status(out.status).end(out.body);
      return;
    }

    case 'binary':
    case 'image': {
      res.setHeader('Content-Type', out.contentType);
      res.setHeader('Content-Disposition', serializeContentDisposition(out.disposition, out.filename));

      const bytes: Uint8Array = typeof out.body === 'string' ? stringToBytes(out.body, out.encoding) : out.body;

      res.setHeader('Content-Length', bytes.byteLength);
      // Node's ServerResponse accepts Uint8Array directly.
      res.status(out.status).end(bytes);
      return;
    }

    case 'stream': {
      res.setHeader('Content-Type', out.contentType);
      res.setHeader('Content-Disposition', serializeContentDisposition(out.disposition, out.filename));
      res.status(out.status);
      if ('flushHeaders' in res && typeof res.flushHeaders === 'function') res.flushHeaders();

      // Prefer AsyncIterable path — Node Readable is async-iterable too.
      const maybeIter = (out.stream as { [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array> })[
        Symbol.asyncIterator
      ];
      if (typeof maybeIter === 'function' && 'write' in res && typeof res.write === 'function') {
        for await (const chunk of out.stream as AsyncIterable<Uint8Array>) {
          res.write(chunk);
        }
        res.end();
        return;
      }

      // Fallback: if only pipe() exists
      if ('pipe' in out.stream && typeof (out.stream as { pipe?: (dest: unknown) => unknown }).pipe === 'function') {
        // We don't cast to any; pipe accepts a generic destination that supports Writable-like API.
        (out.stream as { pipe: (dest: unknown) => unknown }).pipe(res);
        return;
      }

      res.status(500).end('Streaming not supported by response object');
      return;
    }

    case 'sse': {
      res.setHeader('Content-Type', out.contentType);
      if (!out.headers || !('Cache-Control' in out.headers)) res.setHeader('Cache-Control', 'no-cache');
      if (!out.headers || !('Connection' in out.headers)) res.setHeader('Connection', 'keep-alive');

      res.status(out.status);
      if ('flushHeaders' in res && typeof res.flushHeaders === 'function') res.flushHeaders();

      const maybeIter = (out.stream as { [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | string> })[
        Symbol.asyncIterator
      ];
      if (typeof maybeIter === 'function' && 'write' in res && typeof res.write === 'function') {
        await writeSseChunks(res, maybeIter.call(out.stream));
        res.end();
        return;
      }

      if ('pipe' in out.stream && typeof (out.stream as { pipe?: (dest: unknown) => unknown }).pipe === 'function') {
        (out.stream as { pipe: (dest: unknown) => unknown }).pipe(res);
        return;
      }

      res.status(500).end('Streaming not supported by response object');
      return;
    }

    case 'jsonrpc': {
      res.setHeader('Content-Type', out.contentType);
      res.status(out.status);
      // Prefer json() if present; otherwise stringify
      if (typeof res.json === 'function') {
        res.json(out.body);
      } else {
        res.end(JSON.stringify(out.body));
      }
      return;
    }

    case 'problem': {
      res.setHeader('Content-Type', out.contentType);
      res.status(out.status);
      if (typeof res.json === 'function') {
        res.json(out.body);
      } else {
        res.end(JSON.stringify(out.body));
      }
      return;
    }

    case 'empty': {
      res.status(out.status).end();
      return;
    }

    case 'web-response': {
      // A pre-built Web `Response` — normally produced + rendered only on the
      // web-fetch (worker) path. If it reaches the Node renderer, stream it.
      await writeWebResponse(res, out.response);
      return;
    }
  }
}
