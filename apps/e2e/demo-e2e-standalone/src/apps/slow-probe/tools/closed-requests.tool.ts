import { Tool, ToolContext } from '@frontmcp/sdk';

import { closedRequests } from '../plugins/closing-audit.plugin';

@Tool({ name: 'closed-requests', description: 'When the closing stages of each request ran', inputSchema: {} })
export default class ClosedRequestsTool extends ToolContext {
  async execute() {
    return { closed: closedRequests, now: Date.now() };
  }
}
