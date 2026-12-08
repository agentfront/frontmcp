import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const outputSchema = z.object({ sub: z.string(), isAnonymous: z.boolean(), tenantId: z.string().nullable() });

@Tool({
  name: 'whoami',
  description: 'Names the caller this server serves',
  inputSchema: {},
  outputSchema,
})
export default class WhoamiTool extends ToolContext {
  async execute(): Promise<z.infer<typeof outputSchema>> {
    return {
      sub: this.auth.user.sub,
      isAnonymous: this.auth.isAnonymous,
      tenantId: this.auth.user.tenantId ?? null,
    };
  }
}
