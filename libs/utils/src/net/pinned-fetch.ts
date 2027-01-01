import type { LookupAddress } from 'node:dns';
import type * as Http from 'node:http';
import type { LookupFunction } from 'node:net';
import type * as Stream from 'node:stream';
import type * as Zlib from 'node:zlib';

import { classifyIpAddress, expandIpv6 } from './ip-address';

/** Statuses the Fetch API gives no body, as it does a HEAD response; `new Response` refuses one with a body. */
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/** The most content codings a response may list, as `fetch` allows. */
const MAX_CONTENT_CODINGS = 5;

type DecoderFactory = (zlib: typeof Zlib, stream: typeof Stream) => Stream.Transform;

/**
 * The content codings `fetch` decodes, and the decoder for each, flushing as `fetch` does so that an
 * empty or truncated body yields what it holds rather than an error.
 */
const DECODERS = new Map<string, DecoderFactory>([
  ['gzip', (zlib) => zlib.createGunzip(zlibSyncFlush(zlib))],
  ['x-gzip', (zlib) => zlib.createGunzip(zlibSyncFlush(zlib))],
  ['deflate', (zlib, stream) => inflateZlibOrRaw(zlib, stream)],
  [
    'br',
    (zlib) =>
      zlib.createBrotliDecompress({
        flush: zlib.constants.BROTLI_OPERATION_FLUSH,
        finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
      }),
  ],
]);

function zlibSyncFlush(zlib: typeof Zlib): Zlib.ZlibOptions {
  return { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH };
}

/** A `deflate` body sent zlib-wrapped or, as some servers send it, raw, told apart by its first byte as `fetch` does. */
function inflateZlibOrRaw(zlib: typeof Zlib, stream: typeof Stream): Stream.Transform {
  let inflate: Stream.Transform | undefined;
  const decoder: Stream.Transform = new stream.Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (!inflate) {
        if (chunk.length === 0) return callback();
        const isZlibWrapped = (chunk[0] & 0x0f) === 0x08;
        inflate = isZlibWrapped ? zlib.createInflate(zlibSyncFlush(zlib)) : zlib.createInflateRaw(zlibSyncFlush(zlib));
        inflate.on('data', (data: Buffer) => decoder.push(data));
        inflate.on('error', (error: Error) => decoder.destroy(error));
      }
      inflate.write(chunk, callback);
    },
    flush(callback) {
      if (!inflate) return callback();
      inflate.once('end', () => callback());
      inflate.end();
    },
  });
  return decoder;
}

/** Whether two IP addresses are the same, whatever their IPv6 spelling. */
function isSameAddress(left: string, right: string): boolean {
  const leftGroups = expandIpv6(left);
  const rightGroups = expandIpv6(right);
  if (!leftGroups || !rightGroups) return left === right;
  return leftGroups.every((group, index) => group === rightGroups[index]);
}

/** The body of a request `pinnedFetch` sends: text, bytes, or a stream of bytes. */
export type PinnedRequestBody = string | Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>;

/** The request `pinnedFetch` sends: a body of text or bytes, or none. */
export type PinnedRequestInit = Omit<RequestInit, 'body'> & { body?: PinnedRequestBody };

/** A `fetch` for a URL, not a `Request`, with a body of text or bytes, or none. */
export type PinnedFetch = (input: string | URL, init?: PinnedRequestInit) => Promise<Response>;

/**
 * `fetch` that connects only to `addresses`, the DNS answer an outbound check judged. `fetch`
 * resolves the hostname again, and a second answer can name an address the check never saw. The
 * hostname still goes in `Host` and names the TLS server (SNI and the certificate check).
 *
 * Node.js only. It sends a body of text or bytes, or none (a stream as it is read, in chunks unless the request has a
 * `content-length`, which the stream must then match), sends `fetch`'s default `accept`, `accept-encoding`
 * and `user-agent` when the request has none, decodes a compressed body as `fetch` does, does not
 * follow a redirect, and opens a connection per request: a pooled one may lead elsewhere.
 */
export function pinnedFetch(addresses: readonly LookupAddress[]): PinnedFetch {
  const lookup = pinnedLookup(addresses);
  return async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.username || url.password) {
      throw new TypeError(`Request cannot be constructed from a URL that includes credentials: ${url.origin}`);
    }
    // An IP-literal host is connected to without a lookup, so it must be one of the pinned addresses itself.
    const literal = url.hostname.replace(/^\[|\]$/g, '');
    if (classifyIpAddress(literal) && !addresses.some(({ address }) => isSameAddress(address, literal))) {
      throw new Error(`${literal} is not among the addresses this fetch connects to`);
    }
    const transport: typeof Http = url.protocol === 'https:' ? require('node:https') : require('node:http');
    const stream: typeof Stream = require('node:stream');
    const zlib: typeof Zlib = require('node:zlib');

    const headers = new Headers(init.headers);
    const { body } = init;
    if (!headers.has('accept')) headers.set('accept', '*/*');
    if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'gzip, deflate');
    if (!headers.has('user-agent')) headers.set('user-agent', 'node');
    if (body !== undefined) {
      const isMeasured = !isStream(body) || headers.has('content-length');
      if (!isStream(body)) headers.set('content-length', String(Buffer.byteLength(body)));
      // One of the two, so that every host reads the same end of the body
      if (isMeasured) headers.delete('transfer-encoding');
      else headers.set('transfer-encoding', 'chunked');
    }
    const outgoingHeaders: Record<string, string> = {};
    headers.forEach((value, name) => {
      outgoingHeaders[name] = value;
    });

    const { method, signal } = init;
    const options = { method, headers: outgoingHeaders, signal: signal ?? undefined, lookup, agent: false };
    const incoming = await answerFrom(transport, url, options, body);
    try {
      return responseOf(incoming, method, stream, zlib);
    } catch (error) {
      incoming.destroy();
      throw error;
    }
  };
}

/** Sends a request with Node's client and resolves to the final answer of the host. */
export function answerFrom(
  transport: Pick<typeof Http, 'request'>,
  url: URL,
  options: Http.RequestOptions,
  body?: string | Uint8Array | ReadableStream<Uint8Array>,
): Promise<Http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const outgoing = transport.request(url, options, (incoming) => {
      if (incoming.statusCode === 101) outgoing.destroy(new Error('the host gave no final answer'));
      else resolve(incoming);
    });
    outgoing.on('error', reject);
    outgoing.on('close', () => reject(new Error('the host gave no final answer')));
    if (isStream(body)) sendStream(body, outgoing).catch((error) => outgoing.destroy(error));
    else outgoing.end(body);
  });
}

function isStream(
  body: string | Uint8Array | ReadableStream<Uint8Array> | undefined,
): body is ReadableStream<Uint8Array> {
  return typeof body === 'object' && 'getReader' in body;
}

/** Sends the body as the host takes it, and cancels it when the request ends before the body does. */
async function sendStream(body: ReadableStream<Uint8Array>, outgoing: Http.ClientRequest): Promise<void> {
  Object.assign(outgoing, { strictContentLength: true });
  const reader = body.getReader();
  let resume = () => undefined as void;
  outgoing.on('drain', () => resume());
  outgoing.once('close', () => {
    resume();
    reader.cancel().catch(() => undefined);
  });
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    if (outgoing.destroyed) return;
    const drained = new Promise<void>((resolve) => (resume = resolve));
    if (!outgoing.write(next.value)) await drained;
  }
  if (!outgoing.destroyed) outgoing.end();
}

/** The answer as `fetch` gives it, with its body decoded. */
function responseOf(
  incoming: Http.IncomingMessage,
  method: string | undefined,
  stream: typeof Stream,
  zlib: typeof Zlib,
): Response {
  const status = incoming.statusCode ?? 0;
  const statusText = incoming.statusMessage ?? '';
  const headers = new Headers();
  for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
    headers.append(incoming.rawHeaders[index], incoming.rawHeaders[index + 1]);
  }
  if (NULL_BODY_STATUSES.has(status) || method?.toUpperCase() === 'HEAD') {
    incoming.destroy();
    return new Response(null, { status, statusText, headers });
  }
  const decoded = decodeBody(incoming, stream, zlib);
  const responseBody = stream.Readable.toWeb(decoded) as unknown as ReadableStream<Uint8Array>;
  return new Response(responseBody, { status, statusText, headers });
}

/**
 * The body with its `content-encoding` codings undone, last applied first, as `fetch` gives it. A list
 * with a coding `fetch` does not decode is left as sent, and one longer than `fetch` allows is refused.
 */
function decodeBody(incoming: Http.IncomingMessage, stream: typeof Stream, zlib: typeof Zlib): Stream.Readable {
  const codings = (incoming.headers['content-encoding'] ?? '')
    .split(',')
    .map((coding) => coding.trim().toLowerCase())
    .filter((coding) => coding.length > 0);
  if (codings.length > MAX_CONTENT_CODINGS) {
    incoming.destroy();
    throw new Error(`too many content-encodings in response: ${codings.length}, at most ${MAX_CONTENT_CODINGS}`);
  }
  const decoderFactories = codings.reverse().map((coding) => DECODERS.get(coding));
  const decodable = decoderFactories.every((factory): factory is DecoderFactory => factory !== undefined);
  if (codings.length === 0 || !decodable) return incoming;

  const decoders = decoderFactories.map((createDecoder) => createDecoder(zlib, stream));
  // A failure destroys every stage with its error, which the body's reader then gets from the last.
  stream.pipeline([incoming, ...decoders], () => undefined);
  return decoders[decoders.length - 1];
}

/**
 * A `lookup` that answers with the checked addresses only, in whichever shape the connection asks for. Answers later, as
 * `dns.lookup` does.
 */
export function pinnedLookup(addresses: readonly LookupAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) {
      process.nextTick(callback, null, [...addresses]);
      return;
    }
    const [first] = addresses;
    process.nextTick(callback, null, first.address, first.family);
  };
}
