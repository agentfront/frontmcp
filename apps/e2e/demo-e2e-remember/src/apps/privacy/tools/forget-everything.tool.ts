import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import '@frontmcp/plugin-remember';

@Tool({
  name: 'forget-everything',
  description: 'Erase everything this caller stored with this.remember.forgetAll()',
  inputSchema: { scope: z.enum(['session', 'user', 'tool']).optional() },
  outputSchema: { erased: z.number() },
})
export default class ForgetEverythingTool extends ToolContext {
  async execute(input: { scope?: 'session' | 'user' | 'tool' }) {
    return { erased: await this.remember.forgetAll({ scope: input.scope }) };
  }
}
