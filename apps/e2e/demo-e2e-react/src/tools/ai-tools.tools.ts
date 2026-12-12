import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext, type CallToolResult } from '@frontmcp/react';

@Tool({
  name: 'notes.add',
  description: 'Adds a note',
  inputSchema: { text: z.string() },
})
export class NotesAddTool extends ToolContext {
  async execute(input: { text: string }): Promise<CallToolResult> {
    return { content: [{ type: 'text', text: `added: ${input.text}` }] };
  }
}

@Tool({
  name: 'ops.ping',
  description: 'Answers pong',
  inputSchema: {},
})
export class OpsPingTool extends ToolContext {
  async execute(): Promise<CallToolResult> {
    return { content: [{ type: 'text', text: 'pong' }] };
  }
}
