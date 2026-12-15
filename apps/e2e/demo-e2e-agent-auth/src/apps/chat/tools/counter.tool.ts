import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'counter',
  description: 'Counts calls, two a minute per caller',
  inputSchema: {},
  rateLimit: { maxRequests: 2, windowMs: 60_000, partitionBy: 'userId' },
})
export default class CounterTool extends ToolContext {
  async execute() {
    return { counted: true };
  }
}
