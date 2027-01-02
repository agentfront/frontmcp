import type * as http from 'node:http';

import { unreadCharsetMessage, unreadCharsetOf } from './media-type';
import { isRequestFinished } from './node-http/express-compat';
import { clientError } from './node-http/read-body';

/** type-is's `hasBody`: a request with a Transfer-Encoding or a numeric Content-Length. */
export function hasBody(req: http.IncomingMessage): boolean {
  return req.headers['transfer-encoding'] !== undefined || !isNaN(req.headers['content-length'] as unknown as number);
}

/** The first body middleware of a host: a JSON or form body in a charset other than UTF-8 is a 415, and is not read. */
export function charsetGate(
  req: http.IncomingMessage,
  _res: http.ServerResponse,
  next: (error?: unknown) => void,
): void {
  const charset = unreadCharsetOf(req.headers['content-type'] ?? '');
  if (charset === undefined || isRequestFinished(req) || !hasBody(req)) return next();
  next(clientError(415, unreadCharsetMessage(charset), { charset, type: 'charset.unsupported' }));
}
