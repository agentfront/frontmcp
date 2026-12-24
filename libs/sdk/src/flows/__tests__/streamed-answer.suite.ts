/**
 * The work of a streamed answer, on Node's AsyncLocalStorage and on the browser async context.
 *
 * An answer streamed after its flow returned does the rest of its work while somebody reads it: the tool call of a
 * 2026-07-28 request that reports progress, and the closing stages of `http:request` under
 * `future.finalizeAfterStream`. Both run in the request the answer is for, and see nothing of the tool, surface or
 * agent that reads or closes the stream.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';
import { runRequestExclusive } from '@frontmcp/utils';

import {
  createTestFetchServer,
  TEST_CLIENT_INFO,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { getAgentCallChain, runAsAgent } from '../../agent/agent-call-chain';
import { App, FlowHooksOf, Plugin, Tool, ToolContext, type FlowCtxOf, type HttpOutput } from '../../common';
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
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

/** What each part of the work saw before and after an await, by the session of the caller the answer is for. */
const seen = { execute: new Map<unknown, Seen[]>(), closing: new Map<unknown, Seen[]>() };

function whatIsSeen(storage: FrontMcpContextStorage): Seen {
  return {
    tool: getRunningTool()?.name,
    surface: getCallSurface(),
    agents: getAgentCallChain().map((agent) => agent.id),
    sessionId: storage.getStore()?.sessionId,
  };
}

async function look(part: keyof typeof seen, session: unknown, storage: FrontMcpContextStorage): Promise<void> {
  const before = whatIsSeen(storage);
  await tick();
  seen[part].set(session, [before, whatIsSeen(storage)]);
}

@Tool({ name: 'export_orders', inputSchema: { session: z.string() } })
class ExportOrdersTool extends ToolContext {
  async execute({ session }: { session: string }) {
    await look('execute', session, this.get(FrontMcpContextStorage));
    await this.progress(1, 2);
    return { exported: true };
  }
}

@Plugin({ name: 'closing-stages' })
class ClosingStages {
  @HttpHook.Did('finalize')
  async closed(ctx: FlowCtxOf<'http:request'>) {
    await look('closing', ctx.rawInput.request.headers['mcp-session-id'], ctx.get(FrontMcpContextStorage));
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ExportOrdersTool] })
class DeskApp {}

/** The streamed answer to `session`'s call of the tool, which nobody has read yet. */
async function callForStream(scope: Scope, session: string): Promise<AsyncIterable<unknown>> {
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
      'mcp-session-id': session,
    },
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'export_orders',
        arguments: { session },
        _meta: {
          [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
          [MCP_20260728_META.clientInfo]: TEST_CLIENT_INFO,
          [MCP_20260728_META.clientCapabilities]: {},
          progressToken: 'export-1',
        },
      },
    },
  };
  const output = (await runRequestExclusive(() =>
    scope.runFlow('http:request', { request, response: {} } as never),
  )) as HttpOutput | undefined;
  if (output?.kind !== 'sse') throw new Error(`expected a stream, got ${JSON.stringify(output)}`);
  return output.stream as AsyncIterable<unknown>;
}

async function drain(stream: AsyncIterable<unknown>): Promise<number> {
  let frames = 0;
  for await (const _frame of stream) frames++;
  return frames;
}

const twice = (one: Seen): Seen[] => [one, one];
const executing = (sessionId: string) => twice({ tool: 'export_orders', surface: 'mcp', agents: [], sessionId });
const closing = (sessionId: string) => twice({ tool: undefined, surface: undefined, agents: [], sessionId });

export function describeStreamedAnswer(runtime: string): void {
  describe(`the work of a streamed answer (${runtime})`, () => {
    let server: TestFetchServer;
    let scope: Scope;
    let storage: FrontMcpContextStorage;

    beforeAll(async () => {
      server = await createTestFetchServer({
        info: { name: 'streamed-answer', version: '1.0.0' },
        apps: [DeskApp],
        plugins: [ClosingStages],
        future: { finalizeAfterStream: true },
      });
      scope = server.instance.getScopes()[0] as Scope;
      storage = scope.providers.get(FrontMcpContextStorage);
    });

    afterAll(async () => {
      await disposeServers([server]);
    });

    beforeEach(() => {
      seen.execute.clear();
      seen.closing.clear();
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
      const stream = await callForStream(scope, 'caller-session');

      await asReader(async () => {
        expect(await drain(stream)).toBeGreaterThan(0);
        expect(whatIsSeen(storage)).toEqual({
          tool: 'reader',
          surface: 'cli',
          agents: ['reading-agent'],
          sessionId: 'reader-session',
        });
      });

      expect(seen.execute.get('caller-session')).toEqual(executing('caller-session'));
      expect(seen.closing.get('caller-session')).toEqual(closing('caller-session'));
    });

    it('closes in the request it answers when a tool of another request closes the stream', async () => {
      const stream = await callForStream(scope, 'caller-session');

      await asReader(async () => {
        const frames = stream[Symbol.asyncIterator]();
        await frames.next();
        await frames.return?.();
      });

      expect(seen.closing.get('caller-session')).toEqual(closing('caller-session'));
    });

    it('runs in the request it answers when two answers are read at the same time', async () => {
      const first = await callForStream(scope, 'first-session');
      const second = await callForStream(scope, 'second-session');

      const frames = await Promise.all([drain(first), drain(second)]);

      expect(Math.min(...frames)).toBeGreaterThan(0);
      for (const session of ['first-session', 'second-session']) {
        expect(seen.execute.get(session)).toEqual(executing(session));
        expect(seen.closing.get(session)).toEqual(closing(session));
      }
    });
  });
}
