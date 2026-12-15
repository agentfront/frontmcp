import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const outputSchema = z.object({
  sub: z.string(),
  clientId: z.string().nullable(),
  scopes: z.array(z.string()),
  tenant: z.string().nullable(),
});

@Tool({
  name: 'whoami',
  description: 'Names the caller, its scopes and its tenant',
  inputSchema: {},
  outputSchema,
})
export default class WhoamiTool extends ToolContext {
  async execute(): Promise<z.infer<typeof outputSchema>> {
    return {
      sub: this.auth.user.sub,
      clientId: this.authInfo.clientId ?? null,
      scopes: [...this.auth.scopes],
      tenant: this.auth.user.tenantId ?? null,
    };
  }
}
