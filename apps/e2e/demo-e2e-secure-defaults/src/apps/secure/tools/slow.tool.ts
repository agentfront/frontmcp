import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({ name: 'slow', description: 'Answers after a delay', inputSchema: { delayMs: z.number() } })
export default class SlowTool extends ToolContext {
  async execute({ delayMs }: { delayMs: number }) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return { done: true };
  }
}
