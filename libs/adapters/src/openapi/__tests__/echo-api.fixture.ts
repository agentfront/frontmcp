/** An API on this machine that keeps what it was sent. */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ReceivedRequest {
  method: string;
  target: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export interface EchoApi {
  url: string;
  /** The requests, in the order they came. */
  received: ReceivedRequest[];
  close(): Promise<void>;
}

export async function startEchoApi(): Promise<EchoApi> {
  const received: ReceivedRequest[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const { method = '', url: target = '', headers } = request;
      received.push({ method, target, headers, body: Buffer.concat(chunks) });
      response.setHeader('content-type', 'application/json');
      response.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    received,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** The form a request carries, read as an API reads it. */
export function formOf({ headers, body }: ReceivedRequest): Promise<FormData> {
  const contentType = String(headers['content-type']);
  return new Response(new Uint8Array(body), { headers: { 'content-type': contentType } }).formData();
}
