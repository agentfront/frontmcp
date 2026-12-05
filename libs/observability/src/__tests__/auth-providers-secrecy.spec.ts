/**
 * A credential kept with `this.authProviders` is never in a tool result, a log line, a structured log entry, a trace
 * span or a credential change event, while it is set, used, rotated and revoked (#1631).
 */
import 'reflect-metadata';

import { inspect } from 'node:util';

import { diag, DiagLogLevel, trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';

import {
  App,
  CREDENTIAL_CHANGES,
  FrontMcpInstance,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type CredentialChangeEvent,
  type LogRecord,
} from '@frontmcp/sdk';

import type { StructuredLogEntry } from '../logging/structured-log.types';
import ObservabilityPlugin from '../plugin/observability.plugin';

const FIRST_KEY = 'crm-secret-7f3a9c1e';
const ROTATED_KEY = 'crm-secret-rotated-52bd04';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
diag.setLogger({ debug() {}, info() {}, warn() {}, error() {}, verbose() {} }, DiagLogLevel.NONE);
trace.setGlobalTracerProvider(provider);

const logLines: string[] = [];

@LogTransport({ name: 'SecrecyCapture', description: 'Keeps every log record' })
class CaptureEveryRecord extends LogTransportInterface {
  log(record: LogRecord): void {
    logLines.push(inspect([record.message, ...record.args], { depth: 10 }));
  }
}

/** Stands in for where a server gets the key it keeps for the caller, such as an admin console or a webhook. */
const keyIssuedTo = (rotated: boolean) => (rotated ? ROTATED_KEY : FIRST_KEY);

@Tool({ name: 'connect_crm', inputSchema: {} })
class ConnectCrm extends ToolContext {
  async execute() {
    await this.authProviders.set('crm', { type: 'api_key', key: keyIssuedTo(false), headerName: 'X-Api-Key' });
    return { connected: true };
  }
}

@Tool({ name: 'rotate_crm', inputSchema: {} })
class RotateCrm extends ToolContext {
  async execute() {
    await this.authProviders.rotate('crm', { type: 'api_key', key: keyIssuedTo(true), headerName: 'X-Api-Key' });
    return { rotated: true };
  }
}

@Tool({ name: 'call_crm', inputSchema: {}, authProviders: ['crm'] })
class CallCrm extends ToolContext {
  async execute() {
    const headers = await this.authProviders.headers('crm');
    return { sentHeaders: Object.keys(headers) };
  }
}

@Tool({ name: 'disconnect_crm', inputSchema: {} })
class DisconnectCrm extends ToolContext {
  async execute() {
    await this.authProviders.revoke('crm');
    return { disconnected: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ConnectCrm, RotateCrm, CallCrm, DisconnectCrm] })
class DeskApp {}

afterAll(() => provider.shutdown());

describe('a credential kept with this.authProviders', () => {
  it('never appears in tool results, logs, structured logs, traces or change events', async () => {
    const structuredLogs: StructuredLogEntry[] = [];
    const changes: CredentialChangeEvent[] = [];
    const server = await FrontMcpInstance.createDirect({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Verbose, enableConsole: false, transports: [CaptureEveryRecord] },
      plugins: [
        ObservabilityPlugin.init({
          tracing: { startupReport: false, executionSpans: true, hookSpans: true, fetchSpans: true },
          logging: { sinks: [{ type: 'callback', fn: (entry) => void structuredLogs.push(entry) }] },
        }),
      ],
      authProvidersVault: {
        providers: [{ name: 'crm', scope: 'user', loading: 'lazy', factory: async () => null }],
      },
    });
    server.scope.providers.get(CREDENTIAL_CHANGES).on((event) => void changes.push(event));
    const alice = { authContext: { sessionId: 'alice-session', user: { sub: 'alice' } } };

    const results: unknown[] = [];
    let afterRevoke: unknown;
    try {
      for (const tool of ['connect_crm', 'call_crm', 'rotate_crm', 'call_crm', 'disconnect_crm']) {
        results.push(await server.callTool(tool, {}, alice));
      }
      afterRevoke = await server.callTool('call_crm', {}, alice).catch((error: Error) => error);
    } finally {
      await server.dispose();
    }

    const spans = exporter.getFinishedSpans().map((span) => ({
      name: span.name,
      attributes: span.attributes,
      events: span.events,
      status: span.status,
    }));
    const everything = {
      results: JSON.stringify(results),
      afterRevoke: inspect(afterRevoke, { depth: 10 }),
      logLines: logLines.join('\n'),
      structuredLogs: JSON.stringify(structuredLogs),
      spans: JSON.stringify(spans),
      changes: JSON.stringify(changes),
    };

    expect((results[1] as { structuredContent: unknown }).structuredContent).toEqual({ sentHeaders: ['X-Api-Key'] });
    // A direct call rejects with the JSON-RPC error an MCP client gets (#1704)
    expect(afterRevoke).toEqual(
      expect.objectContaining({ code: -32001, data: expect.objectContaining({ code: 'TOOL_CREDENTIALS_REQUIRED' }) }),
    );
    expect(changes.map((change) => change.type)).toEqual(['set', 'rotated', 'revoked']);
    expect(logLines.length).toBeGreaterThan(0);
    expect(spans.length).toBeGreaterThan(0);
    for (const [where, text] of Object.entries(everything)) {
      expect({ where, first: text.includes(FIRST_KEY), rotated: text.includes(ROTATED_KEY) }).toEqual({
        where,
        first: false,
        rotated: false,
      });
    }
  });
});
