/**
 * A list request that fails still ends its span, with status ERROR. List flows have no finalize stage, and the
 * span used to end in a Did hook of the last stage (`parseTools`), which a failure skips: the span stayed open.
 */
import 'reflect-metadata';

import { diag, DiagLogLevel, SpanStatusCode, trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';

import { App, FlowHooksOf, FrontMcpInstance, LogLevel, Plugin, Tool, ToolContext } from '@frontmcp/sdk';

import ObservabilityPlugin from '../plugin/observability.plugin';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
diag.setLogger({ debug() {}, info() {}, warn() {}, error() {}, verbose() {} }, DiagLogLevel.NONE);
trace.setGlobalTracerProvider(provider);

const ListToolsHook = FlowHooksOf('tools:list-tools');
let failListing = false;

/** Fails the listing after its span started, before its last stage. */
@Plugin({ name: 'catalog-outage' })
class CatalogOutage {
  @ListToolsHook.Will('findTools')
  failWhenAsked() {
    if (failListing) throw new Error('the tool catalog is unavailable');
  }
}

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return 'pong';
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool], plugins: [CatalogOutage] })
class DeskApp {}

function listTools(): Request {
  return new Request('https://desk.example.com/', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/list',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
    }),
  });
}

describe('tools/list span', () => {
  let handler: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    handler = await FrontMcpInstance.createFetchHandler({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
      plugins: [ObservabilityPlugin.init({ tracing: { startupReport: false } })],
    });
  });

  beforeEach(() => {
    exporter.reset();
  });

  afterAll(async () => {
    failListing = false;
    await provider.shutdown();
  });

  it('ends OK when the listing succeeds', async () => {
    failListing = false;
    await (await handler(listTools())).text();

    const span = exporter.getFinishedSpans().find((finished) => finished.name === 'tools/list');
    expect(span).toBeDefined();
    expect(span?.status.code).not.toBe(SpanStatusCode.ERROR);
  });

  it('ends with ERROR when a stage fails before the last one', async () => {
    failListing = true;
    await (await handler(listTools())).text();

    const span = exporter.getFinishedSpans().find((finished) => finished.name === 'tools/list');
    expect(span).toBeDefined();
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
  });
});
