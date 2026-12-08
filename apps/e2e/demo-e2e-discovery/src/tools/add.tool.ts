import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({ name: 'add', description: 'Add two numbers', inputSchema: { a: z.number(), b: z.number() } })
export default class AddTool extends ToolContext {
  async execute({ a, b }: { a: number; b: number }) {
    return { result: a + b };
  }
}
