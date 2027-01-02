import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { App, LogLevel, Tool, ToolContext } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

let giveReports: () => void = () => undefined;
let reportsAfter: Promise<void> = Promise.resolve();

@Tool({ name: 'report', inputSchema: {} })
class ReportTool extends ToolContext {
  async execute() {
    await reportsAfter;
    return { report: 'r'.repeat(256 * 1024) };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ReportTool] })
class DeskApp {}

let server: http.Server;
let port: number;

beforeAll(async () => {
  const handler = (await FrontMcpInstance.createHandler({
    info: { name: 'legacy-sse-unread-stream', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    transport: { protocol: 'legacy', sse: { maxUnsentBytes: 1024 * 1024 } },
  })) as http.RequestListener;
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
});

/** Opens the SSE stream: the response to read, and the path its messages go to. */
function openStream(): Promise<{ stream: http.IncomingMessage; path: string }> {
  return new Promise((resolve, reject) => {
    const headers = { accept: 'text/event-stream' };
    http
      .get({ host: '127.0.0.1', port, path: '/sse', headers }, (stream) => {
        stream.once('data', (event: Buffer) => {
          const path = /data: (\S+)/.exec(event.toString())?.[1] ?? '';
          resolve({ stream, path });
        });
      })
      .on('error', reject);
  });
}

async function post(
  path: string,
  message: object,
): Promise<{ status: number; retryAfter: string | null; body: string }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', ...message }),
  });
  return { status: response.status, retryAfter: response.headers.get('retry-after'), body: await response.text() };
}

const call = { method: 'tools/call', params: { name: 'report', arguments: {} } };

it('answers a request 503 while its client is behind on its stream, and takes it once the client has read', async () => {
  const { stream, path } = await openStream();
  const clientInfo = { name: 'test', version: '1.0.0' };
  await post(path, {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo },
  });
  stream.pause();

  let id = 2;
  let answer = await post(path, { id: id++, ...call });
  for (; answer.status === 202 && id < 40; id++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    answer = await post(path, { id, ...call });
  }
  expect(answer).toMatchObject({ status: 503, retryAfter: '1' });
  expect(JSON.parse(answer.body)).toMatchObject({ id: id - 1, error: { data: { code: 'STREAM_NOT_READ' } } });
  // A notification adds nothing to the stream
  expect((await post(path, { method: 'notifications/initialized' })).status).toBe(202);

  stream.resume();
  let status = 503;
  for (let tries = 0; status === 503 && tries < 200; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    status = (await post(path, { id: id++, method: 'ping' })).status;
  }
  expect(status).toBe(202);
  stream.destroy();
});

it('gives a client that reads every answer, also when more than the limit is ready at once', async () => {
  const { stream, path } = await openStream();
  let text = '';
  stream.on('data', (chunk: Buffer) => (text += chunk.toString('latin1')));
  const clientInfo = { name: 'test', version: '1.0.0' };
  await post(path, {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo },
  });
  reportsAfter = new Promise((resolve) => (giveReports = resolve));
  const ids = [2, 3, 4, 5, 6, 7];
  for (const id of ids) expect((await post(path, { id, ...call })).status).toBe(202);
  giveReports();

  const answered = () => ids.filter((id) => new RegExp(`"id":${id}[,}]`).test(text));
  for (let tries = 0; answered().length < ids.length && tries < 500; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(answered()).toEqual(ids);
  expect((await post(path, { id: 8, method: 'ping' })).status).toBe(202);
  stream.destroy();
});
