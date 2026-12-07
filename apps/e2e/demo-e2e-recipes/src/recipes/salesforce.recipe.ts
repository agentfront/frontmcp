import { Tool, ToolContext, z } from '@frontmcp/sdk';

import type { VaultProvider } from './vault-provider';

/** Salesforce: OAuth through `authProvidersVault.source`; the org's My Domain is the only origin it is sent to. */
export const salesforceProvider: VaultProvider = {
  name: 'salesforce',
  scope: 'user',
  loading: 'lazy',
  origins: ['https://*.my.salesforce.com'],
  factory: async () => null,
};

const instanceUrl = () => process.env['SALESFORCE_INSTANCE_URL'] ?? 'https://example.my.salesforce.com';

@Tool({
  name: 'salesforce_find_accounts',
  description: 'Find Salesforce accounts by name',
  inputSchema: { name: z.string().min(2) },
  authProviders: [{ name: 'salesforce', scopes: ['api'] }],
  annotations: { readOnlyHint: true, openWorldHint: true },
})
export class SalesforceFindAccountsTool extends ToolContext {
  async execute({ name }: { name: string }) {
    const soql = `SELECT Id, Name FROM Account WHERE Name LIKE '%${name.replace(/['\\%_]/g, '')}%' LIMIT 10`;
    const response = await this.fetch(`${instanceUrl()}/services/data/v62.0/query?q=${encodeURIComponent(soql)}`, {
      credentials: { provider: 'salesforce' },
    });
    if (!response.ok) this.fail(`Salesforce answered ${response.status}`);
    const found = (await response.json()) as { records: Array<{ Id: string; Name: string }> };
    return { accounts: found.records.map(({ Id, Name }) => ({ id: Id, name: Name })) };
  }
}
