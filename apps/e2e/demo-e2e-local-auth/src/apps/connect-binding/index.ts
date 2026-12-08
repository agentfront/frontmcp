import { App, Tool, ToolContext, z } from '@frontmcp/sdk';

const outputSchema = z.object({ keyEndsWith: z.string() });

/** Needs the caller's `ticketing` credential, which they connect on its connect page. */
@Tool({
  name: 'ticketing-status',
  description: 'Runs only once the caller connected their ticketing API key',
  inputSchema: {},
  outputSchema,
  authProviders: ['ticketing'],
})
class TicketingStatusTool extends ToolContext {
  async execute(): Promise<z.infer<typeof outputSchema>> {
    const resolved = await this.authProviders.get('ticketing');
    const key = resolved?.credential.type === 'api_key' ? resolved.credential.key : '';
    return { keyEndsWith: key.slice(-4) };
  }
}

@App({
  name: 'ConnectBinding',
  description: 'Connect links bound to the signed-in browser (#1694)',
  tools: [TicketingStatusTool],
})
export class ConnectBindingApp {}
