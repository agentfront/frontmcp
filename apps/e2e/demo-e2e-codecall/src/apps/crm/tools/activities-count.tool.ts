import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { crmStore } from '../data/crm.store';

/** How many activities a user has: a read, declared with `readOnlyHint`, so a retry may run it again. */
@Tool({
  name: 'activities-count',
  description: "Count a user's activities",
  inputSchema: { userId: z.string() },
  annotations: { readOnlyHint: true },
})
export default class ActivitiesCountTool extends ToolContext {
  async execute({ userId }: { userId: string }): Promise<{ count: number }> {
    return { count: crmStore.getActivityStats().byUser[userId] ?? 0 };
  }
}
