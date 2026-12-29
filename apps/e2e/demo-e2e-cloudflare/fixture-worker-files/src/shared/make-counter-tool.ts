import { Tool, ToolContext, z } from '@frontmcp/sdk';

export function makeCounterTool(name: string, widgetFile: string) {
  @Tool({
    name,
    description: `Counts for ${name}`,
    inputSchema: { total: z.number() },
    outputSchema: { total: z.number() },
    ui: { template: { file: widgetFile }, resourceMode: 'cdn' },
  })
  class CounterTool extends ToolContext {
    async execute(input: { total: number }) {
      return { total: input.total };
    }
  }
  return CounterTool;
}
