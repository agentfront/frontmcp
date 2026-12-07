import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { executionTracker } from '../data/execution-tracker';

@Tool({
  name: 'account-summary',
  description: "Summarizes the caller's account; what it shows depends on what the caller was granted",
  inputSchema: {},
  outputSchema: z.object({ scopes: z.array(z.string()), executionCount: z.number() }),
  cache: { ttl: 30 },
})
export default class AccountSummaryTool extends ToolContext {
  async execute() {
    const executionCount = executionTracker.increment('account-summary');
    return { scopes: [...this.auth.scopes].sort(), executionCount };
  }
}
