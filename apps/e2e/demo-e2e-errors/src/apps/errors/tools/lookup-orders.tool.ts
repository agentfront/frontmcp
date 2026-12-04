import { Tool, ToolContext } from '@frontmcp/sdk';

/** Fails with a plain error, which the server wraps as an internal error. */
@Tool({
  name: 'lookup-orders',
  description: 'Looks up orders; its backend is down',
  inputSchema: {},
})
export default class LookupOrdersTool extends ToolContext {
  async execute(): Promise<{ orders: string[] }> {
    throw new Error('the orders backend is down');
  }
}
