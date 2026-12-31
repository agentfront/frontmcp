// The server's default time limit of a call counts the time the call waits for a free place at the host.
import 'reflect-metadata';

import { FrontMcpInstance, LogLevel, type CallToolResult, type DirectMcpServer } from '@frontmcp/sdk';

import { SkilledOpenApiPlugin } from '../index';

const bundle = {
  schemaVersion: 1,
  bundleId: 'acme:billing',
  version: '1.0.0',
  generatedAt: '2026-09-01T12:00:00.000Z',
  sourceDigest: '0'.repeat(64),
  services: [{ id: 'billing', baseUrl: 'https://203.0.113.10/v1' }],
  authBindings: { none: { kind: 'none' } },
  skills: [
    {
      id: 'invoices',
      name: 'invoices',
      description: 'Look up invoices.',
      instructions: '# Invoices',
      operationIds: ['getInvoice'],
    },
  ],
  operations: {
    getInvoice: {
      operationId: 'getInvoice',
      serviceId: 'billing',
      httpMethod: 'GET',
      pathTemplate: '/invoices/{id}',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      outputSchema: { type: 'object' },
      mapper: [{ inputKey: 'id', type: 'path', key: 'id', required: true }],
      authBindingRef: 'none',
    },
  },
};

const originalFetch = global.fetch;
const globals = globalThis as Record<string, unknown>;
let server: DirectMcpServer | undefined;

afterEach(async () => {
  global.fetch = originalFetch;
  delete globals['EdgeRuntime'];
  await server?.dispose();
});

describe.each(['Node.js', 'an edge runtime'])('a call that waits for a free place, on %s', (runtime) => {
  it("ends at the server's default time limit, and is not sent", async () => {
    const sent: string[] = [];
    let answerFirst!: () => void;
    global.fetch = (async (input: string | URL | Request) => {
      sent.push(String(input));
      await new Promise<void>((resolve) => (answerFirst = resolve));
      return Response.json({ status: 'paid' });
    }) as typeof fetch;
    server = await FrontMcpInstance.createDirect({
      info: { name: 'billing', version: '1.0.0' },
      apps: [],
      plugins: [
        SkilledOpenApiPlugin.init({
          source: { type: 'inline', content: bundle },
          requireSignature: false,
          outbound: { maxConcurrencyPerHost: 1 },
        }),
      ],
      throttle: { enabled: true, defaultTimeout: { executeMs: 1_000 } },
      logging: { level: LogLevel.Off },
    } as never);
    if (runtime !== 'Node.js') globals['EdgeRuntime'] = 'edge-runtime';
    const call = (id: string) =>
      server?.callTool('execute_action', { actionId: 'getInvoice', input: { id } }) as Promise<CallToolResult>;

    const first = call('inv_1');
    while (sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    const second = await call('inv_2');
    answerFirst();
    await first;

    expect(second.isError).toBe(true);
    expect(JSON.stringify(second)).toMatch(/timed? ?out/i);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(sent).toEqual(['https://203.0.113.10/v1/invoices/inv_1']);
  });
});
