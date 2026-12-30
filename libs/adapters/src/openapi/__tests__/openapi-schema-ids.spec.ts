/** The Zod schemas of a spec whose JSON Schemas have an `id` are in no global registry: a spec is read again and again. */
import 'reflect-metadata';

import type { McpOpenAPITool } from 'mcp-from-openapi';

import { z } from '@frontmcp/lazy-zod';

import { createOpenApiTool } from '../openapi.tool';
import { createMockLogger } from './fixtures';

it('keeps no schema with an id in the global registry', () => {
  const tool = {
    name: 'createTicket',
    inputSchema: { id: 'ticket', type: 'object', properties: { title: { id: 'title', type: 'string' } } },
    mapper: [{ inputKey: 'title', type: 'query', key: 'title', required: false }],
    metadata: { path: '/tickets', method: 'get' },
  } as unknown as McpOpenAPITool;
  createOpenApiTool(tool, { name: 'desk', baseUrl: 'https://api.example.com', spec: {} as never }, createMockLogger());

  const { _idmap } = z.globalRegistry as unknown as { _idmap: Map<string, unknown> };
  expect([..._idmap.keys()]).toEqual([]);
});
