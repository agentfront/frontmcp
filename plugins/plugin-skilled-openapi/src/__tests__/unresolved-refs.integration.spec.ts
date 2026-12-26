/** An operation whose input schema has a `$ref` that leads outside it is called like every other one. */
import 'reflect-metadata';

import { FrontMcpInstance, LogLevel, type CallToolResult, type DirectMcpServer } from '@frontmcp/sdk';

import { SkilledOpenApiPlugin } from '../index';

const bodyInputs = { customer: true, amount: true, mode: false, note: false };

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
      name: 'Invoices',
      description: 'Create invoices.',
      instructions: '# Invoices',
      operationIds: ['createInvoice'],
    },
  ],
  operations: {
    createInvoice: {
      operationId: 'createInvoice',
      serviceId: 'billing',
      httpMethod: 'POST',
      pathTemplate: '/invoices',
      inputSchema: {
        type: 'object',
        properties: {
          customer: { $ref: './crm.json#/Customer' },
          amount: { type: 'number' },
          mode: { enum: ['test', 'live'] },
          note: { type: 'string', default: 'none' },
        },
        required: ['customer', 'amount'],
      },
      outputSchema: { type: 'object' },
      mapper: Object.entries(bodyInputs).map(([key, required]) => ({ inputKey: key, type: 'body', key, required })),
      authBindingRef: 'none',
    },
  },
};

const sent: unknown[] = [];
const originalFetch = global.fetch;
let server: DirectMcpServer;

beforeAll(async () => {
  global.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ id: 'inv_1' });
  }) as typeof fetch;
  server = await FrontMcpInstance.createDirect({
    info: { name: 'billing', version: '1.0.0' },
    apps: [],
    plugins: [SkilledOpenApiPlugin.init({ source: { type: 'inline', content: bundle }, requireSignature: false })],
    logging: { level: LogLevel.Off },
  } as never);
});

afterAll(async () => {
  global.fetch = originalFetch;
  await server?.dispose();
});

it('calls an operation with any value for a $ref that leads outside its schema, and with the defaults', async () => {
  const input = { customer: { vip: true }, amount: 5, mode: 'live' };
  const result = (await server.callTool('execute_action', { actionId: 'createInvoice', input })) as CallToolResult;

  expect(result.structuredContent).toEqual({ id: 'inv_1' });
  expect(sent).toEqual([{ ...input, note: 'none' }]);
});
