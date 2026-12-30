/**
 * E2E: the OpenAPI adapter reads its document from a URL, on the Workers runtime.
 *
 * The document and the file its schema refers to are at a host name. The Worker reads both when it starts, and a call
 * of the tool reaches the API. It does not poll the document: a Worker that starts later reads it again.
 */
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { Miniflare } from 'miniflare';

import { mkdtemp, rm, runCmd } from '@frontmcp/utils';

const ROOT_DIR = resolve(__dirname, '../../../..');
const FIXTURE_DIR = resolve(__dirname, '../fixture-openapi');
const WRANGLER_BIN = join(ROOT_DIR, 'node_modules', '.bin', 'wrangler');
/** Several times the polling interval of the fixture, so a poller would read the document during a call */
const SLOW_ANSWER_MS = 600;

const filesWith = (operationId: string): Record<string, unknown> => ({
  'https://docs.example.com/openapi.json': {
    openapi: '3.1.0',
    info: { title: 'Orders', version: '1.0.0' },
    paths: {
      '/orders': {
        post: {
          operationId,
          requestBody: { content: { 'application/json': { schema: { $ref: 'order.json#/Order' } } } },
          responses: { 200: { description: 'The order' } },
        },
      },
    },
  },
  'https://docs.example.com/order.json': { Order: { type: 'object', properties: { item: { type: 'string' } } } },
});

/** What the Worker's name lookup gets: an address for each host, and no IPv6 */
function answerName(url: URL): Response {
  const name = url.searchParams.get('name');
  const type = url.searchParams.get('type') === 'A' ? 1 : 28;
  const Answer = type === 1 ? [{ name, type, TTL: 60, data: '93.184.216.34' }] : undefined;
  return Response.json({ Status: 0, Question: [{ name, type }], Answer });
}

describe.each(['2024-09-23', '2026-06-01'])('E2E: an OpenAPI document at a URL, with compatibility date %s', (date) => {
  let bundleDir: string;
  let miniflare: Miniflare;
  let operationId = 'addOrder';
  let requests: string[] = [];
  const log: string[] = [];

  beforeAll(async () => {
    bundleDir = await mkdtemp(join(tmpdir(), 'frontmcp-openapi-'));
    await runCmd(WRANGLER_BIN, ['deploy', '--dry-run', '--compatibility-date', date, '--outdir', bundleDir], {
      cwd: FIXTURE_DIR,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG: 'error', CI: '1' },
    });
    const isolate = (name: string) => ({
      name,
      modulesRoot: bundleDir,
      modules: [{ type: 'ESModule' as const, path: join(bundleDir, 'worker.js') }],
      compatibilityDate: date,
      compatibilityFlags: ['nodejs_compat'],
      outboundService: async (request: { url: string; method: string; json(): Promise<unknown> }) => {
        const url = new URL(request.url);
        if (url.host === 'cloudflare-dns.com') return answerName(url) as never;
        requests.push(`${request.method} ${request.url}`);
        const file = filesWith(operationId)[request.url];
        if (file) return Response.json(file) as never;
        await new Promise((answer) => setTimeout(answer, SLOW_ANSWER_MS));
        return Response.json({ received: await request.json() }) as never;
      },
    });
    miniflare = new Miniflare({
      workers: [isolate('first'), isolate('later')],
      handleStructuredLogs: ({ message }) => {
        log.push(message);
      },
    });
    await miniflare.ready;
  }, 240_000);

  afterAll(async () => {
    await miniflare?.dispose();
    if (bundleDir) await rm(bundleDir, { recursive: true, force: true });
  });

  async function send(method: string, params: Record<string, unknown>, isolate = 'first'): Promise<unknown> {
    const worker = await miniflare.getWorker(isolate);
    const response = await worker.fetch('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return response.json();
  }

  it('makes a tool of an operation whose schema is in another file, and calls it', async () => {
    expect(await send('tools/list', {})).toMatchObject({
      result: { tools: [{ name: 'addOrder', inputSchema: { properties: { item: { type: 'string' } } } }] },
    });
    expect(await send('tools/call', { name: 'addOrder', arguments: { item: 'tea' } })).toMatchObject({
      result: { structuredContent: { status: 200, data: { received: { item: 'tea' } } } },
    });
    expect(requests).toEqual([
      'GET https://docs.example.com/openapi.json',
      'GET https://docs.example.com/order.json',
      'POST https://api.example.com/orders',
    ]);
  }, 60_000);

  it('does not poll the document: only an isolate that starts later sees a change', async () => {
    operationId = 'placeOrder';
    requests = [];

    expect(await send('tools/call', { name: 'placeOrder', arguments: { item: 'tea' } }, 'later')).toMatchObject({
      result: { structuredContent: { status: 200 } },
    });
    expect(await send('tools/list', {})).toMatchObject({ result: { tools: [{ name: 'addOrder' }] } });

    expect(requests).toEqual([
      'GET https://docs.example.com/openapi.json',
      'GET https://docs.example.com/order.json',
      'POST https://api.example.com/orders',
    ]);
    expect(log.filter((line) => line.includes('`polling` does not run'))).toHaveLength(2);
  }, 60_000);
});
