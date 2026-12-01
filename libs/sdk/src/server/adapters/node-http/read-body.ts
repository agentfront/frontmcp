// A request body for the node:http host: read by raw-body when installed, with the same limits and errors without it.
import type * as http from 'node:http';
import type { Readable } from 'node:stream';
import * as zlib from 'node:zlib';

import { optionalPackage } from '../optional-package';

export type BodyError = Error & { status?: number; statusCode?: number; expose?: boolean; type?: string };
export type BodyCallback = (error: BodyError | null, body: Buffer) => void;

type BodyStream = Readable & { complete?: boolean };

type RawBody = (
  stream: BodyStream,
  options: { limit: number | null; length: string | undefined; encoding: null },
  callback: BodyCallback,
) => void;

/** An http-errors style client error, as raw-body raises one. */
export function clientError(status: number, message: string, fields: Record<string, unknown>): BodyError {
  return Object.assign(new Error(message), { expose: true, status, statusCode: status, ...fields });
}

/** The decoders body-parser 2 uses for a Content-Encoding. */
const DECODERS = new Map<string, () => zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress>([
  ['gzip', () => zlib.createGunzip()],
  ['deflate', () => zlib.createInflate()],
  ['br', () => zlib.createBrotliDecompress()],
]);

/**
 * The stream to read a request's body from: the request, or for a gzip, deflate or br body a decoder the request is
 * piped into, so the body limit counts decoded bytes. Throws 415 for any other encoding, as body-parser does.
 */
export function bodyStream(req: http.IncomingMessage): BodyStream {
  const encoding = (req.headers['content-encoding'] || 'identity').toLowerCase();
  if (encoding === 'identity') return req;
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
  const rawBody = optionalPackage(() => require('raw-body') as RawBody);
  if (rawBody) {
    rawBody(stream, { limit, length, encoding: null }, done);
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
  const chunks: Buffer[] = [];
  let received = 0;
  let finished = false;
  const finish = (error: BodyError | null) => {
    if (finished) return;
    finished = true;
    stream.off('data', onData).off('end', onEnd).off('aborted', onAborted).off('close', onClose).off('error', onError);
    done(error, error ? Buffer.alloc(0) : Buffer.concat(chunks));
  };
  const onData = (chunk: Buffer) => {
    received += chunk.length;
    if (limit !== null && received > limit) {
      finish(
        clientError(413, 'request entity too large', { limit, received, length: expected, type: 'entity.too.large' }),
      );
      return;
    }
    chunks.push(chunk);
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
