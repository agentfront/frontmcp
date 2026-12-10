import { Tool, ToolContext, ToolHook, z } from '@frontmcp/sdk';

import { recordCharge } from '../charges';

const amount = z.object({ value: z.number() });

@Tool({
  name: 'seats_then_tip',
  description: 'Asks how many seats and charges for them; a hook after execute() asks for a tip with the same form',
  inputSchema: {},
  idempotent: true,
})
export default class SeatsThenTipTool extends ToolContext {
  async execute() {
    const seats = (await this.elicit('How many seats?', amount)).content?.value ?? 0;
    return { chargeId: recordCharge(seats * 10, 'EUR').chargeId, seats };
  }

  @ToolHook.Did('execute')
  async askForTip() {
    if (this.output === undefined) return;
    (this.output as { tip?: number }).tip = (await this.elicit('Add a tip?', amount)).content?.value;
  }
}
