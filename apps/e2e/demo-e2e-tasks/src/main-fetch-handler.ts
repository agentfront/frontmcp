/**
 * One instance of a server on a serverless platform: the demo's app behind `createFetchHandler()`, with its tasks in the
 * SQLite file of `TASKS_SQLITE_PATH`, which the instances share. `GET /waiting` tells how much work handed to
 * `waitUntil` is still going on.
 */
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { FrontMcpInstance, LogLevel } from '@frontmcp/sdk';

import { TasksDemoApp } from './apps/tasks-demo';

const port = Number.parseInt(process.env['PORT'] ?? '3132', 10);
const sqlitePath = process.env['TASKS_SQLITE_PATH'];
const accessKey = process.env['TASKS_ACCESS_KEY'];
if (!sqlitePath || !accessKey) throw new Error('TASKS_SQLITE_PATH and TASKS_ACCESS_KEY are required');

async function main(): Promise<void> {
  const handle = await FrontMcpInstance.createFetchHandler({
    info: { name: 'Demo E2E Tasks (fetch handler)', version: '0.1.0' },
    apps: [TasksDemoApp],
    logging: { level: LogLevel.Warn },
    auth: { mode: 'static', tokens: [accessKey as string] },
    transport: { protocol: 'stateless-api' },
    tasks: { enabled: true, defaultPollIntervalMs: 100, sqlite: { path: sqlitePath as string } },
  });

  let waiting = 0;
  const waitUntil = (work: Promise<unknown>): void => {
    waiting++;
    void work.finally(() => waiting--);
  };

  createServer(async (incoming, outgoing) => {
    if (incoming.url === '/waiting') return void outgoing.end(String(waiting));
    if (incoming.url === '/health') return void outgoing.end('ok');
    const hasBody = incoming.method !== 'GET' && incoming.method !== 'HEAD';
    const response = await handle(
      new Request(`http://${incoming.headers.host}${incoming.url}`, {
        method: incoming.method,
        headers: incoming.headers as Record<string, string>,
        ...(hasBody && { body: Readable.toWeb(incoming) as ReadableStream, duplex: 'half' }),
      } as RequestInit),
      { waitUntil },
    );
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) await pipeline(Readable.fromWeb(response.body as never), outgoing);
    else outgoing.end();
  }).listen(port, '127.0.0.1');
}

void main();
