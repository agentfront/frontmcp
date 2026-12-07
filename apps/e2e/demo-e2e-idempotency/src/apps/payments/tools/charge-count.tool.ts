import { Tool, ToolContext } from '@frontmcp/sdk';

import { chargeCount } from '../charges';

@Tool({ name: 'charge_count', description: 'How many charges this server ran', inputSchema: {} })
export default class ChargeCountTool extends ToolContext {
  async execute() {
    return { count: chargeCount() };
  }
}
