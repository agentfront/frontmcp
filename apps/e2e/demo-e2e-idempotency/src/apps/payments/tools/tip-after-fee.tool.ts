import { Tool, ToolContext, ToolHook, z } from '@frontmcp/sdk';

import { recordCharge } from '../charges';

@Tool({
  name: 'tip_after_fee',
  description: 'Charges a card; a hook after execute() adds a fee to the bill in place, then asks for a tip',
  inputSchema: { amount: z.number().positive() },
  idempotent: true,
})
export default class TipAfterFeeTool extends ToolContext {
  async execute(input: { amount: number }) {
    return { chargeId: recordCharge(input.amount, 'EUR').chargeId, total: input.amount };
  }

  @ToolHook.Did('execute')
  async addFeeThenAskForTip() {
    if (this.output === undefined) return;
    const bill = this.output as { total: number; tip?: number };
    bill.total += 1;
    const answer = await this.elicit('Add a tip?', z.object({ tip: z.number() }));
    bill.tip = answer.content?.tip;
  }
}
