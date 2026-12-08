/**
 * Under MCP 2026-07-28, a tool call that reports progress is answered with an SSE stream the host drains after
 * `http:request` returns. The closing stages of `http:request` and their hooks run once that stream ends, so after
 * the tool (BC2-013).
 */
import 'reflect-metadata';

import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';

import {
  createTestFetchServer,
  rpc20260728,
  TEST_CLIENT_INFO,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import {
  App,
  FlowHooksOf,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Plugin,
  Tool,
  ToolContext,
  type LogRecord,
} from '../../../common';
import { FrontMcpContextStorage } from '../../../context';

const HttpHook = FlowHooksOf('http:request');
const events: string[] = [];
const warnings: string[] = [];

@LogTransport({ name: 'FinalizeAfterStreamWarnings', description: 'Keeps warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

@Tool({ name: 'export_tickets', inputSchema: {} })
class ExportTicketsTool extends ToolContext {
  async execute() {
    events.push('tool:start');
    await this.progress(1, 2);
    events.push('tool:end');
    return { exported: true };
  }
}

let releaseStuck: () => void = () => undefined;

/** Reports progress, then waits on a read that settles only when the test releases it. */
@Tool({ name: 'stuck_export', inputSchema: {} })
class StuckExportTool extends ToolContext {
  async execute() {
    await this.progress(1, 2);
    await new Promise<void>((resolve) => (releaseStuck = resolve));
    return { exported: true };
  }
}

const closingFlows: Array<string | undefined> = [];

@Plugin({ name: 'request-audit' })
class RequestAudit {
  @HttpHook.Did('finalize')
  closed(ctx: { get<T>(token: unknown): T }) {
    events.push('http:finalize');
    closingFlows.push(ctx.get<FrontMcpContextStorage>(FrontMcpContextStorage).getStore()?.flow?.name);
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ExportTicketsTool, StuckExportTool] })
class DeskApp {}

function createServer(heartbeatMs?: false): Promise<TestFetchServer> {
  return createTestFetchServer({
    info: { name: 'finalize-after-stream', version: '1.0.0' },
    apps: [DeskApp],
    plugins: [RequestAudit],
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    ...(heartbeatMs === false ? { transport: { sse: { heartbeatMs } } } : {}),
  });
}

async function exportTickets(server: TestFetchServer) {
  const response = await rpc20260728(
    server.handler,
    'tools/call',
    { name: 'export_tickets', arguments: {} },
    { meta: { progressToken: 'export-1' } },
  );
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  expect(response.message.result?.['structuredContent']).toEqual({ exported: true });
  return response;
}

describe('the closing stages of http:request for a 2026-07-28 call answered with a stream', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createServer();
  });

  afterAll(async () => {
    await disposeServers([server]);
  });

  beforeEach(() => {
    events.length = 0;
    warnings.length = 0;
  });

  it('run once the stream ends, after the tool, by default', async () => {
    await exportTickets(server);

    expect(events).toEqual(['tool:start', 'tool:end', 'http:finalize']);
    expect(warnings.filter((message) => message.includes('closing stages'))).toEqual([]);
  });

  it('run in the flow they close: the context names http:request', async () => {
    closingFlows.length = 0;
    await exportTickets(server);

    expect(closingFlows).toEqual(['http:request']);
  });

  it.each([
    ['with keep-alives', undefined],
    ['without keep-alives', false as const],
  ])('run once when the client cancels the stream while the tool is still working, %s', async (_label, heartbeat) => {
    const cancelling = heartbeat === false ? await createServer(false) : server;
    const response = await cancelling.handler(
      new Request('http://localhost/', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': PROTOCOL_2026_07_28,
          'mcp-method': 'tools/call',
          'mcp-name': 'stuck_export',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 41,
          method: 'tools/call',
          params: {
            name: 'stuck_export',
            arguments: {},
            _meta: {
              [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
              [MCP_20260728_META.clientInfo]: TEST_CLIENT_INFO,
              [MCP_20260728_META.clientCapabilities]: {},
              progressToken: 'stuck-1',
            },
          },
        }),
      }),
    );
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('notifications/progress');
    // The next read waits on the tool, which is still working
    const pending = reader.read();

    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(events.filter((event) => event === 'http:finalize')).toHaveLength(1);
    releaseStuck();
    await pending.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.filter((event) => event === 'http:finalize')).toHaveLength(1);
    if (cancelling !== server) await disposeServers([cancelling]);
  });

  it('leave an answer that is not streamed as it is', async () => {
    const { message, headers } = await rpc20260728(server.handler, 'tools/call', {
      name: 'export_tickets',
      arguments: {},
    });

    expect(headers.get('content-type')).toContain('application/json');
    expect(message.result?.['structuredContent']).toEqual({ exported: true });
    expect(events).toEqual(['tool:start', 'tool:end', 'http:finalize']);
  });
});
