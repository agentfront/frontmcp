import { McpTestClient } from '../../client/mcp-test-client';
import type { ToolResultWrapper } from '../../client/mcp-test-client.types';
import { mcpMatchers } from '../mcp-matchers';

import type {} from '../matcher-types';

expect.extend(mcpMatchers);

const BASE_URL = 'http://localhost:3006';

const invalidInputToolResult = {
  content: [{ type: 'text', text: 'Invalid input: validation failed' }],
  isError: true,
  _meta: { errorId: 'err_0123456789abcdef', code: 'INVALID_INPUT', timestamp: '2026-01-01T00:00:00.000Z' },
};

function stubServerReturningToolError(): void {
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const message = JSON.parse(String(init?.body)) as { id?: number; method?: string };
    if (message.method === 'initialize') {
      const result = {
        protocolVersion: '2025-06-18',
        capabilities: {},
        serverInfo: { name: 'test', version: '1.0.0' },
      };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (message.method === 'tools/call') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: invalidInputToolResult }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(null, { status: 202 });
  }) as typeof fetch;
}

async function callToolWithMissingInput(): Promise<ToolResultWrapper> {
  stubServerReturningToolError();
  const mcp = McpTestClient.create({ baseUrl: BASE_URL, publicMode: true }).build();
  await mcp.connect();
  return mcp.tools.call('add', { a: 5 });
}

describe('toBeError with tool error codes', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('passes for an isError tool result whose _meta.code equals the expected code', async () => {
    const result = await callToolWithMissingInput();

    expect(result.isError).toBe(true);
    expect(result).toBeError('INVALID_INPUT');
  });

  it('names the received _meta.code when the expected code differs', async () => {
    const result = await callToolWithMissingInput();

    expect(() => expect(result).toBeError('NOT_FOUND')).toThrow(/INVALID_INPUT/);
  });

  it('still matches a numeric JSON-RPC code against the error code', async () => {
    const result = await callToolWithMissingInput();

    expect(() => expect(result).toBeError(-32602)).toThrow(/Expected error code -32602, but got undefined/);
  });
});

describe('toBeError with the data.code of a JSON-RPC error', () => {
  const failedRead = {
    isError: true,
    error: {
      code: -32603,
      message: 'Internal FrontMCP error',
      data: { code: 'RESOURCE_READ_ERROR', errorId: 'err_1' },
    },
  } as unknown as ToolResultWrapper;

  it('matches a FrontMCP code against data.code when there is no _meta.code', () => {
    expect(failedRead).toBeError('RESOURCE_READ_ERROR');
    expect(failedRead).toBeError(-32603);
  });

  it('names the received data.code when the expected code differs', () => {
    expect(() => expect(failedRead).toBeError('RESOURCE_NOT_FOUND')).toThrow(/RESOURCE_READ_ERROR/);
  });
});

describe('a tools/call answered with a JSON-RPC error (an unknown tool, #1704)', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('is an error whose code, data.code and message a test reads like a tool result', async () => {
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const message = JSON.parse(String(init?.body)) as { id?: number; method?: string };
      const body =
        message.method === 'initialize'
          ? {
              result: {
                protocolVersion: '2025-06-18',
                capabilities: {},
                serverInfo: { name: 'test', version: '1.0.0' },
              },
            }
          : message.method === 'tools/call'
            ? {
                error: {
                  code: -32602,
                  message: 'MCP error -32602: Tool "nope" not found',
                  data: { code: 'TOOL_NOT_FOUND', tool: 'nope' },
                },
              }
            : undefined;
      if (!body) return new Response(null, { status: 202 });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...body }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const mcp = McpTestClient.create({ baseUrl: BASE_URL, publicMode: true }).build();
    await mcp.connect();

    const result = await mcp.tools.call('nope', {});

    expect(result).toBeError(-32602);
    expect(result).toBeError('TOOL_NOT_FOUND');
    expect(result).toHaveTextContent('not found');
  });
});
