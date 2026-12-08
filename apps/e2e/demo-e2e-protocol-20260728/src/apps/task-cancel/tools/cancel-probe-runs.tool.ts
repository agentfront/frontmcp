import { Tool, ToolContext } from '@frontmcp/sdk';

import { cancelProbe } from '../cancel-probe';

/** How many times `ask-after-cancel` reached its question. */
@Tool({ name: 'cancel-probe-runs', description: 'Counts the runs of ask-after-cancel', inputSchema: {} })
export default class CancelProbeRunsTool extends ToolContext {
  async execute(): Promise<{ runs: number }> {
    return { runs: cancelProbe.runs };
  }
}
