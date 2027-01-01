/** Which header parameters of a document are inputs: none that the HTTP client, a credential or a proxy sets. */
import type { McpOpenAPITool } from 'mcp-from-openapi';

import { FrontMcpToolTokens } from '@frontmcp/sdk';

import OpenapiAdapter from '../openapi.adapter';
import { isReservedHeader, withoutReservedInputs } from '../openapi.header-names';
import { createMockLogger } from './fixtures';

describe('isReservedHeader', () => {
  it.each(['Host', 'TE', 'Authorization', 'cookie', 'X-Forwarded-Port', 'X-Original-URL', 'x_http_method_override'])(
    'is true for %s',
    (name) => expect(isReservedHeader(name)).toBe(true),
  );

  it.each(['X-Trace', 'X-Tenant-Id', 'Idempotency-Key', 'If-Match', 'X-Forwarded', 'Hostname'])(
    'is false for %s',
    (name) => expect(isReservedHeader(name)).toBe(false),
  );
});

describe('withoutReservedInputs', () => {
  const tool = {
    name: 'act',
    inputSchema: { type: 'object', properties: { ip: {}, key: {}, q: {} }, required: ['ip', 'q'] },
    mapper: [
      { inputKey: 'ip', type: 'header', key: 'X-Real-IP' },
      { inputKey: 'key', type: 'header', key: 'Authorization', security: { scheme: 'login', type: 'http' } },
      { inputKey: 'q', type: 'query', key: 'X-Real-IP' },
    ],
  } as unknown as McpOpenAPITool;

  it('leaves out the input and its entry, and keeps credentials and parameters in other places', () => {
    const { inputSchema, mapper } = withoutReservedInputs(tool);

    expect(inputSchema).toEqual({ type: 'object', properties: { key: {}, q: {} }, required: ['q'] });
    expect(mapper.map(({ inputKey }) => inputKey)).toEqual(['key', 'q']);
  });

  it('gives a tool without such an input back as it is', () => {
    const rest = { ...tool, mapper: tool.mapper.slice(1) };

    expect(withoutReservedInputs(rest)).toBe(rest);
  });
});

it('a header that names the client is no input of a tool', async () => {
  const parameters = ['X-Real-IP', 'True-Client-IP', 'X-Trace'].map((name) => ({
    name,
    in: 'header' as const,
    required: true,
    schema: { type: 'string' as const },
  }));
  const get = { operationId: 'listItems', parameters, responses: { '200': { description: 'ok' } } };
  const adapter = new OpenapiAdapter({
    name: 'shop',
    baseUrl: 'https://api.example.com',
    spec: { openapi: '3.0.0', info: { title: 'Shop', version: '1' }, paths: { '/items': { get } } },
    logger: createMockLogger(),
  });

  const { tools = [] } = await adapter.fetch();

  const metadata = (tools[0] as unknown as Record<symbol, { rawInputSchema?: unknown }>)[FrontMcpToolTokens.metadata];
  expect(metadata.rawInputSchema).toMatchObject({ required: ['X-Trace'] });
  expect(JSON.stringify(metadata.rawInputSchema)).not.toContain('Client-IP');
});
