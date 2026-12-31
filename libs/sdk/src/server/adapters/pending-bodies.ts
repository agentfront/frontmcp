import type * as http from 'node:http';

import { isJson, isUrlencoded } from './host-adapter.shared';

type Next = (error?: unknown) => void;
type BodyMiddleware = (req: http.IncomingMessage, res: http.ServerResponse, next: Next) => void;

/** Whether a JSON or form body follows the headers of a request. */
function hasParsedBody(req: http.IncomingMessage): boolean {
  const isAnnounced = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0;
  return isAnnounced && (isJson(req) || isUrlencoded(req));
}

/** How long a refused client has to take its answer before its request is cut off all the same. */
const REFUSAL_MS = 1_000;

/** The requests whose body a host still reads, at most `limit` at once: one more ends the one that waits longest. */
export class PendingBodies {
  private readonly waiting = new Map<http.IncomingMessage, http.ServerResponse>();

  constructor(private readonly limit: number) {}

  readonly begin: BodyMiddleware = (req, res, next) => {
    if (!hasParsedBody(req)) return next();
    if (this.waiting.size >= this.limit) this.refuseLongestWaiting();
    this.waiting.set(req, res);
    res.once('close', () => this.waiting.delete(req));
    next();
  };

  readonly end: BodyMiddleware = (req, _res, next) => {
    this.waiting.delete(req);
    next();
  };

  private refuseLongestWaiting(): void {
    const [longestWaiting] = this.waiting;
    if (!longestWaiting) return;
    const [req, res] = longestWaiting;
    this.waiting.delete(req);
    if (res.headersSent) return;
    // Behind an answer of its connection that is still open, this one could not be sent
    if (!res.socket) {
      req.destroy();
      return;
    }
    const message = 'The server reads too many request bodies at once. Try again.';
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '1', Connection: 'close' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message } }));
    const cutOff = setTimeout(() => req.destroy(), REFUSAL_MS);
    cutOff.unref();
    res.once('close', () => clearTimeout(cutOff));
  }
}

/** The bodies a host with `http.maxPendingBodies` counts; `undefined` without that limit. */
export function pendingBodiesOf(options?: { maxPendingBodies?: number }): PendingBodies | undefined {
  return options?.maxPendingBodies === undefined ? undefined : new PendingBodies(options.maxPendingBodies);
}
