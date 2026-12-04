/**
 * A failure of a tool called with `this.callTool()` reaches the caller's `catch` with its reason: the
 * signal of the called tool's `this.fail(error)` carries that error's message, and the error itself.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, LogLevel, Tool, ToolContext } from '../..';
import { PublicMcpError } from '../../../errors';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import { FlowControl } from '../flow.interface';

@Tool({ name: 'get_ticket', inputSchema: { id: z.string() } })
class GetTicketTool extends ToolContext {
  async execute(input: { id: string }): Promise<{ id: string }> {
    this.fail(new PublicMcpError(`There's no ticket ${input.id}.`, 'NO_TICKET', 404));
  }
}

@Tool({ name: 'summarize_ticket', inputSchema: { id: z.string() } })
class SummarizeTicketTool extends ToolContext {
  async execute(input: { id: string }) {
    try {
      await this.callTool('get_ticket', { id: input.id });
      return { caught: false };
    } catch (error) {
      const failed = error instanceof FlowControl ? error : undefined;
      const original = (error as { originalError?: PublicMcpError }).originalError;
      return { caught: true, signal: failed?.type, message: (error as Error).message, code: original?.code };
    }
  }
}

@App({ id: 'desk', name: 'Desk', tools: [GetTicketTool, SummarizeTicketTool] })
class DeskApp {}

describe('this.callTool() of a tool that calls this.fail()', () => {
  it("rejects with the fail signal, which carries the called tool's message and error", async () => {
    const direct = await FrontMcpInstance.createDirect({
      info: { name: 'call-tool-failure', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });
    try {
      const result = await direct.callTool('summarize_ticket', { id: 'T-9' });

      expect(result.structuredContent).toEqual({
        caught: true,
        signal: 'fail',
        message: "There's no ticket T-9.",
        code: 'NO_TICKET',
      });
    } finally {
      await direct.dispose();
    }
  });
});
