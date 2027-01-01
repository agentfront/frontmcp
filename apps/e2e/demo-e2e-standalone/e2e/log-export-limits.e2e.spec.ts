/**
 * E2E: what waits for a slow OTLP collector has a limit in size. Long texts arrive shortened, the newest lines are kept,
 * and the server's error output names how many others were dropped.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { McpTestClient, TestServer } from '@frontmcp/testing';

const MAX_KEPT_CHARACTERS = 8_000_000;

interface LogRecord {
  body: { stringValue: string };
  attributes: Array<{ key: string; value: { stringValue?: string } }>;
}

async function until(condition: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waited too long');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('An OTLP log sink with a slow collector', () => {
  let collector: Server;
  let server: TestServer;
  let client: McpTestClient;
  let isSlow: boolean;
  let waiting: ServerResponse[];
  let exports: string[];

  const records = () =>
    exports.flatMap((body) => JSON.parse(body).resourceLogs[0].scopeLogs[0].logRecords as LogRecord[]);
  const messages = () => records().map(({ body }) => body.stringValue);
  const linesArrived = () => messages().filter((message) => message.startsWith('line-'));
  const linesDropped = () =>
    server
      .getLogs()
      .flatMap((text) => [...text.matchAll(/waited for the collector: (\d+) entries dropped/g)])
      .reduce((total, [, count]) => total + Number(count), 0);

  const answerAll = () => {
    isSlow = false;
    for (const response of waiting.splice(0)) response.end('{}');
  };

  beforeEach(async () => {
    isSlow = true;
    waiting = [];
    exports = [];
    collector = createServer((request, response) => {
      let body = '';
      request.on('data', (part) => (body += part));
      request.on('end', () => {
        exports.push(body);
        if (isSlow) waiting.push(response);
        else response.end('{}');
      });
    });
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-standalone/src/main-log-export.ts',
      project: 'demo-e2e-standalone',
      env: { LOG_COLLECTOR: `http://127.0.0.1:${(collector.address() as AddressInfo).port}`, NODE_ENV: 'test' },
    });
    client = await McpTestClient.create({ baseUrl: server.info.baseUrl, publicMode: true }).buildAndConnect();
  });

  afterEach(async () => {
    answerAll();
    await client?.disconnect();
    await server?.stop();
    collector.closeAllConnections();
    await new Promise((resolve) => collector.close(resolve));
  });

  it('receives shortened texts and the newest lines, and the server reports how many it dropped', async () => {
    const long = { texts: 40, characters: 40_000 };
    await client.tools.call('write-lines', { from: 0, lines: 3, ...long });
    await until(() => waiting.length > 0);
    await client.tools.call('write-lines', { from: 3, lines: 12, ...long });
    answerAll();
    await until(() => linesArrived().includes('line-14'));
    await until(() => linesArrived().length + linesDropped() === 15);

    expect(linesDropped()).toBeGreaterThan(5);
    expect(linesArrived().at(-1)).toBe('line-14');
    expect(exports.reduce((total, body) => total + body.length, 0)).toBeLessThan(MAX_KEPT_CHARACTERS * 1.01);
    const texts = records().flatMap(({ attributes }) => attributes.filter(({ key }) => key.startsWith('text')));
    expect(new Set(texts.map(({ value }) => value.stringValue?.length))).toEqual(new Set([32_768]));
  });

  it('receives the values of a line with many empty attributes, a very large integer shortened', async () => {
    answerAll();
    await client.tools.call('write-sparse-line', {});
    await until(() => messages().includes('sparse'));

    const line = records().find(({ body }) => body.stringValue === 'sparse');
    const valueOf = (name: string) => line?.attributes.find(({ key }) => key === name)?.value.stringValue;
    expect(valueOf('order')).toBe('A-17');
    expect(valueOf('count')).toBe(`1${'0'.repeat(32_767)}`);
  });
});
