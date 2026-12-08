import { z } from '@frontmcp/lazy-zod';
import { RememberEraserToken } from '@frontmcp/plugin-remember';
import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'delete-my-account',
  description: "Erase the caller's memory through RememberEraser, keyed by the caller's auth info",
  inputSchema: {},
  outputSchema: { erased: z.number() },
})
export default class DeleteMyAccountTool extends ToolContext {
  async execute() {
    return { erased: await this.get(RememberEraserToken).eraseOwner({ authInfo: this.getAuthInfo() }) };
  }
}
