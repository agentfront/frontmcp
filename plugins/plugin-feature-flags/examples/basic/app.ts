import { FeatureFlagPlugin, type FeatureFlagAdapter, type FeatureFlagContext } from '@frontmcp/plugin-feature-flags';
import { App, Tool, ToolContext, z } from '@frontmcp/sdk';

/** Stands in for the client of a flag service: each flag is on for the users it names. */
class RolloutAdapter implements FeatureFlagAdapter {
  constructor(private readonly users: Record<string, readonly string[]>) {}

  async isEnabled(flag: string, { userId }: FeatureFlagContext) {
    // The plugin takes `userId` from the request. An anonymous caller has none.
    return userId !== undefined && (this.users[flag] ?? []).includes(userId);
  }

  async getVariant(flag: string, context: FeatureFlagContext) {
    const enabled = await this.isEnabled(flag, context);
    return { name: enabled ? 'on' : 'off', value: enabled, enabled };
  }

  async evaluateFlags(flags: string[], context: FeatureFlagContext) {
    return new Map(await Promise.all(flags.map(async (flag) => [flag, await this.isEnabled(flag, context)] as const)));
  }
}

@Tool({
  name: 'bulk_export',
  description: 'Export every ticket as CSV',
  inputSchema: {},
  outputSchema: { csv: z.string() },
  featureFlag: 'bulk-export', // listed and callable only while the flag is on for the caller
})
export class BulkExport extends ToolContext {
  async execute() {
    return { csv: 'id,title\nT-1,Cannot log in' };
  }
}

@Tool({
  name: 'search_tickets',
  description: 'Search support tickets',
  inputSchema: { query: z.string() },
  outputSchema: { ranking: z.enum(['keyword', 'semantic']), tickets: z.array(z.string()) },
})
export class SearchTickets extends ToolContext {
  async execute({ query }: { query: string }) {
    const semantic = await this.featureFlags.isEnabled('semantic-search', false);
    return { ranking: semantic ? ('semantic' as const) : ('keyword' as const), tickets: [`T-1: ${query}`] };
  }
}

@App({
  id: 'help-desk',
  name: 'Help Desk',
  plugins: [
    FeatureFlagPlugin.init({
      adapter: 'custom',
      adapterInstance: new RolloutAdapter({ 'bulk-export': ['alice'], 'semantic-search': ['alice'] }),
    }),
  ],
  tools: [BulkExport, SearchTickets],
})
export class HelpDeskApp {}
