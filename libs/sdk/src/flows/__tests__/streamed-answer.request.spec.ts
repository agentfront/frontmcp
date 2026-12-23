/**
 * An answer streamed after its flow returned does the rest of its work while somebody reads it: the tool call of a
 * 2026-07-28 request that reports progress, and the closing stages of `http:request`. Both run in the request the
 * answer is for, and see nothing of the tool, surface or agent that reads or closes the stream.
 */
import 'reflect-metadata';

import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';

import {
  createTestFetchServer,
  TEST_CLIENT_INFO,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { getAgentCallChain, runAsAgent } from '../../agent/agent-call-chain';
import { App, FlowHooksOf, Plugin, Tool, ToolContext, type HttpOutput } from '../../common';
import { FrontMcpContextStorage } from '../../context';
import { getCallSurface, runOnSurface } from '../../context/call-surface';
import { getRunningTool, runAsTool } from '../../context/running-tool';
import { type Scope } from '../../scope/scope.instance';

interface Seen {
  tool?: string;
  surface?: string;
  agents: string[];
  sessionId?: string;
}

const HttpHook = FlowHooksOf('http:request');
const seen: { execute?: Seen; closing?: Seen } = {};

function whatIsSeen(storage: FrontMcpContextStorage): Seen {
  return {
    tool: getRunningTool()?.name,
    surface: getCallSurface(),
    agents: getAgentCallChain().map((agent) => agent.id),
    sessionId: storage.getStore()?.sessionId,
  };
}

@Tool({ name: 'export_orders', inputSchema: {} })
class ExportOrdersTool extends ToolContext {
  async execute() {
    seen.execute = whatIsSeen(this.get(FrontMcpContextStorage));
    await this.progress(1, 2);
    return { exported: true };
  }
}

@Plugin({ name: 'closing-stages' })
class ClosingStages {
  @HttpHook.Did('finalize')
  closed(ctx: { get<T>(token: unknown): T }) {
    seen.closing = whatIsSeen(ctx.get<FrontMcpContextStorage>(FrontMcpContextStorage));
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ExportOrdersTool] })
class DeskApp {}

/** The streamed answer to a call of the tool, which nobody has read yet. */
async function callForStream(scope: Scope): Promise<AsyncIterable<unknown>> {
  const request = {
    method: 'POST',
    path: '/',
    url: '/',
    query: {},
    headers: {
      host: 'localhost',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL_2026_07_28,
      'mcp-method': 'tools/call',
      'mcp-name': 'export_orders',
      'mcp-session-id': 'caller-session',
    },
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'export_orders',
        arguments: {},
        _meta: {
          [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
          [MCP_20260728_META.clientInfo]: TEST_CLIENT_INFO,
          [MCP_20260728_META.clientCapabilities]: {},
          progressToken: 'export-1',
        },
      },
    },
  };
  const output = (await scope.runFlow('http:request', { request, response: {} } as never)) as HttpOutput | undefined;
  if (output?.kind !== 'sse') throw new Error(`expected a stream, got ${JSON.stringify(output)}`);
  return output.stream as AsyncIterable<unknown>;
}

describe('the work of a streamed answer', () => {
  let server: TestFetchServer;
  let scope: Scope;
  let storage: FrontMcpContextStorage;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'streamed-answer', version: '1.0.0' },
      apps: [DeskApp],
      plugins: [ClosingStages],
    });
    scope = server.instance.getScopes()[0] as Scope;
    storage = scope.providers.get(FrontMcpContextStorage);
  });

  afterAll(async () => {
    await disposeServers([server]);
  });

  beforeEach(() => {
    delete seen.execute;
    delete seen.closing;
  });

  /** Runs `read` as a tool of another request, on a surface and in an agent of its own. */
  function asReader(read: () => Promise<void>): Promise<void> {
    return Promise.resolve(
      storage.run({ sessionId: 'reader-session', scopeId: scope.id }, () =>
        runAsTool({ name: 'reader', fullName: 'desk.reader' }, () =>
          runOnSurface('cli', () => runAsAgent({ id: 'reading-agent', maxCallDepth: 1 }, read)),
        ),
      ),
    );
  }

  it('runs in the request it answers when a tool of another request reads the stream', async () => {
    const stream = await callForStream(scope);
    let frames = 0;

    await asReader(async () => {
      for await (const _frame of stream) frames++;
      expect(whatIsSeen(storage)).toEqual({
        tool: 'reader',
        surface: 'cli',
        agents: ['reading-agent'],
        sessionId: 'reader-session',
      });
    });

    expect(frames).toBeGreaterThan(0);
    expect(seen.execute).toEqual({
      tool: 'export_orders',
      surface: 'mcp',
      agents: [],
      sessionId: 'caller-session',
    });
    expect(seen.closing).toEqual({
      tool: undefined,
      surface: undefined,
      agents: [],
      sessionId: 'caller-session',
    });
  });

  it('closes in the request it answers when a tool of another request closes the stream', async () => {
    const stream = await callForStream(scope);

    await asReader(async () => {
      const frames = stream[Symbol.asyncIterator]();
      await frames.next();
      await frames.return?.();
    });

    expect(seen.closing).toEqual({
      tool: undefined,
      surface: undefined,
      agents: [],
      sessionId: 'caller-session',
    });
  });
});
