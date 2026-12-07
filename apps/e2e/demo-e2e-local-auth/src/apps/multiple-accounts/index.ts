import { App, CREDENTIAL_CONNECTION_PATTERN, Tool, ToolContext, z } from '@frontmcp/sdk';

const keyEndSchema = z.object({ keyEndsWith: z.string() });

/** The last four characters of the caller's `crm` key for a connection, read through the headers it sends. */
async function keyEndOf(tool: ToolContext, connection: string): Promise<z.infer<typeof keyEndSchema>> {
  const headers = await tool.authProviders.headers('crm', { connection });
  return { keyEndsWith: (headers['X-Api-Key'] ?? '').slice(-4) };
}

@Tool({
  name: 'crm-work',
  description: 'Runs once the caller connected their work CRM account',
  inputSchema: {},
  outputSchema: keyEndSchema,
  authProviders: [{ name: 'crm', connection: 'work' }],
})
class CrmWorkTool extends ToolContext {
  async execute(): Promise<z.infer<typeof keyEndSchema>> {
    return keyEndOf(this, 'work');
  }
}

@Tool({
  name: 'crm-personal',
  description: 'Runs once the caller connected their personal CRM account',
  inputSchema: {},
  outputSchema: keyEndSchema,
  authProviders: [{ name: 'crm', connection: 'personal' }],
})
class CrmPersonalTool extends ToolContext {
  async execute(): Promise<z.infer<typeof keyEndSchema>> {
    return keyEndOf(this, 'personal');
  }
}

@Tool({
  name: 'crm-default',
  description: 'Runs once the caller connected their default CRM account',
  inputSchema: {},
  outputSchema: z.object({ connected: z.boolean() }),
  authProviders: ['crm'],
})
class CrmDefaultTool extends ToolContext {
  async execute() {
    return { connected: true };
  }
}

@Tool({
  name: 'crm-disconnect',
  description: "Revokes the caller's CRM credential for one connection",
  inputSchema: { account: z.string().regex(CREDENTIAL_CONNECTION_PATTERN) },
  outputSchema: z.object({ revoked: z.string() }),
})
class CrmDisconnectTool extends ToolContext {
  async execute({ account }: { account: string }) {
    await this.authProviders.revoke('crm', { connection: account });
    return { revoked: account };
  }
}

@App({
  name: 'MultipleAccounts',
  description: 'Several CRM accounts of one user, each with a connect page of its own (#1678)',
  tools: [CrmWorkTool, CrmPersonalTool, CrmDefaultTool, CrmDisconnectTool],
})
export class MultipleAccountsApp {}
