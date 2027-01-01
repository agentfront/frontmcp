/**
 * E2E: the traces and logs of a Worker reach an OTLP collector in workerd: each request sends its own when it ends,
 * without its client waiting, also from the Durable Object of a session and when the collector fails or hangs.
 */
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { EdgeWorkers } from './helpers/edge-workers';

const ORIGIN = 'https://worker.example.com';
const COLLECTOR_KEY = 'e2e-collector-key';
const HIDDEN_ATTRIBUTE = 'not-for-the-collector';
const WAIT_MS = 5_000;

interface ReceivedExport {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** An OTLP collector on this machine that keeps what it receives. */
class Collector {
  readonly received: ReceivedExport[] = [];
  answer = (response: ServerResponse): unknown => response.end('{}');
  private readonly server: Server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      this.received.push({ path: request.url ?? '', headers: request.headers, body });
      this.answer(response);
    });
  });

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** Waits until what was received at `path` since `from` holds `text`. */
  async waitFor(path: string, text: string, from = 0): Promise<ReceivedExport> {
    for (const deadline = Date.now() + WAIT_MS; Date.now() < deadline;) {
      const found = this.received.slice(from).find((sent) => sent.path === path && sent.body.includes(text));
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`the collector received nothing with ${text} at ${path}`);
  }

  close(): void {
    this.server.closeAllConnections();
    this.server.close();
  }
}

const spanNames = ({ body }: ReceivedExport): string[] =>
  JSON.parse(body).resourceSpans[0].scopeSpans.flatMap(({ spans }: { spans: Array<{ name: string }> }) =>
    spans.map(({ name }) => name),
  );

describe('OTLP export of a Worker (workerd)', () => {
  const collector = new Collector();
  let workers: EdgeWorkers;

  const order = (worker: string, item: string, headers: Record<string, string> = {}) =>
    workers.call(worker, ORIGIN, 'tools/call', { name: 'order', arguments: { item } }, headers);

  beforeAll(async () => {
    const endpoint = await collector.listen();
    const bindings = {
      OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
      OTEL_EXPORTER_OTLP_HEADERS: `x-collector-key=${COLLECTOR_KEY}`,
      OTEL_SERVICE_NAME: 'desk',
      COLLECTOR_KEY,
      MCP_SESSION_SECRET: 'e2e-only-session-secret-0123456789abcdef',
    };
    const durableObjects = { FRONTMCP_SESSIONS: 'FrontMcpSession' };
    workers = await EdgeWorkers.start('fixture-otlp', {
      shop: { bindings, durableObjects },
      failing: { bindings, durableObjects },
      hanging: { bindings, durableObjects },
      respelled: {
        bindings: {
          ...bindings,
          OTEL_EXPORTER_OTLP_HEADERS: 'X-Collector-Key=general-key,content-type=text/plain',
          OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-collector-key=traces-key',
        },
        durableObjects,
      },
    });
  });

  afterAll(async () => {
    await workers?.dispose();
    collector.close();
  });

  beforeEach(() => {
    collector.answer = (response) => response.end('{}');
  });

  it('sends the spans and the logs of a request once each, with the key and without the redacted attribute', async () => {
    await order('shop', 'warm-up');
    await collector.waitFor('/v1/traces', 'POST /');
    await collector.waitFor('/v1/logs', 'warm-up');
    const from = collector.received.length;

    expect((await order('shop', 'desk')).response.status).toBe(200);
    const logs = await collector.waitFor('/v1/logs', 'desk', from);
    const traces = await collector.waitFor('/v1/traces', 'POST /', from);

    expect(collector.received.slice(from)).toHaveLength(2);
    expect(spanNames(traces)).toEqual(expect.arrayContaining(['tool order', 'tools/call', 'POST /']));
    for (const { headers, body } of [logs, traces]) {
      expect(headers['x-collector-key']).toBe(COLLECTOR_KEY);
      expect(body).toContain('{"key":"service.name","value":{"stringValue":"desk"}}');
      expect(body).not.toContain(HIDDEN_ATTRIBUTE);
      expect(body).not.toContain(COLLECTOR_KEY);
    }
    const [span] = JSON.parse(traces.body).resourceSpans[0].scopeSpans[0].spans;
    expect(logs.body).toContain(span.traceId);
    const startedAt = Number(BigInt(span.startTimeUnixNano) / 1_000_000n);
    expect(Math.abs(Date.now() - startedAt)).toBeLessThan(60_000);
  });

  it('sends one value for each header that is configured in two spellings', async () => {
    const from = collector.received.length;

    await order('respelled', 'respelled-desk');

    const { headers } = await collector.waitFor('/v1/traces', 'tool order', from);
    expect(headers).toMatchObject({ 'x-collector-key': 'traces-key', 'content-type': 'application/json' });
  });

  it('sends the records of a call that a session answers in its Durable Object', async () => {
    const protocol = { 'mcp-protocol-version': '2025-06-18' };
    const { response } = await workers.call(
      'shop',
      ORIGIN,
      'initialize',
      { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0.0' } },
      protocol,
    );
    const session = { ...protocol, 'mcp-session-id': response.headers.get('mcp-session-id') ?? '' };
    expect(session['mcp-session-id']).not.toBe('');

    const { result } = await order('shop', 'session-desk', session);

    expect(result).toMatchObject({ structuredContent: { placed: true } });
    await collector.waitFor('/v1/logs', 'session-desk');
  });

  it('sends each of many concurrent requests completely', async () => {
    const items = Array.from({ length: 20 }, (_, index) => `concurrent-${index}-`);

    await Promise.all(items.map((item) => order('shop', item)));

    await Promise.all(items.map((item) => collector.waitFor('/v1/logs', item)));
  });

  it('does not send logs again that the collector refused for good, and prints no key', async () => {
    collector.answer = (response) => response.writeHead(401).end(`no such key: ${COLLECTOR_KEY}`);
    const from = collector.received.length;
    expect((await order('failing', 'refused-desk')).response.status).toBe(200);
    await collector.waitFor('/v1/logs', 'refused-desk', from);
    collector.answer = (response) => response.end('{}');
    const laterFrom = collector.received.length;

    await order('failing', 'next-desk');

    const { body } = await collector.waitFor('/v1/logs', 'next-desk', laterFrom);
    expect(body).not.toContain('refused-desk');
    expect(workers.log).toMatch(/Export failed: HTTP 401 \(\d+ entries dropped\) — no such key: \[REDACTED\]/);
    expect(workers.log).not.toContain(COLLECTOR_KEY);
  });

  it('sends the logs of a collector that is unavailable again with a later request', async () => {
    collector.answer = (response) => response.writeHead(503).end('starting');
    const from = collector.received.length;
    expect((await order('failing', 'waiting-desk')).response.status).toBe(200);
    await collector.waitFor('/v1/logs', 'waiting-desk', from);
    collector.answer = (response) => response.end('{}');
    const retriedFrom = collector.received.length;

    // Longer than the pause before an export is sent again
    await new Promise((resolve) => setTimeout(resolve, 5_500));
    await order('failing', 'later-desk');

    const { body } = await collector.waitFor('/v1/logs', 'later-desk', retriedFrom);
    expect(body).toContain('waiting-desk');
  });

  it('answers at once while the collector hangs', async () => {
    const waiting: ServerResponse[] = [];
    collector.answer = (response) => waiting.push(response);
    await order('hanging', 'first-hanging');
    await collector.waitFor('/v1/logs', 'first-hanging');

    const startedAt = Date.now();
    const { response } = await order('hanging', 'second-hanging');

    expect([response.status, Date.now() - startedAt < 1_000]).toEqual([200, true]);
    await collector.waitFor('/v1/logs', 'second-hanging');
    waiting.forEach((held) => held.end('{}'));
  });
});
