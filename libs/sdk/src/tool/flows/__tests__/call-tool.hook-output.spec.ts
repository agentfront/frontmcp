/**
 * A hook that stands in for the tool can give the call its result by setting the typed `output` state key:
 * `finalize` answers with it when the tool produced no output.
 */
import 'reflect-metadata';

import { App, FlowHooksOf, LogLevel, Plugin, Tool, ToolContext, type FlowCtxOf } from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { PublicMcpError } from '../../../errors';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

const ToolHook = FlowHooksOf('tools:call-tool');

@Tool({ name: 'get_ticket', inputSchema: {} })
class GetTicketTool extends ToolContext {
  async execute() {
    return { id: 'T-1', title: 'Cannot log in' };
  }
}

@Tool({ name: 'close_ticket', inputSchema: {} })
class CloseTicketTool extends ToolContext {
  async execute(): Promise<string> {
    this.fail(new PublicMcpError("There's no ticket T-9."));
  }
}

@Plugin({ name: 'output-setter' })
class OutputSetter {
  @ToolHook.Around('execute', { filter: (ctx) => ctx.state.tool?.name === 'get_ticket' })
  async fromMemory(ctx: FlowCtxOf<'tools:call-tool'>) {
    ctx.state.set('output', { content: [{ type: 'text', text: 'T-1 from memory' }] });
  }

  @ToolHook.Around('execute', { filter: (ctx) => ctx.state.tool?.name === 'close_ticket' })
  async recover(ctx: FlowCtxOf<'tools:call-tool'>, next: () => Promise<void>) {
    try {
      await next();
    } catch {
      ctx.state.set('output', { content: [{ type: 'text', text: 'Nothing to close' }], isError: true });
    }
  }
}

@App({ id: 'desk', name: 'Desk', tools: [GetTicketTool, CloseTicketTool], plugins: [OutputSetter] })
class DeskApp {}

describe("ctx.state.set('output') in a hook of tools:call-tool", () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'call-tool-hook-output', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await server.dispose();
  });

  it('answers with the output an Around hook that skips the tool sets', async () => {
    await expect(server.callTool('get_ticket', {})).resolves.toEqual({
      content: [{ type: 'text', text: 'T-1 from memory' }],
    });
  });

  it('answers with the output an Around hook sets after catching the tool’s failure', async () => {
    await expect(server.callTool('close_ticket', {})).resolves.toEqual({
      content: [{ type: 'text', text: 'Nothing to close' }],
      isError: true,
    });
  });
});
