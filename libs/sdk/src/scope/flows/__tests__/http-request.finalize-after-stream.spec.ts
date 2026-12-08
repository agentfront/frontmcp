/**
 * Under MCP 2026-07-28, a tool call that reports progress is answered with an SSE stream the host drains after
 * `http:request` returns. The closing stages of `http:request` and their hooks run once that stream ends, so after
 * the tool (BC2-013).
 */
import 'reflect-metadata';

import {
  createTestFetchServer,
  rpc20260728,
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

@Plugin({ name: 'request-audit' })
class RequestAudit {
  @HttpHook.Did('finalize')
  closed() {
    events.push('http:finalize');
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ExportTicketsTool] })
class DeskApp {}

function createServer(): Promise<TestFetchServer> {
  return createTestFetchServer({
    info: { name: 'finalize-after-stream', version: '1.0.0' },
    apps: [DeskApp],
    plugins: [RequestAudit],
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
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
