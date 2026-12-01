import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'measure',
  description: 'Counts the characters of a text',
  inputSchema: { text: z.string() },
})
export default class MeasureTool extends ToolContext {
  async execute({ text }: { text: string }) {
    return `${text.length} characters`;
  }
}
