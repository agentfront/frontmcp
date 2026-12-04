/**
 * A `traceparent` in a request's `_meta` (SEP-414) is the request's trace context when the request has no
 * `traceparent` header, so a tool's spans and logs join the client's trace.
 */
import 'reflect-metadata';

import { App, LogLevel, Tool, ToolContext } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

const PROTOCOL = '2026-07-28';
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

@Tool({ name: 'trace_id', inputSchema: {} })
class TraceIdTool extends ToolContext {
  async execute() {
    return { traceId: this.context.traceContext.traceId };
  }
}

@App({ id: 'ops', name: 'Ops', tools: [TraceIdTool] })
class OpsApp {}

function callTool(handler: (request: Request) => Promise<Response>, headers: Record<string, string> = {}) {
  return handler(
    new Request('http://localhost/', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL,
        'mcp-method': 'tools/call',
        'mcp-name': 'trace_id',
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'trace_id',
          arguments: {},
          _meta: {
            'io.modelcontextprotocol/protocolVersion': PROTOCOL,
            'io.modelcontextprotocol/clientInfo': { name: 'trace-spec', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
            traceparent: TRACEPARENT,
          },
        },
      }),
    }),
  );
}

/** The trace id the tool saw, from its text result. */
async function toolTraceId(response: Response): Promise<string> {
  const body = (await response.json()) as { result: { content: Array<{ text: string }> } };
  return (JSON.parse(body.result.content[0].text) as { traceId: string }).traceId;
}

describe('traceparent in _meta', () => {
  let handler: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    handler = await FrontMcpInstance.createFetchHandler({
      info: { name: 'trace-meta', version: '1.0.0' },
      apps: [OpsApp],
      logging: { level: LogLevel.Off },
    });
  });

  it('becomes the trace context of the request', async () => {
    expect(await toolTraceId(await callTool(handler))).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
  });

  it('gives way to a traceparent header', async () => {
    const response = await callTool(handler, {
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    });

    expect(await toolTraceId(response)).toBe('0af7651916cd43dd8448eb211c80319c');
  });
});
