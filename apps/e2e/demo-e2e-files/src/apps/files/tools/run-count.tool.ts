import { Tool, ToolContext, z } from '@frontmcp/sdk';

import { runsOf } from '../runs';

@Tool({
  name: 'run_count',
  description: 'How many times a tool of this app ran',
  inputSchema: { tool: z.string() },
  annotations: { readOnlyHint: true },
})
export default class RunCountTool extends ToolContext {
  async execute(input: { tool: string }) {
    return { runs: runsOf(input.tool) };
  }
}
