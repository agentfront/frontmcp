import { Tool, ToolContext } from '@frontmcp/sdk';

import { RequestStamp } from '../providers/request-stamp.provider';
import { SlaPolicy } from '../providers/sla-policy.provider';

@Tool({
  name: 'get-request-stamp',
  description: 'The request a CONTEXT factory was built for, next to the request this call runs in',
  inputSchema: {},
})
export class GetRequestStampTool extends ToolContext {
  async execute() {
    return {
      stampRequestId: this.get(RequestStamp).requestId,
      requestId: this.context.requestId,
      sessionId: this.context.verifiedSessionId ?? null,
    };
  }
}

@Tool({ name: 'get-sla-policy', description: 'The policy a factory built from its injected settings', inputSchema: {} })
export class GetSlaPolicyTool extends ToolContext {
  async execute() {
    return { slaHours: this.get(SlaPolicy).slaHours };
  }
}
