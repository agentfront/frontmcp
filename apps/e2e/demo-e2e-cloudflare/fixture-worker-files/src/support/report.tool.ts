import { fileURLToPath } from 'node:url';

import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'report',
  description: 'The report of support',
  inputSchema: { total: z.number() },
  outputSchema: { total: z.number() },
  ui: { template: { file: fileURLToPath(new URL('./report.widget.tsx', import.meta.url)) } },
})
export class ReportTool extends ToolContext {
  async execute(input: { total: number }) {
    return { total: input.total };
  }
}
