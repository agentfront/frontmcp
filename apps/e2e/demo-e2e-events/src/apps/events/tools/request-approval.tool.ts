import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { approvalNeeded } from '../events/approval-needed.event';

const inputSchema = { orderId: z.string() };
type Input = z.infer<z.ZodObject<typeof inputSchema>>;

@Tool({
  name: 'request-approval',
  description: 'Asks for the approval of an order and publishes approval.needed to its subscribers',
  inputSchema,
})
export default class RequestApprovalTool extends ToolContext {
  async execute({ orderId }: Input) {
    return this.events.publish(approvalNeeded, { orderId });
  }
}
