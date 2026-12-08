import { Tool, ToolContext, z } from '@frontmcp/sdk';

/** A total whose value can miss its outputSchema, so the call fails when the answer is finalized. */
@Tool({
  name: 'report-total',
  description: 'The total of a report; a broken one answers off its outputSchema',
  inputSchema: { broken: z.boolean() },
  outputSchema: { total: z.number() },
})
export default class ReportTotalTool extends ToolContext {
  async execute(input: { broken: boolean }) {
    return { total: (input.broken ? 'unknown' : 42) as number };
  }
}
