/**
 * The demo's app behind `createFetchHandler()`, as a Next.js route serves it: Node's HTTP server stands in for the
 * framework, which hands the handler a web `Request` and sends the `Response` it returns.
 */
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { FrontMcpInstance, LogLevel } from '@frontmcp/sdk';

import { SecureApp } from './apps/secure';

const port = parseInt(process.env['PORT'] ?? '50701', 10);

async function main() {
  const handle = await FrontMcpInstance.createFetchHandler({
    info: { name: 'Demo E2E Secure Defaults (fetch handler)', version: '0.1.0' },
    apps: [SecureApp],
    logging: { level: LogLevel.Warn },
    auth: { mode: 'public' },
  });

  createServer(async (incoming, outgoing) => {
    const hasBody = incoming.method !== 'GET' && incoming.method !== 'HEAD';
    const response = await handle(
      new Request(`http://${incoming.headers.host}${incoming.url}`, {
        method: incoming.method,
        headers: incoming.headers as Record<string, string>,
        ...(hasBody && { body: Readable.toWeb(incoming) as ReadableStream, duplex: 'half' }),
      } as RequestInit),
    );
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) await pipeline(Readable.fromWeb(response.body as never), outgoing);
    else outgoing.end();
  }).listen(port, '127.0.0.1');
}

void main();
