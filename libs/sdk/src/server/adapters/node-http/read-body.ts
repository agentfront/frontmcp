// A request body for the node:http host: read by raw-body when installed, with the same limits and errors without it.
import type * as http from 'node:http';

import { optionalPackage } from '../optional-package';

export type BodyError = Error & { status?: number; statusCode?: number; expose?: boolean; type?: string };
export type BodyCallback = (error: BodyError | null, body: Buffer) => void;

type RawBody = (
  stream: http.IncomingMessage,
  options: { limit: number | null; length: string | undefined; encoding: null },
  callback: BodyCallback,
) => void;

/** An http-errors style client error, as raw-body raises one. */
export function clientError(status: number, message: string, fields: Record<string, unknown>): BodyError {
  return Object.assign(new Error(message), { expose: true, status, statusCode: status, ...fields });
}

/** Read the whole body of `stream`, refusing more than `limit` bytes (413) and a length other than declared (400). */
export function readBody(
  stream: http.IncomingMessage,
  limit: number | null,
  length: string | undefined,
  done: BodyCallback,
) {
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
