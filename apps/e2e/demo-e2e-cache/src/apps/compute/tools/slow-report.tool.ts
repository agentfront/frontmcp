import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { executionTracker } from '../data/execution-tracker';

const REPORT_DELAY_MS = 300;

@Tool({
  name: 'slow-report',
  description: 'Builds a report slowly, so concurrent identical calls overlap',
  inputSchema: { reportId: z.string() },
  outputSchema: z.object({ reportId: z.string(), executionCount: z.number() }),
  cache: { ttl: 30 },
})
export default class SlowReportTool extends ToolContext {
  async execute(input: { reportId: string }) {
    const executionCount = executionTracker.increment('slow-report');
    await new Promise((settle) => setTimeout(settle, REPORT_DELAY_MS));
    return { reportId: input.reportId, executionCount };
  }
}
