/**
 * A hook's `ctx.respond(value)` on `tools:call-tool`, before the call has an output, is the tool's output (BC2-011):
 * finalized as `ctx.state.toolContext.respond(value)` finalizes it. A result with a `content` array is sent as it is.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { rejectOnToolError } from '../../../__test-utils__/helpers/direct-call.helpers';
import {
  App,
  FlowHooksOf,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Plugin,
  Tool,
  ToolContext,
  type FlowCtxOf,
  type LogRecord,
} from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

const ToolHook = FlowHooksOf('tools:call-tool');
const warnings: string[] = [];

@LogTransport({ name: 'HookAnswerWarnings', description: 'Keeps warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

@Tool({ name: 'get_ticket', inputSchema: { id: z.string() }, outputSchema: { id: z.string(), status: z.string() } })
class GetTicketTool extends ToolContext {
  async execute({ id }: { id: string }) {
    return { id, status: 'from-execute' };
  }
}

const pinned: Record<string, unknown> = {
  'T-1': { id: 'T-1', status: 'open', internalNote: 'not for the client' },
  'T-2': { content: [{ type: 'text', text: 'T-2 is pinned' }], structuredContent: { id: 'T-2', status: 'open' } },
  'T-3': { id: 'T-3', status: 3 },
};

@Plugin({ name: 'pinned' })
class PinnedPlugin {
  @ToolHook.Will('execute')
  answer(ctx: FlowCtxOf<'tools:call-tool'>) {
    const { id } = ctx.state.required.toolContext.input as { id: string };
    if (id in pinned) ctx.respond(pinned[id] as never);
  }
}

@App({ id: 'desk', name: 'Desk', tools: [GetTicketTool], plugins: [PinnedPlugin] })
class DeskApp {}

function createServer(): Promise<DirectMcpServer> {
  return FrontMcpInstance.createDirect({
    info: { name: 'call-tool-hook-answer', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
  });
}

describe('ctx.respond() in a tools:call-tool hook', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    warnings.length = 0;
    server = await createServer();
  });

  afterAll(async () => {
    await server.dispose();
  });

  it("finalizes the value as the tool's output, with content and structuredContent, by default", async () => {
    const result = await server.callTool('get_ticket', { id: 'T-1' });

    expect(result).toEqual({
      content: [{ type: 'text', text: JSON.stringify({ id: 'T-1', status: 'open' }) }],
      structuredContent: { id: 'T-1', status: 'open' },
    });
    expect(warnings.filter((message) => message.includes('ctx.respond()'))).toEqual([]);
  });

  it('sends a complete result as it is', async () => {
    await expect(server.callTool('get_ticket', { id: 'T-2' })).resolves.toEqual({
      content: [{ type: 'text', text: 'T-2 is pinned' }],
      structuredContent: { id: 'T-2', status: 'open' },
    });
  });

  it('fails the call with INVALID_OUTPUT when the value does not match outputSchema', async () => {
    await expect(rejectOnToolError(server.callTool('get_ticket', { id: 'T-3' }))).rejects.toMatchObject({
      code: 'INVALID_OUTPUT',
    });
  });

  it('leaves a call no hook answers to the tool', async () => {
    await expect(server.callTool('get_ticket', { id: 'T-9' })).resolves.toEqual({
      content: [{ type: 'text', text: JSON.stringify({ id: 'T-9', status: 'from-execute' }) }],
      structuredContent: { id: 'T-9', status: 'from-execute' },
    });
  });
});
