/// <reference types="jest" />
import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';

import { TEST_CLIENT_INFO, type JsonRpcMessage, type TestFetchServer } from './mcp-20260728.helpers';
import { OpenSseStream } from './open-sse-stream.helpers';

let nextStreamId = 1;

/** Send a 2026-07-28 request whose answer stays open (`events/stream`, `subscriptions/listen`), and read it as it comes. */
export async function openRpcStream(
  { handler }: TestFetchServer,
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<OpenSseStream<JsonRpcMessage>> {
  const response = await handler(
    new Request('http://localhost/', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_2026_07_28,
        'mcp-method': method,
        ...(typeof params['name'] === 'string' ? { 'mcp-name': params['name'] } : {}),
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `stream-${nextStreamId++}`,
        method,
        params: {
          ...params,
          _meta: {
            [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
            [MCP_20260728_META.clientInfo]: TEST_CLIENT_INFO,
            [MCP_20260728_META.clientCapabilities]: {},
          },
        },
      }),
    }),
  );
  return new OpenSseStream<JsonRpcMessage>(response);
}
