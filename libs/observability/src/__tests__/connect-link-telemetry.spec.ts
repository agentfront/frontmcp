/**
 * A connect or authorization link is for the user only: the tool's answer carries it, while the span (status and
 * `exception` event) and the request log record the error's message without it.
 */
import { diag, DiagLogLevel, trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';

import { AuthorizationRequiredError, ToolCredentialsRequiredError } from '@frontmcp/sdk';

import type { TracingOptions } from '../otel/otel.types';
import { onToolDidFinalize, onToolWillExecute, onToolWillParse } from '../plugin/observability.hooks';
import { completeRequestLog, recordRequestLogFailure, startRequestLog } from '../request-log/request-log.hooks';
import type { RequestLog } from '../request-log/request-log.types';

const CONNECT_LINK = 'https://desk.example.com/oauth/connect?token=link-for-the-user-only';

const TRACING: TracingOptions = {
  httpSpans: true,
  executionSpans: true,
  hookSpans: false,
  fetchSpans: true,
  flowStageEvents: true,
};

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
diag.setLogger({ debug() {}, info() {}, warn() {}, error() {}, verbose() {} }, DiagLogLevel.NONE);
trace.setGlobalTracerProvider(provider);

afterAll(async () => {
  await provider.shutdown();
});

function toolFlow() {
  const store = new Map<symbol, unknown>();
  const context = {
    requestId: 'req-1',
    sessionId: 'session-1',
    scopeId: 'root',
    traceContext: { traceId: 'a'.repeat(32), parentId: 'b'.repeat(16), traceFlags: 1 },
    authInfo: {},
    metadata: { customHeaders: {} },
    get: (key: symbol) => store.get(key),
    set: (key: symbol, value: unknown) => store.set(key, value),
  };
  const get = (token: unknown) => (token === Symbol.for('frontmcp:CONTEXT') ? context : undefined);
  return {
    http: {
      get,
      rawInput: { request: { method: 'POST', path: '/mcp', body: { method: 'tools/call' } } },
      state: {} as Record<string | symbol, unknown>,
    },
    tool: { get, state: { input: { name: 'deploy', arguments: {} } } as Record<string | symbol, unknown> },
  };
}

describe('a connect link in telemetry', () => {
  beforeEach(() => exporter.reset());

  it.each([
    [
      'ToolCredentialsRequiredError',
      new ToolCredentialsRequiredError({ toolId: 'deploy', providers: ['github'], authUrl: CONNECT_LINK }),
    ],
    [
      'AuthorizationRequiredError',
      new AuthorizationRequiredError({ appId: 'billing', toolId: 'deploy', authUrl: CONNECT_LINK }),
    ],
  ])('reaches the user in the answer of %s, never a span or the request log', async (_name, error) => {
    const logs: RequestLog[] = [];
    const { http, tool } = toolFlow();
    startRequestLog(http, { onRequestComplete: (log) => void logs.push(log) });

    onToolWillParse(TRACING, tool);
    onToolWillExecute(TRACING, tool);
    tool.state['flowError'] = error;
    onToolDidFinalize(tool);
    recordRequestLogFailure(tool);
    await completeRequestLog(http);

    expect(error.getPublicMessage()).toContain(CONNECT_LINK);
    const spans = exporter.getFinishedSpans();
    expect(spans.map((span) => span.status.message)).toContain(error.message);
    expect(JSON.stringify(spans.map(({ status, events }) => ({ status, events })))).not.toContain(CONNECT_LINK);
    expect(logs[0]?.error?.message).toBe(error.message);
    expect(JSON.stringify(logs)).not.toContain(CONNECT_LINK);
  });
});
