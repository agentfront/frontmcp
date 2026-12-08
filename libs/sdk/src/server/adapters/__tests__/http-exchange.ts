// Sends one request to a host on a local port and reads the whole answer, for the host specs.
import * as http from 'node:http';

export interface Exchange {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Send `Content-Length` with this value instead of the body's length. */
  contentLength?: number;
}

export interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

const IGNORED_HEADERS = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding']);

export function send(port: number, exchange: Exchange): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const body = typeof exchange.body === 'string' ? Buffer.from(exchange.body) : exchange.body;
    const headers: Record<string, string | number> = { host: `127.0.0.1:${port}`, ...exchange.headers };
    if (body !== undefined) headers['content-length'] = exchange.contentLength ?? body.length;
    const req = http.request(
      { host: '127.0.0.1', port, method: exchange.method, path: exchange.path, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('error', reject);
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const kept: Answer['headers'] = {};
          for (const [name, value] of Object.entries(res.headers)) if (!IGNORED_HEADERS.has(name)) kept[name] = value;
          resolve({ status: res.statusCode ?? 0, headers: kept, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

/** What a request looks like to a handler, as a JSON-friendly record. */
