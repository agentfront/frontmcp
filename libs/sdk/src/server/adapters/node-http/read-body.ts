// A request body for the node:http host, read with raw-body's limits and errors, without raw-body (#1582).
import { AsyncResource } from 'node:async_hooks';
import type * as http from 'node:http';
import type { Readable } from 'node:stream';
import type * as Zlib from 'node:zlib';

import { ReceivedBytes } from '@frontmcp/utils';

export type BodyError = Error & { status?: number; statusCode?: number; expose?: boolean; type?: string };
export type BodyCallback = (error: BodyError | null, body: Buffer) => void;

type BodyStream = Readable & { complete?: boolean };

/** An http-errors style client error, as raw-body raises one. */
export function clientError(status: number, message: string, fields: Record<string, unknown>): BodyError {
  return Object.assign(new Error(message), { expose: true, status, statusCode: status, ...fields });
}

/** raw-body's refusal of a stream that emits strings, after `setEncoding()`: its bytes are no longer counted. */
const encodingSetError = (): BodyError =>
  clientError(500, 'stream encoding should not be set', { expose: false, type: 'stream.encoding.set' });

// zlib loads with the first compressed body, not with the host (#948)
const zlib = (): typeof Zlib => require('node:zlib') as typeof Zlib;

/** The decoders body-parser 2 uses for a Content-Encoding. */
const DECODERS = new Map<string, () => Zlib.Gunzip | Zlib.Inflate | Zlib.BrotliDecompress>([
  ['gzip', () => zlib().createGunzip()],
  ['deflate', () => zlib().createInflate()],
  ['br', () => zlib().createBrotliDecompress()],
]);

/**
 * The stream to read a request's body from: the request, or for a gzip, deflate or br body a decoder the request is
 * piped into, so the body limit counts decoded bytes. Throws 415 for any other encoding, as body-parser does.
 */
export function bodyStream(req: http.IncomingMessage): BodyStream {
  const encoding = (req.headers['content-encoding'] || 'identity').toLowerCase();
  if (encoding === 'identity') return req;
  if (req.readableEncoding) throw encodingSetError();
  const createDecoder = DECODERS.get(encoding);
  if (!createDecoder) {
    throw clientError(415, `unsupported content encoding "${encoding}"`, { encoding, type: 'encoding.unsupported' });
  }
  const decoder = createDecoder();
  // Errors after the read has finished, such as the abort below, have no reader left to answer
  decoder.on('error', () => undefined);
  const abortDecoding = () => {
    if (req.complete) return;
    decoder.destroy(clientError(400, 'request aborted', { code: 'ECONNABORTED', type: 'request.aborted' }));
  };
  req.on('close', abortDecoding);
  req.pipe(decoder);
  return decoder;
}

/** Read the whole body of `stream`, refusing more than `limit` bytes (413) and a length other than declared (400). */
export function readBody(stream: BodyStream, limit: number | null, length: string | undefined, done: BodyCallback) {
  if (stream.readableEncoding) {
    done(encodingSetError(), Buffer.alloc(0));
    return;
  }
  const expected = length === undefined ? null : Number.parseInt(length, 10);
  if (limit !== null && expected !== null && expected > limit) {
    done(
      clientError(413, 'request entity too large', { expected, length: expected, limit, type: 'entity.too.large' }),
      Buffer.alloc(0),
    );
    return;
  }
  // The stream's events belong to the connection: the caller goes on in its own async context, as with raw-body
  const answer = AsyncResource.bind(done);
  const bytes = new ReceivedBytes(limit ?? Infinity);
  let received = 0;
  let finished = false;
  const finish = (error: BodyError | null) => {
    if (finished) return;
    finished = true;
    stream.off('data', onData).off('end', onEnd).off('aborted', onAborted).off('close', onClose).off('error', onError);
    answer(error, error ? Buffer.alloc(0) : Buffer.from(bytes.take().buffer));
  };
  const onData = (chunk: Buffer) => {
    received += chunk.length;
    if (limit !== null && received > limit) {
      finish(clientError(413, 'request entity too large', { limit, received, type: 'entity.too.large' }));
      return;
    }
    bytes.add(chunk);
  };
  const onEnd = () =>
    finish(
      expected !== null && received !== expected
        ? clientError(400, 'request size did not match content length', {
            expected,
            length: expected,
            received,
            type: 'request.size.invalid',
          })
        : null,
    );
  const onAborted = () =>
    finish(
      clientError(400, 'request aborted', {
        code: 'ECONNABORTED',
        expected,
        length: expected,
        received,
        type: 'request.aborted',
      }),
    );
  const onClose = () => {
    if (!stream.complete) onAborted();
  };
  const onError = (error: BodyError) => finish(error);
  stream.on('data', onData).on('end', onEnd).on('aborted', onAborted).on('close', onClose).on('error', onError);
}
