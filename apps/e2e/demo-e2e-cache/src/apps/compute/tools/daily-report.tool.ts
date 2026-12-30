import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {
  day: z.string().transform((text) => new Date(text)),
};

let executions = 0;

@Tool({
  name: 'daily-report',
  description: 'The report of a day, whose input schema returns a Date (cached)',
  inputSchema,
  cache: true,
})
export default class DailyReportTool extends ToolContext {
  async execute(input: { day: Date }) {
    executions += 1;
    return { day: input.day.toISOString().slice(0, 10), execution: executions };
  }
}
