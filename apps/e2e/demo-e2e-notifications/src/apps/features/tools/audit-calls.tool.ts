import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { auditedToolCalls } from '../plugins/call-audit.plugin';

/** Lets the operator see which tools/call requests reached an app hook. */
@Tool({
  name: 'audit_calls',
  description: 'The tools/call requests that reached an app hook',
  inputSchema: {},
  outputSchema: { calls: z.array(z.string()) },
})
export default class AuditCallsTool extends ToolContext {
  async execute() {
    return { calls: [...auditedToolCalls] };
  }
}
